"""Refresh cafe status / address / coordinates and add newly found cafes.

Replaces "fix rows one by one": every run re-checks the whole table, so it can
be repeated whenever the data gets stale.

Inputs
------
* ``cafes`` table
* Google Place Details (by stored place_id) — **status check only**. Names,
  addresses and coordinates returned by Google are compared in memory and never
  written: its terms limit coordinate caching to 30 days and forbid use on a
  non-Google map (we use Mapbox).
* Doorplate open data — the coordinates we do write (``shared.doorplate``)
* ``data/refresh/<batch>.json`` — human-verified relocations and additions, each
  with a non-Google ``source_url``

Rules
-----
* Closed only when Google explicitly says CLOSED_PERMANENTLY for that place_id
  and the name still matches. Rows are kept (soft delete); ``business_status``
  already hides them from list / map / search.
* ``permanently_closed`` is never auto-reopened — someone may have set it by hand.
* Coordinates change only when they are > 80 m from the row's own doorplate.
* A place_id whose name or location no longer matches the row may describe some
  other shop, so its status is not applied either.
* Anything ambiguous goes to the review list instead of being written. The list
  links to the place on Google Maps rather than quoting Google's data.

Cost: one Place Details (Pro) call per cafe; 5,000/month are free.
The unattended monthly run is ``prepare.monthly_refresh``, with tighter limits.

Usage
-----
    uv run python -m coffee_pocket.agents.maintenance.backup_db            # first!
    uv run python -m coffee_pocket.agents.prepare.refresh_cafes --batch data/refresh/2027-01.json
    uv run python -m coffee_pocket.agents.prepare.refresh_cafes --batch ... --apply
"""

from __future__ import annotations

import argparse
import json
import struct
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx

from ...config import settings
from ...db import get_client
from ..shared.doorplate import MAX_OFFSET_M, DoorplateIndex, checked_location, distance_m, ewkt, get_index, in_tainan
from ..shared.places_lookup import fetch_place_status, name_similarity
from .generate_pinyin import to_pinyin, to_slug_base

STATUS_MAP = {
    "OPERATIONAL": "operational",
    "CLOSED_TEMPORARILY": "temporarily_closed",
    "CLOSED_PERMANENTLY": "permanently_closed",
}
# Google's pin vs. where we put the marker; beyond this the row needs a human.
REVIEW_OFFSET_M = 150.0


class RefreshAborted(RuntimeError):
    """Something looks wrong; nothing has been written."""


@dataclass(frozen=True)
class Limits:
    """Refuse the whole run when a plan exceeds any of these."""

    closed_ratio: float = 0.20
    closed: int | None = None
    hidden: int | None = None  # closed for good + temporarily
    updates: int | None = None


@dataclass
class Plan:
    # cafe_id → {column: new value}; only changed columns
    updates: dict[str, dict[str, Any]] = field(default_factory=dict)
    inserts: list[dict[str, Any]] = field(default_factory=list)
    log: dict[str, list[str]] = field(default_factory=dict)
    newly_closed: int = 0
    newly_hidden: int = 0

    def note(self, kind: str, text: str) -> None:
        self.log.setdefault(kind, []).append(text)

    def set(self, cafe_id: str, **values: Any) -> None:
        self.updates.setdefault(cafe_id, {}).update(values)


def decode_point(ewkb_hex: str) -> tuple[float, float]:
    """PostgREST returns geography as little-endian EWKB hex → (lat, lng)."""
    lng, lat = struct.unpack("<dd", bytes.fromhex(ewkb_hex)[9:25])
    return lat, lng


def _place_point(place: dict[str, Any] | None) -> tuple[float, float] | None:
    loc = (place or {}).get("location") or {}
    return (loc["latitude"], loc["longitude"]) if "latitude" in loc and "longitude" in loc else None


def maps_url(name: str, place_id: str) -> str:
    """Documented Maps URL; unlike googleMapsUri it contains nothing but the place_id."""
    return f"https://www.google.com/maps/search/?api=1&query={quote(name)}&query_place_id={place_id}"


def build_plan(
    rows: list[dict[str, Any]],
    places: dict[str, dict[str, Any] | None],
    batch: dict[str, Any],
    index: DoorplateIndex,
) -> Plan:
    """Pure function: current rows + lookups → what would change. Writes nothing."""
    plan = Plan()
    moves = {m["cafe_id"]: m for m in batch.get("relocations", [])}
    unknown = set(moves) - {r["id"] for r in rows}
    if unknown:
        raise ValueError(f"relocations 有不存在的 cafe_id: {sorted(unknown)}")

    for r in rows:
        if r.get("duplicate_of"):
            continue
        cid, name = r["id"], r["name"]
        place = places.get(cid)
        gpoint = _place_point(place)

        # --- address (curated only) -------------------------------------------
        address = r.get("address")
        m = moves.get(cid)
        if m and not m.get("point") and not index.locate(m["address"]):
            # New address without a coordinate would recreate the very bug we're fixing.
            plan.note("review:move_without_doorplate", f"{name}: {address} → {m['address']}")
            m = None
        if m and m["address"] != address:
            plan.set(cid, address=m["address"])
            plan.note(f"address:{m['kind']}", f"{name}: {address} → {m['address']}")
        if m:
            address = m["address"]

        # --- coordinates -------------------------------------------------------
        current = decode_point(r["location"])
        if m and m.get("point"):  # surveyed by hand, for places without a doorplate
            point = tuple(m["point"])
            origin = "doorplate" if distance_m(current, point) > MAX_OFFSET_M else "source"
        else:
            point, origin = checked_location(address, current, index)
        if origin == "doorplate" and point:
            # Don't overwrite a coordinate that already agrees with Google with a
            # doorplate that disagrees (e.g. rural parcel or multi-block plate errors).
            plate_bad = (
                not m
                and bool(gpoint)
                and distance_m(current, gpoint) <= REVIEW_OFFSET_M
                and distance_m(point, gpoint) > REVIEW_OFFSET_M
            )
            if not plate_bad:
                plan.set(cid, location=ewkt(point))
                kind = "location:moved" if m else "location:wrong_source"
                plan.note(kind, f"{name}: 偏差 {distance_m(current, point):.0f} m @ {address}")
                final = point
            else:
                final = current
        else:
            final = current

        # --- status ------------------------------------------------------------
        before = r.get("business_status")
        if before == "not_found":  # hidden on purpose (cleanup or a restore)
            continue
        if cid not in places:
            if before != "permanently_closed":
                kind = "review:lookup_failed" if r.get("google_place_id") else "review:no_place_id"
                plan.note(kind, f"{name} @ {address}")
            continue
        if not place:
            if before != "permanently_closed":
                plan.note("review:place_id_gone", f"{name} @ {address}")
            continue
        after = STATUS_MAP.get(place.get("businessStatus") or "")
        gname = (place.get("displayName") or {}).get("text") or ""
        link = maps_url(name, r.get("google_place_id") or "")
        # Does the place_id still describe this address?
        conflict = bool(gpoint) and (distance_m(final, gpoint) > REVIEW_OFFSET_M or not in_tainan(*gpoint))
        if after and after != before:
            if name_similarity(name, gname) < 0.55:
                plan.note("review:renamed", f"{name}（Google 上的店名不同，{before} → {after}）@ {address} {link}")
            elif before == "permanently_closed":
                plan.note("review:reopened", f"{name} ({after}) @ {address} {link}")
            elif conflict:
                plan.note("review:status_of_other_place", f"{name}（{before} → {after}，但位置對不上）@ {address} {link}")
            else:
                plan.set(cid, business_status=after)
                plan.note(f"status:{after}", f"{name} ({before}) @ {address}")
                plan.newly_closed += after == "permanently_closed"
                plan.newly_hidden += before == "operational"

        visible = (plan.updates.get(cid, {}).get("business_status") or before) == "operational"
        if visible and conflict:
            where = "別的地址" if in_tainan(*gpoint) else "臺南市外"
            plan.note("review:address_conflict", f"{name}（place id 指向{where}）@ {address} {link}")

    _plan_inserts(plan, rows, batch, index)
    return plan


def _plan_inserts(plan: Plan, rows: list[dict[str, Any]], batch: dict[str, Any], index: DoorplateIndex) -> None:
    by_pid = {r["google_place_id"]: r for r in rows if r.get("google_place_id")}
    slugs = {r["slug"] for r in rows if r.get("slug")}
    known = [(r["name"], decode_point(r["location"])) for r in rows if not r.get("duplicate_of")]
    for a in batch.get("additions", []):
        name, pid = a["name"], a["google_place_id"]
        if pid in by_pid:
            plan.note("insert:already_exists", name)
            continue
        if a.get("point") and a.get("point_source"):  # surveyed by hand, for places without a doorplate
            point = tuple(a["point"])
        else:
            hit = index.locate(a["address"])
            if not hit or hit.precision == "near":
                plan.note("review:new_without_doorplate", f"{name} @ {a['address']}")
                continue
            point = (hit.lat, hit.lng)
        twin = next((n for n, p in known if distance_m(p, point) < 150 and name_similarity(n, name) >= 0.8), None)
        if twin:
            plan.note("review:possible_duplicate", f"{name} ≈ {twin} @ {a['address']}")
            continue
        base = slug = to_slug_base(name)
        n = 2
        while slug in slugs:
            slug, n = f"{base}-{n}", n + 1
        slugs.add(slug)
        by_pid[pid] = a
        known.append((name, point))
        # No tags, rating, hours or photos: we have no licensed evidence for them yet.
        plan.inserts.append({
            "name": name,
            "address": a["address"],
            "google_place_id": pid,
            "google_maps_url": maps_url(name, pid),
            "cafe_nomad_id": a.get("cafe_nomad_id"),
            "location": ewkt(point),
            "business_status": "operational",
            "name_pinyin": to_pinyin(name),
            "slug": slug,
            "source": "system",
        })
        plan.note("insert:new", f"{name} @ {a['address']} [{a['source']}]")


def check_guards(plan: Plan, rows: list[dict[str, Any]], limits: Limits = Limits()) -> list[str]:
    """Reasons to refuse writing. Empty list = safe."""
    problems = []
    visible = sum(r.get("business_status") == "operational" and not r.get("duplicate_of") for r in rows)
    if visible and plan.newly_closed / visible > limits.closed_ratio:
        problems.append(f"{plan.newly_closed}/{visible} 家會被標為歇業，超過 {limits.closed_ratio:.0%}")
    for label, n, cap in (
        ("新標歇業", plan.newly_closed, limits.closed),
        ("會從列表消失", plan.newly_hidden, limits.hidden),
        ("更新列數", len(plan.updates), limits.updates),
    ):
        if cap is not None and n > cap:
            problems.append(f"{label} {n} 家，超過上限 {cap}")
    for values in [*plan.updates.values(), *plan.inserts]:
        if loc := values.get("location"):
            lng, lat = map(float, loc.split("(")[1].rstrip(")").split())
            if not in_tainan(lat, lng):
                problems.append(f"座標在台南外: {loc}")
    return problems


def fetch_rows() -> list[dict[str, Any]]:
    cols = "id, name, address, google_place_id, cafe_nomad_id, location, business_status, duplicate_of, slug"
    rows: list[dict[str, Any]] = []
    while True:
        page = get_client().table("cafes").select(cols).order("id").range(len(rows), len(rows) + 999).execute().data
        rows += page
        if len(page) < 1000:
            return rows


def fetch_places(
    rows: list[dict[str, Any]], *, max_calls: int = 1000, max_failed: float = 0.05
) -> tuple[dict[str, dict[str, Any] | None], int]:
    """Look up every stored place_id → ({cafe_id: place, or None if gone}, API calls made).

    Rows whose lookup failed are left out of the dict. Never makes more than
    ``max_calls`` requests, retries included.
    """
    if not settings.google_places_api_key:
        raise RefreshAborted("沒有設定 GOOGLE_PLACES_API_KEY")
    targets = [r for r in rows if r.get("google_place_id") and not r.get("duplicate_of")]
    if len(targets) > max_calls:
        raise RefreshAborted(f"需要查詢 {len(targets)} 家，超過 Places 呼叫上限 {max_calls}")
    calls, lock = 0, threading.Lock()
    places: dict[str, dict[str, Any] | None] = {}

    def look_up(r: dict[str, Any]) -> None:
        nonlocal calls
        for attempt in range(3):
            with lock:
                if calls >= max_calls:
                    return
                calls += 1
            try:
                places[r["id"]] = fetch_place_status(client, r["google_place_id"])
                return
            except httpx.HTTPError as exc:
                code = exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else None
                if code and code != 429 and code < 500:
                    return
                time.sleep(2**attempt)

    with httpx.Client(timeout=15.0) as client, ThreadPoolExecutor(8) as ex:
        list(ex.map(look_up, targets))
    bad = sum(places.get(r["id"]) is None for r in targets)
    if targets and bad / len(targets) > max_failed:
        raise RefreshAborted(f"Place Details 查不到 {bad}/{len(targets)} 家，像是 API 異常，停止")
    return places, calls


def apply_plan(plan: Plan) -> None:
    db = get_client()
    now = datetime.now(timezone.utc).isoformat()
    for cid, values in plan.updates.items():
        db.table("cafes").update({**values, "updated_at": now}).eq("id", cid).execute()
    if plan.inserts:
        db.table("cafes").upsert(plan.inserts, on_conflict="google_place_id", ignore_duplicates=True).execute()


def main() -> None:
    ap = argparse.ArgumentParser(description="更新店家狀態／地址／座標並加入新店（預設 dry-run）")
    ap.add_argument("--batch", type=Path, help="人工查證過的搬遷與新增清單 JSON")
    ap.add_argument("--apply", action="store_true", help="實際寫入 DB")
    ap.add_argument("--out", type=Path, help="把差異存成 JSON")
    args = ap.parse_args()

    batch = json.loads(args.batch.read_text(encoding="utf-8")) if args.batch else {}
    rows = fetch_rows()
    try:
        places, _ = fetch_places(rows)
    except RefreshAborted as exc:
        sys.exit(str(exc))
    plan = build_plan(rows, places, batch, get_index())

    for kind, lines in sorted(plan.log.items()):
        print(f"\n## {kind} ({len(lines)})")
        for line in lines:
            print(f"  - {line}")
    print(f"\n{'APPLY' if args.apply else 'DRY-RUN'}: 更新 {len(plan.updates)} 列、新增 {len(plan.inserts)} 列（共 {len(rows)} 列）")
    if args.out:
        args.out.write_text(
            json.dumps({"updates": plan.updates, "inserts": plan.inserts, "log": plan.log}, ensure_ascii=False, indent=1),
            encoding="utf-8",
        )
    if problems := check_guards(plan, rows):
        sys.exit("差異異常，拒絕寫入：\n  " + "\n  ".join(problems))
    if args.apply:
        apply_plan(plan)
        print("已寫入。")


if __name__ == "__main__":
    main()
