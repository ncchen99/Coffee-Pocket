"""FastAPI service for admin-triggered cafe additions.

Why a separate service (not a Supabase Edge Function):
  The full pipeline (Places lookup → Playwright scraper → LLM extract → semantic
  merge) is implemented in Python and uses Playwright + heavy deps. Re-implementing
  it as a Deno/TS Function would mean either rewriting the scraper or shelling out
  to Python anyway. Easier to expose the existing pipeline behind a thin FastAPI.

The public frontend no longer calls this service (it uses the `search-places`
Edge Function + `cafe_recommendations`). Both write endpoints are therefore
restricted to Supabase users whose ``public.users.role = 'admin'``.

Endpoints
---------
- ``GET  /health`` — liveness probe (public).
- ``POST /places/search`` — [admin] proxy Google Places Text Search.
- ``POST /cafes`` — [admin] insert a cafe row via Places Details, then stream
  the full pipeline (scrape → extract → semantic) as SSE stage events.
  Only one pipeline runs at a time (2 GB VM); extra requests queue.

Auth: ``Authorization: Bearer <supabase access token>``.

Run locally:
    uv run uvicorn services.api.main:app --reload --port 8000
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
from typing import Any
from uuid import uuid4

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from coffee_pocket.config import settings
from coffee_pocket.db import get_client

from .worker import run_pipeline_stream

logger = logging.getLogger(__name__)
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")

app = FastAPI(title="Coffee Pocket add-cafe service", version="0.2.0")

# ─── CORS ──────────────────────────────────────────────────────────────────
# Explicit allowlist. Override with CORS_ORIGINS (or the legacy
# CORS_ALLOWED_ORIGINS setting), comma-separated. Never falls back to "*".
_DEFAULT_CORS_ORIGINS = [
    "https://tainan-cafe.web.app",
    "https://tainan-cafe.firebaseapp.com",
    "http://localhost:5173",
]


def _cors_origins() -> list[str]:
    raw = os.environ.get("CORS_ORIGINS") or settings.cors_allowed_origins or ""
    origins = [o.strip() for o in raw.split(",") if o.strip() and o.strip() != "*"]
    return origins or _DEFAULT_CORS_ORIGINS


app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins(),
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)

# ─── Shared clients / limits ───────────────────────────────────────────────

# One pooled async client for Google + Supabase Auth calls.
_http = httpx.AsyncClient(timeout=httpx.Timeout(15.0, connect=5.0))

# The pipeline launches Playwright + Chrome; two at once can OOM the 2 GB VM.
_PIPELINE_SEMAPHORE = asyncio.Semaphore(1)


@app.on_event("shutdown")
async def _close_http() -> None:
    await _http.aclose()


# ─── Places API ────────────────────────────────────────────────────────────

_TEXT_SEARCH_ENDPOINT = "https://places.googleapis.com/v1/places:searchText"
_FIELD_MASK = ",".join([
    "places.id",
    "places.displayName",
    "places.formattedAddress",
    "places.location",
    "places.googleMapsUri",
    "places.businessStatus",
    "places.primaryType",
])

# 結果數上限 — 給使用者挑選用,5 個夠了,多了反而難挑。
_MAX_RESULTS = 5

# Google place IDs are URL-safe base64-ish tokens. Strict pattern also stops
# path traversal into the Places Details URL.
_PLACE_ID_PATTERN = r"^[A-Za-z0-9_-]{10,256}$"


def _places_headers() -> dict[str, str]:
    if not settings.google_places_api_key:
        logger.error("GOOGLE_PLACES_API_KEY missing")
        raise HTTPException(status_code=500, detail="server misconfigured")
    return {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": settings.google_places_api_key,
        "X-Goog-FieldMask": _FIELD_MASK,
    }


# ─── Auth ──────────────────────────────────────────────────────────────────


def _fetch_role(user_id: str) -> str | None:
    rows = (
        get_client()
        .table("users")
        .select("role")
        .eq("id", user_id)
        .limit(1)
        .execute()
        .data
        or []
    )
    return rows[0].get("role") if rows else None


async def require_admin(authorization: str | None = Header(default=None)) -> str:
    """Verify the Supabase JWT via /auth/v1/user and require role = 'admin'.

    Returns the admin's user id.
    """
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="unauthenticated")
    token = authorization[7:].strip()
    if not token:
        raise HTTPException(status_code=401, detail="unauthenticated")

    apikey = settings.supabase_anon_key or settings.supabase_service_role_key
    try:
        r = await _http.get(
            f"{settings.supabase_url.rstrip('/')}/auth/v1/user",
            headers={"Authorization": f"Bearer {token}", "apikey": apikey},
            timeout=8.0,
        )
    except httpx.HTTPError:
        logger.warning("Supabase auth lookup failed", exc_info=True)
        raise HTTPException(status_code=503, detail="auth unavailable") from None

    if r.status_code != 200:
        raise HTTPException(status_code=401, detail="unauthenticated")
    user_id = (r.json() or {}).get("id")
    if not isinstance(user_id, str) or not user_id:
        raise HTTPException(status_code=401, detail="unauthenticated")

    try:
        role = await asyncio.to_thread(_fetch_role, user_id)
    except Exception:
        logger.exception("role lookup failed for user=%s", user_id)
        raise HTTPException(status_code=503, detail="auth unavailable") from None

    if role != "admin":
        raise HTTPException(status_code=403, detail="forbidden")
    return user_id


# ─── Schemas ───────────────────────────────────────────────────────────────


class PlaceSearchRequest(BaseModel):
    query: str = Field(min_length=1, max_length=200)


class PlaceResult(BaseModel):
    place_id: str
    name: str
    address: str | None
    lat: float
    lng: float
    google_maps_url: str | None
    already_exists: bool


class PlaceSearchResponse(BaseModel):
    results: list[PlaceResult]


class SubmitCafeRequest(BaseModel):
    place_id: str = Field(pattern=_PLACE_ID_PATTERN)


# ─── DB helpers (sync supabase-py → run in a worker thread) ────────────────


def _existing_place_ids(pids: list[str]) -> set[str]:
    rows = (
        get_client()
        .table("cafes")
        .select("google_place_id")
        .in_("google_place_id", pids)
        .execute()
        .data
        or []
    )
    return {row["google_place_id"] for row in rows if row.get("google_place_id")}


def _find_cafe_by_place_id(place_id: str) -> dict[str, Any] | None:
    rows = (
        get_client()
        .table("cafes")
        .select("id, name")
        .eq("google_place_id", place_id)
        .limit(1)
        .execute()
        .data
        or []
    )
    return rows[0] if rows else None


def _insert_cafe(row: dict[str, Any]) -> str | None:
    inserted = get_client().table("cafes").insert(row).execute().data
    return inserted[0]["id"] if inserted else None


# ─── Endpoints ─────────────────────────────────────────────────────────────


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/places/search", response_model=PlaceSearchResponse)
async def places_search(
    req: PlaceSearchRequest,
    _admin: str = Depends(require_admin),
) -> PlaceSearchResponse:
    """Proxy Google Places Text Search and tag duplicates already in our DB.

    Biased to Tainan because that's the only region we serve right now.
    """
    headers = _places_headers()
    body: dict[str, Any] = {
        "textQuery": f"{req.query.strip()} 台南",
        "languageCode": "zh-TW",
        "regionCode": "TW",
        "maxResultCount": _MAX_RESULTS,
    }
    try:
        r = await _http.post(_TEXT_SEARCH_ENDPOINT, headers=headers, json=body)
        r.raise_for_status()
        raw_places = (r.json() or {}).get("places") or []
    except (httpx.HTTPError, ValueError):
        logger.warning("Places search failed", exc_info=True)
        raise HTTPException(status_code=502, detail="Places API error") from None

    pids = [p["id"] for p in raw_places if p.get("id")]
    existing_pids: set[str] = set()
    if pids:
        try:
            existing_pids = await asyncio.to_thread(_existing_place_ids, pids)
        except Exception:
            logger.warning("cafes lookup failed", exc_info=True)

    results: list[PlaceResult] = []
    for place in raw_places:
        loc = place.get("location") or {}
        lat, lng = loc.get("latitude"), loc.get("longitude")
        pid = place.get("id")
        if lat is None or lng is None or not pid:
            continue
        results.append(
            PlaceResult(
                place_id=pid,
                name=(place.get("displayName") or {}).get("text") or "(no name)",
                address=place.get("formattedAddress"),
                lat=float(lat),
                lng=float(lng),
                google_maps_url=place.get("googleMapsUri"),
                already_exists=pid in existing_pids,
            )
        )
    return PlaceSearchResponse(results=results)


def _sse(event: dict[str, Any]) -> str:
    return f"data: {json.dumps(event, ensure_ascii=False)}\n\n"


@app.post("/cafes")
async def submit_cafe(
    req: SubmitCafeRequest,
    admin_id: str = Depends(require_admin),
):
    """Insert a cafe row + stream the full pipeline run as SSE stage events."""
    headers = _places_headers()
    details_field_mask = ",".join([
        "id",
        "displayName",
        "formattedAddress",
        "location",
        "googleMapsUri",
        "businessStatus",
    ])
    try:
        r = await _http.get(
            f"https://places.googleapis.com/v1/places/{req.place_id}",
            headers={**headers, "X-Goog-FieldMask": details_field_mask},
            params={"languageCode": "zh-TW"},
        )
        r.raise_for_status()
        place = r.json() or {}
    except (httpx.HTTPError, ValueError):
        logger.warning("Place Details failed for %s", req.place_id, exc_info=True)
        raise HTTPException(status_code=502, detail="Place Details error") from None

    loc = place.get("location") or {}
    lat, lng = loc.get("latitude"), loc.get("longitude")
    if lat is None or lng is None:
        raise HTTPException(status_code=400, detail="place missing location")
    name = (place.get("displayName") or {}).get("text") or "(no name)"

    try:
        existing = await asyncio.to_thread(_find_cafe_by_place_id, req.place_id)
    except Exception:
        logger.exception("cafe lookup failed for %s", req.place_id)
        raise HTTPException(status_code=500, detail="database error") from None

    already_existed = existing is not None
    if existing is not None:
        cafe_id = existing["id"]
        logger.info("cafe already exists: %s (%s)", cafe_id, name)
    else:
        # source='user_submitted' 對應 migration 0031 加的欄位
        row = {
            "name": name,
            "address": place.get("formattedAddress"),
            "google_place_id": req.place_id,
            "google_maps_url": place.get("googleMapsUri"),
            "location": f"SRID=4326;POINT({float(lng)} {float(lat)})",
            "source": "user_submitted",
        }
        try:
            cafe_id = await asyncio.to_thread(_insert_cafe, row)
        except Exception:
            logger.exception("cafe insert failed for %s", req.place_id)
            cafe_id = None
        if not cafe_id:
            raise HTTPException(status_code=500, detail="failed to insert cafe")
        logger.info("admin=%s inserted cafe %s (%s) → streaming pipeline", admin_id, cafe_id, name)

    job_id = uuid4().hex

    async def event_generator():
        if already_existed:
            yield _sse({"type": "already_exists", "cafe_id": cafe_id})
            return

        acquired = False
        try:
            if _PIPELINE_SEMAPHORE.locked():
                yield _sse({"type": "queued", "job_id": job_id})
            await _PIPELINE_SEMAPHORE.acquire()
            acquired = True

            async with contextlib.aclosing(
                run_pipeline_stream(cafe_id=cafe_id, place_id=req.place_id, job_id=job_id)
            ) as events:
                async for event in events:
                    yield _sse(event)
        except Exception:
            # Details stay in server logs; the client gets a structured event only.
            logger.exception("pipeline error job=%s cafe=%s", job_id, cafe_id)
            yield _sse({"type": "pipeline_error", "job_id": job_id})
        finally:
            # Also runs on client disconnect (generator closed / cancelled);
            # the worker's own finally blocks have already killed subprocesses.
            if acquired:
                _PIPELINE_SEMAPHORE.release()

    sse_headers = {
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
    }
    return StreamingResponse(event_generator(), media_type="text/event-stream", headers=sse_headers)
