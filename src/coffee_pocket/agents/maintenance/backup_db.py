"""Full-table JSON backup of the public schema, and restore for ``cafes``.

Writes outside the repo (default ``~/Coffee-Pocket-backups/<timestamp>/``)
because the dump includes user data. Never commit it.

    uv run python -m coffee_pocket.agents.maintenance.backup_db
    uv run python -m coffee_pocket.agents.maintenance.backup_db --restore-cafes <dir>           # dry-run
    uv run python -m coffee_pocket.agents.maintenance.backup_db --restore-cafes <dir> --apply

Restore rewrites only the cafes columns that differ from the backup. Cafes added
after the backup are hidden (``business_status='not_found'``), not deleted, so
pockets / votes pointing at them survive.
"""

from __future__ import annotations

import argparse
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from typing import Any

import httpx

from ...config import settings
from ...db import get_client

BACKUP_ROOT = Path.home() / "Coffee-Pocket-backups"


def dump_all(out: Path) -> dict[str, int]:
    key = settings.supabase_service_role_key
    with httpx.Client(
        base_url=f"{settings.supabase_url}/rest/v1",
        headers={"apikey": key, "Authorization": f"Bearer {key}"},
        timeout=60,
    ) as c:
        spec = c.get("/").raise_for_status().json()["definitions"]
        out.mkdir(parents=True, mode=0o700)

        def dump(table: str) -> tuple[str, int]:
            props = spec[table]["properties"]
            order = [k for k, v in props.items() if "<pk/>" in (v.get("description") or "")] or list(props)[:1]
            rows: list[Any] = []
            while True:
                r = c.get(
                    f"/{table}",
                    params={"select": "*", "order": ",".join(order), "limit": 1000, "offset": len(rows)},
                    headers={"Prefer": "count=exact"},
                ).raise_for_status()
                total = int(r.headers["content-range"].split("/")[1])
                page = r.json()
                rows += page
                if len(rows) >= total or not page:
                    break
            if len(rows) != total:
                raise RuntimeError(f"{table}: 只拿到 {len(rows)}/{total} 列")
            (out / f"{table}.json").write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
            return table, total

        with ThreadPoolExecutor(6) as ex:
            counts = dict(ex.map(dump, spec))
    (out / "manifest.json").write_text(json.dumps(counts, indent=1), encoding="utf-8")
    return counts


def restore_cafes(src: Path, *, apply: bool) -> None:
    db = get_client()
    old = {r["id"]: r for r in json.loads((src / "cafes.json").read_text(encoding="utf-8"))}
    now: dict[str, Any] = {}
    while True:  # the API returns at most 1000 rows per request
        page = db.table("cafes").select("*").order("id").range(len(now), len(now) + 999).execute().data
        now |= {r["id"]: r for r in page}
        if len(page) < 1000:
            break
    for cid, row in old.items():
        if cid not in now:
            print(f"  + {row['name']}（整列補回）")
            if apply:
                db.table("cafes").insert(row).execute()
            continue
        diff = {k: v for k, v in row.items() if now[cid].get(k) != v}
        if diff:
            print(f"  ~ {row['name']}: {', '.join(diff)}")
            if apply:
                db.table("cafes").update(diff).eq("id", cid).execute()
    for cid in now.keys() - old.keys():
        if now[cid].get("business_status") != "not_found":
            print(f"  - {now[cid]['name']}（備份後才新增，隱藏）")
            if apply:
                db.table("cafes").update({"business_status": "not_found"}).eq("id", cid).execute()
    print("已還原。" if apply else "（dry-run；加 --apply 寫入）")


def main() -> None:
    ap = argparse.ArgumentParser(description="備份全部資料表／還原 cafes")
    ap.add_argument("--restore-cafes", type=Path, metavar="DIR")
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()
    if args.restore_cafes:
        restore_cafes(args.restore_cafes, apply=args.apply)
        return
    out = BACKUP_ROOT / datetime.now().strftime("%Y%m%d-%H%M%S")
    counts = dump_all(out)
    print(f"{out}\n" + "\n".join(f"  {t}: {n}" for t, n in sorted(counts.items())))


if __name__ == "__main__":
    main()
