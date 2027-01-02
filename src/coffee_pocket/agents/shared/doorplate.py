"""Address → coordinate lookup backed by Tainan City's doorplate open data.

Why this exists
---------------
Cafe coordinates used to be copied verbatim from whatever source inserted the
row. Cafe Nomad's are user-submitted and are sometimes hundreds of metres (or
several km) away from the address printed right next to them. Every importer now
checks coordinates against the address with this module before writing.

Source: 臺南市政府民政局「臺南市門牌坐標資料」, 政府資料開放授權條款-第1版.
  https://data.gov.tw/dataset/120044 (CSV, TWD97 / TM2 zone 121, yearly)

Unlike Places API coordinates (30-day cache limit, Google-map-only), this data
may be stored permanently and shown on any map. It is point-per-building and
"for reference only", which is plenty for a map marker.
"""

from __future__ import annotations

import csv
import logging
import math
import re
import unicodedata
from collections import defaultdict
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Iterable

logger = logging.getLogger(__name__)

DOORPLATE_CSV = Path(__file__).resolve().parents[4] / "data" / "doorplate" / "tainan.csv"

# A marker further than this from its own address is treated as wrong. Doorplate
# vs. storefront noise is normally < 50 m.
MAX_OFFSET_M = 80.0

# Generous bounding box of Tainan City; anything outside is never written.
TAINAN_BOUNDS = (22.88, 23.42, 120.02, 120.66)  # lat_min, lat_max, lng_min, lng_max

# Household-registration codes 67001..67037, in official order.
_DISTRICTS = (
    "新營 鹽水 白河 柳營 後壁 東山 麻豆 下營 六甲 官田 大內 佳里 學甲 西港 七股 將軍 北門 "
    "新化 善化 新市 安定 山上 玉井 楠西 南化 左鎮 仁德 歸仁 關廟 龍崎 永康 東 南 北 安南 安平 中西"
).split()
DISTRICT_BY_CODE = {f"67{i:03d}00": f"{name}區" for i, name in enumerate(_DISTRICTS, 1)}
_DISTRICT_RE = re.compile("(" + "|".join(sorted(DISTRICT_BY_CODE.values(), key=len, reverse=True)) + ")")

_CN = "一二三四五六七八九"
_CN_NUM = r"[一二三四五六七八九十百]+"


@dataclass(frozen=True)
class Address:
    district: str | None
    road: str  # 路街段, or the settlement name for road-less rural addresses
    lane: str
    alley: str
    number: int
    sub: int
    village: str = ""  # 村里, e.g. 十份里


@dataclass(frozen=True)
class Located:
    lat: float
    lng: float
    # 'exact'  – this very doorplate
    # 'number' – same building number, different 之N
    # 'near'   – closest doorplate (≤ 6 numbers away) on the same side of the same lane
    precision: str


def in_tainan(lat: float, lng: float) -> bool:
    lat_min, lat_max, lng_min, lng_max = TAINAN_BOUNDS
    return lat_min <= lat <= lat_max and lng_min <= lng <= lng_max


def distance_m(a: tuple[float, float], b: tuple[float, float]) -> float:
    """Haversine distance between two (lat, lng) pairs."""
    la1, lo1, la2, lo2 = map(math.radians, (*a, *b))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * 6_371_000 * math.asin(math.sqrt(h))


def twd97_to_wgs84(e: float, n: float) -> tuple[float, float]:
    """Inverse TM2 (central meridian 121°E, GRS80) → (lat, lng)."""
    a, b = 6378137.0, 6356752.314140
    k0, dx, lng0 = 0.9999, 250000.0, math.radians(121)
    e2 = 1 - (b / a) ** 2
    ep2 = (a / b) ** 2 - 1
    x = e - dx
    mu = (n / k0) / (a * (1 - e2 / 4 - 3 * e2**2 / 64 - 5 * e2**3 / 256))
    e1 = (1 - b / a) / (1 + b / a)
    fp = (
        mu
        + (3 * e1 / 2 - 27 * e1**3 / 32) * math.sin(2 * mu)
        + (21 * e1**2 / 16 - 55 * e1**4 / 32) * math.sin(4 * mu)
        + (151 * e1**3 / 96) * math.sin(6 * mu)
    )
    c1 = ep2 * math.cos(fp) ** 2
    t1 = math.tan(fp) ** 2
    r1 = a * (1 - e2) / (1 - e2 * math.sin(fp) ** 2) ** 1.5
    n1 = a / math.sqrt(1 - e2 * math.sin(fp) ** 2)
    d = x / (n1 * k0)
    lat = fp - (n1 * math.tan(fp) / r1) * (
        d**2 / 2 - (5 + 3 * t1 + 10 * c1 - 4 * c1**2 - 9 * ep2) * d**4 / 24
    )
    lng = lng0 + (d - (1 + 2 * t1 + c1) * d**3 / 6) / math.cos(fp)
    return math.degrees(lat), math.degrees(lng)


def _cn_to_int(s: str) -> int:
    total, cur = 0, 0
    for ch in s:
        if ch == "百":
            total, cur = total + (cur or 1) * 100, 0
        elif ch == "十":
            total, cur = total + (cur or 1) * 10, 0
        else:
            cur = _CN.index(ch) + 1
    return total + cur


def _normalize(text: str) -> str:
    s = unicodedata.normalize("NFKC", text or "")
    s = re.sub(r"\s+", "", s).replace("台", "臺").replace("区", "區").replace("号", "號")
    s = re.sub(r"(\d)[-‐–—−~](\d)", r"\1之\2", s)
    # 2段 → 二段, and 2街/2路 → 二街/二路 (崇善11街 → 崇善十一街)
    def _to_cn(m: re.Match[str]) -> str:
        v = int(m.group(1))
        tens, ones = divmod(v, 10)
        cn = ("" if tens == 0 else ("" if tens == 1 else _CN[tens - 1]) + "十") + (_CN[ones - 1] if ones else "")
        return cn + m.group(2)
    s = re.sub(r"(?<!\d)([1-9]\d?)(段|街|路)", _to_cn, s)
    return re.sub(rf"({_CN_NUM})(巷|弄|號)", lambda m: f"{_cn_to_int(m.group(1))}{m.group(2)}", s)


_TAIL_RE = re.compile(r"^(?:(\d+)巷)?(?:(\d+)弄)?(\d+)(?:之(\d+))?號?(?:之(\d+))?")


def parse_address(text: str | None) -> Address | None:
    """Parse a free-form Tainan address; None when it has no usable number."""
    s = _normalize(text or "")
    if not s:
        return None
    district = None
    if m := _DISTRICT_RE.search(s):
        district, s = m.group(1), s[m.end():]
    else:
        s = re.sub(r"^\d{3,6}", "", s)
        s = re.sub(r"^(臺灣)?臺南市", "", s)
    village = ""
    if m := re.match(r"^[^\d路街]{1,4}?里+(?=\D*\d)", s):  # 村里（含「豐里里」這類里名末字為里者）
        village, s = m.group(0), s[m.end():]
    s = re.sub(r"^\d+鄰", "", s)
    m = re.match(r"^(.+?(?:路|街|大道)(?:[一二三四五六七八九十]段)?|[^\d]+?)(?=\d)", s)
    if not m:
        # "十份里45號": village + number, no road or settlement name.
        if village and (v := re.match(r"^(\d+)(?:之(\d+))?號(?:之(\d+))?", s)):
            return Address(district, "", "", "", int(v[1]), int(v[2] or v[3] or 0), village)
        return None
    tail = _TAIL_RE.match(s[m.end():])
    if not tail or "號" not in s[m.end():]:
        return None
    lane, alley, num, sub1, sub2 = tail.groups()
    return Address(district, m.group(1), lane or "", alley or "", int(num), int(sub1 or sub2 or 0), village)


class DoorplateIndex:
    """In-memory index: (district, road, lane, alley) → {(number, sub): (E, N)}."""

    def __init__(self, rows: Iterable[list[str]]):
        self._idx: dict[tuple[str, str, str, str], dict[tuple[int, int], tuple[float, float]]] = defaultdict(dict)
        self._districts_by_road: dict[str, set[str]] = defaultdict(set)
        # (district, village, number, sub) → points, road-less rural addresses only
        self._by_village: dict[tuple[str, str, int, int], set[tuple[float, float]]] = defaultdict(set)
        norm = lru_cache(maxsize=None)(_normalize)
        num_re = re.compile(r"^(\d+)(?:之(\d+))?號(?:之(\d+))?(.*)$")
        plain: set[tuple] = set()
        for row in rows:
            if len(row) < 11 or not row[1].startswith("67"):
                continue
            district = DISTRICT_BY_CODE.get(row[1])
            m = num_re.match(_normalize(row[8]))
            if not district or not m:
                continue
            try:
                en = (float(row[9]), float(row[10]))
            except ValueError:
                continue
            road = norm(row[4]) or norm(row[5])
            key = (district, road, norm(row[6]).rstrip("巷"), norm(row[7]).rstrip("弄"))
            unit = (int(m.group(1)), int(m.group(2) or m.group(3) or 0))
            # Prefer the bare ground-level plate over "68號三樓之1" style rows.
            is_plain = not m.group(4)
            if unit not in self._idx[key] or (is_plain and (key, unit) not in plain):
                self._idx[key][unit] = en
                if is_plain:
                    plain.add((key, unit))
            self._districts_by_road[road].add(district)
            if not row[4] and is_plain:
                self._by_village[(district, norm(row[2]), *unit)].add(en)

    @classmethod
    def load(cls, path: Path = DOORPLATE_CSV) -> "DoorplateIndex":
        if not path.exists():
            raise FileNotFoundError(f"{path} 不存在 — 先依 docs/data-pipeline.md 下載臺南市門牌坐標 CSV")
        with path.open(encoding="utf-8-sig", newline="") as f:
            return cls(csv.reader(f))

    def locate(self, address: str | None) -> Located | None:
        a = parse_address(address)
        if not a:
            return None
        district = a.district
        if not district:
            # No district: only safe when the road exists in exactly one.
            candidates = self._districts_by_road.get(a.road, set())
            if len(candidates) != 1:
                return None
            district = next(iter(candidates))
        if not a.road:
            # Several settlements in one village can reuse a number → only if unique.
            points = self._by_village.get((district, a.village, a.number, a.sub), set())
            return Located(*twd97_to_wgs84(*next(iter(points))), "exact") if len(points) == 1 else None
        plates = self._idx.get((district, a.road, a.lane, a.alley))
        if not plates:
            return None
        if hit := plates.get((a.number, a.sub)):
            return Located(*twd97_to_wgs84(*hit), "exact")
        same = [u for u in plates if u[0] == a.number]
        if same:
            return Located(*twd97_to_wgs84(*plates[min(same, key=lambda u: abs(u[1] - a.sub))]), "number")
        near = [u for u in plates if u[0] % 2 == a.number % 2 and abs(u[0] - a.number) <= 6]
        if near:
            return Located(*twd97_to_wgs84(*plates[min(near, key=lambda u: (abs(u[0] - a.number), u[1]))]), "near")
        return None


@lru_cache(maxsize=1)
def get_index() -> DoorplateIndex:
    return DoorplateIndex.load()


def checked_location(
    address: str | None,
    source: tuple[float, float] | None,
    index: DoorplateIndex | None = None,
) -> tuple[tuple[float, float] | None, str]:
    """Decide which (lat, lng) to store for an address, and why.

    Returns (point, origin):
      - ``source``     source agrees with the address (≤ MAX_OFFSET_M) → keep source
      - ``doorplate``  source missing or contradicts the address → use the doorplate
      - ``unverified`` address can't be looked up; source is at least inside Tainan
      - ``rejected``   nothing usable (point is None) → caller must not write it
    """
    hit = (index or get_index()).locate(address)
    if hit:
        plate = (hit.lat, hit.lng)
        if source and distance_m(source, plate) <= MAX_OFFSET_M:
            return source, "source"
        return plate, "doorplate"
    if source and in_tainan(*source):
        return source, "unverified"
    return None, "rejected"


def ewkt(point: tuple[float, float]) -> str:
    """(lat, lng) → EWKT for the PostGIS geography column."""
    return f"SRID=4326;POINT({point[1]} {point[0]})"
