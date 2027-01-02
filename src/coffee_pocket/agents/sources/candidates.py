"""Cafes that open sources know about and we don't — a list for a human to check.

Nothing here is ever written to ``cafes``: open data is often years out of date.
To add one, verify it and put it in ``data/refresh/<batch>.json``.

Sources: Cafe Nomad, and © OpenStreetMap contributors (ODbL).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any, Callable, Iterable

import httpx

from ..shared.doorplate import distance_m, in_tainan
from ..shared.places_lookup import _normalize_name, name_similarity
from .cafenomad import fetch_tainan_cafes

OVERPASS_URL = "https://overpass-api.de/api/interpreter"
OVERPASS_QUERY = (
    '[out:json][timeout:50];area["ISO3166-2"="TW-TNN"]->.t;'
    'nwr["amenity"="cafe"]["name"](area.t);out center meta;'
)
# We list independent cafes; chains and bubble-tea stands are out of scope.
_SKIP_RE = re.compile(
    r"星巴克|85 ?[度℃]|路易莎|LOUISA|cama|客美多|黑沃|多那之|伯朗|金[鑛礦]|丹堤|怡客|麥當勞|CITY CAFE|西雅圖|咖碼|i豆|MUC|come ?buy"
    r"|bubble|茶湯|魔手|50嵐|迷客|大苑子|清心|飲料|鮮茶|茶飲|一沐日|得正|麻古|龜記|烏弄|天仁",
    re.I,
)


# An OSM entry nobody has touched for this long is not a newly opened cafe.
OSM_MAX_AGE = timedelta(days=730)


@dataclass(frozen=True)
class Candidate:
    key: str  # stable across runs
    name: str
    address: str
    point: tuple[float, float]
    url: str
    updated: str = ""  # last edit in the source, when it tells us

    def __str__(self) -> str:
        when = f"，{self.updated} 更新" if self.updated else ""
        return f"{self.name} @ {self.address or '沒有地址'}（{self.url}{when}）"


def _from_nomad() -> Iterable[Candidate]:
    for x in fetch_tainan_cafes():
        try:
            point = (float(x["latitude"]), float(x["longitude"]))
        except (KeyError, TypeError, ValueError):
            continue
        yield Candidate(
            f"nomad:{x['id']}", (x.get("name") or "").strip(), x.get("address") or "", point,
            f"https://cafenomad.tw/shop/{x['id']}",
        )


def _from_osm() -> Iterable[Candidate]:
    r = httpx.post(OVERPASS_URL, data={"data": OVERPASS_QUERY}, headers={"User-Agent": "cafe-refresh/1.0"}, timeout=60)
    oldest = (date.today() - OSM_MAX_AGE).isoformat()
    for e in r.raise_for_status().json()["elements"]:
        if e.get("timestamp", "") < oldest:
            continue
        t, c = e["tags"], e.get("center", e)
        if "bubble" in t.get("cuisine", "") or _SKIP_RE.search(t.get("brand", "")):
            continue
        address = t.get("addr:full") or "".join(
            t.get(f"addr:{k}", "") for k in ("city", "district", "street", "housenumber")
        )
        yield Candidate(
            f"osm:{e['type']}/{e['id']}", t["name"].strip(), address, (c["lat"], c["lon"]),
            f"https://www.openstreetmap.org/{e['type']}/{e['id']}", e.get("timestamp", "")[:10],
        )


SOURCES: dict[str, Callable[[], Iterable[Candidate]]] = {"Cafe Nomad": _from_nomad, "OpenStreetMap": _from_osm}


def unseen(found: Iterable[Candidate], rows: list[dict[str, Any]], decode: Callable[[str], tuple[float, float]]) -> list[Candidate]:
    """Drop chains, everything already in ``cafes`` (closed ones too), and repeats."""
    nomad_ids = {f"nomad:{r['cafe_nomad_id']}" for r in rows if r.get("cafe_nomad_id")}
    known = [(r["name"], decode(r["location"])) for r in rows]
    names = {_normalize_name(n) for n, _ in known}
    out: list[Candidate] = []
    for c in found:
        if not c.name or c.key in nomad_ids or _SKIP_RE.search(c.name) or not in_tainan(*c.point):
            continue
        if _normalize_name(c.name) in names:
            continue
        if any(distance_m(c.point, p) < 200 and name_similarity(c.name, n) >= 0.55 for n, p in known):
            continue
        out.append(c)
        known.append((c.name, c.point))
    return sorted(out, key=lambda c: c.updated, reverse=True)


def find_candidates(
    rows: list[dict[str, Any]], decode: Callable[[str], tuple[float, float]]
) -> tuple[list[Candidate], list[str]]:
    """(candidates, sources that failed). A dead source must not stop the refresh."""
    found: list[Candidate] = []
    failed = []
    for name, fetch in SOURCES.items():
        try:
            found += fetch()
        except (httpx.HTTPError, ValueError, KeyError) as exc:
            failed.append(f"{name}（{type(exc).__name__}）")
    return unseen(found, rows, decode), failed
