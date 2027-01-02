"""Unattended monthly refresh, run by Cloud Run Job ``cafe-refresh``.

    lock → look up → plan → guards → backup → write → verify → report

Closures, temporary closures, reopenings and coordinates are applied under
``MONTHLY_LIMITS``; if any limit is exceeded nothing at all is written and the
job fails, which sends the alert e-mail. Moves, name mismatches and possible new
cafes are only reported. Re-running is safe: a second run finds nothing to do.

Everything lives in one private bucket (``REFRESH_BUCKET``):

    backups/<run>.tar.gz   full dump, includes user data — deleted after 90 days
    reports/latest.md      what the last run did; reports/<run>.md for history
    state/lock             held while a run is in progress
    state/seen.json        review items already reported, so new ones stand out

    python -m coffee_pocket.agents.prepare.monthly_refresh               # dry-run
    python -m coffee_pocket.agents.prepare.monthly_refresh --apply
    python -m coffee_pocket.agents.prepare.monthly_refresh --apply --simulate-closed 6
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tarfile
import tempfile
import traceback
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator, Protocol

from ..maintenance.backup_db import dump_all
from ..shared.doorplate import get_index
from ..sources.candidates import Candidate, find_candidates
from .refresh_cafes import (
    Limits, Plan, RefreshAborted, apply_plan, build_plan, check_guards, decode_point, fetch_places, fetch_rows,
)

MONTHLY_LIMITS = Limits(closed_ratio=0.02, closed=5, hidden=10, updates=20)
MAX_PLACES_CALLS = 600
# Longer than the job's task timeout, so a lock this old belongs to a dead run.
LOCK_TTL = timedelta(hours=1)
TAIPEI = timezone(timedelta(hours=8))

LABELS = {
    "status:permanently_closed": "新標永久歇業",
    "status:temporarily_closed": "新標暫停營業",
    "status:operational": "恢復營業",
    "location:wrong_source": "座標修正",
    "review:address_conflict": "地址對不上，可能搬遷或連到分店",
    "review:status_of_other_place": "營業狀態有變，但位置對不上",
    "review:renamed": "營業狀態有變，但店名對不上",
    "review:reopened": "已標歇業，來源顯示營業中",
    "review:place_id_gone": "place id 已失效",
    "review:no_place_id": "沒有 place id",
    "review:lookup_failed": "這次查詢失敗",
}


class Locked(Exception):
    pass


class Store(Protocol):
    def read(self, name: str) -> tuple[str, int, datetime] | None: ...  # text, generation, created
    def write(self, name: str, text: str) -> None: ...
    def create(self, name: str, text: str) -> int | None: ...  # None if it already exists
    def delete(self, name: str, generation: int) -> None: ...
    def upload_new(self, name: str, path: Path) -> str: ...


class GcsStore:
    def __init__(self, bucket: str):
        from google.cloud import storage  # only the job image has this

        self._bucket = storage.Client().bucket(bucket)

    def read(self, name):
        from google.api_core.exceptions import NotFound

        blob = self._bucket.blob(name)
        try:
            text = blob.download_as_text()
            blob.reload()
        except NotFound:
            return None
        return text, blob.generation, blob.time_created

    def write(self, name, text):
        blob = self._bucket.blob(name)
        blob.cache_control = "no-store"
        kind = "application/json" if name.endswith(".json") else "text/plain"
        blob.upload_from_string(text, content_type=f"{kind}; charset=utf-8", checksum="crc32c")

    def create(self, name, text):
        from google.api_core.exceptions import PreconditionFailed

        blob = self._bucket.blob(name)
        try:
            blob.upload_from_string(text, if_generation_match=0)
        except PreconditionFailed:
            return None
        return blob.generation

    def delete(self, name, generation):
        from google.api_core.exceptions import NotFound, PreconditionFailed

        try:
            self._bucket.blob(name).delete(if_generation_match=generation)
        except (NotFound, PreconditionFailed):
            pass  # someone else already took it over

    def upload_new(self, name, path):
        # if_generation_match=0: never overwrite an earlier backup.
        self._bucket.blob(name).upload_from_filename(str(path), if_generation_match=0, checksum="crc32c")
        return f"gs://{self._bucket.name}/{name}"


@contextmanager
def run_lock(store: Store, run_id: str) -> Iterator[None]:
    gen = store.create("state/lock", run_id)
    if gen is None and (held := store.read("state/lock")):
        holder, old_gen, since = held
        if datetime.now(timezone.utc) - since < LOCK_TTL:
            raise Locked(holder)
        store.delete("state/lock", old_gen)
        gen = store.create("state/lock", run_id)
    if gen is None:
        raise Locked("另一份執行")
    try:
        yield
    finally:
        store.delete("state/lock", gen)


def backup(store: Store, run_id: str, expected_cafes: int) -> str:
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / run_id
        counts = dump_all(out)
        if counts.get("cafes", 0) < expected_cafes:
            raise RefreshAborted(f"備份只有 {counts.get('cafes')} 家店，少於 {expected_cafes}，不寫入")
        archive = Path(tmp) / f"{run_id}.tar.gz"
        with tarfile.open(archive, "w:gz") as tar:
            tar.add(out, arcname=run_id)
        return store.upload_new(f"backups/{run_id}.tar.gz", archive)


def fake_closures(rows: list[dict[str, Any]], n: int) -> dict[str, dict[str, Any]]:
    """Google's answer if nothing had changed except ``n`` shops closing for good."""
    google = {"operational": "OPERATIONAL", "temporarily_closed": "CLOSED_TEMPORARILY"}
    places = {
        r["id"]: {
            "displayName": {"text": r["name"]},
            "businessStatus": google.get(r["business_status"], "CLOSED_PERMANENTLY"),
        }
        for r in rows if not r["duplicate_of"]
    }
    for r in [r for r in rows if r["id"] in places and r["business_status"] == "operational"][:n]:
        places[r["id"]]["businessStatus"] = "CLOSED_PERMANENTLY"
    return places


def render(run: dict[str, Any], plan: Plan | None, candidates: list[Candidate], seen: set[str]) -> tuple[str, set[str]]:
    """Markdown report, plus the keys of every open item in it."""
    test = "（模擬測試，歇業的店是假的）" if run["mode"] == "simulate" else ""
    lines = [f"# 咖啡口袋每月更新：{run['result']}{test}", "", f"執行時間：{run['time']}（台北時間）"]
    if run.get("problems"):
        lines += ["", "## 為什麼沒有寫入", "", *(f"- {p}" for p in run["problems"])]
    if plan is None:
        return "\n".join(lines) + "\n", set()
    lines += [
        "", "## 筆數", "",
        f"- 店家總數：{run['rows']}（營業中 {run['visible']}）",
        f"- {'更新' if run.get('applied') else '會更新'}：{len(plan.updates)} 家",
        f"- Places 查詢：{run['places_calls']} 次",
        f"- 備份：{run.get('backup') or '沒有寫入，所以沒有備份'}",
    ]
    keys: set[str] = set()

    def section(title: str, items: list[tuple[str, str]]) -> None:
        fresh = [t for k, t in items if k not in seen]
        old = [t for k, t in items if k in seen]
        keys.update(k for k, _ in items)
        lines.extend(["", f"### {title}（{len(items)}，新出現 {len(fresh)}）", ""])
        lines.extend([*(f"- 【新】{t}" for t in fresh), *(f"- {t}" for t in old)])

    changes = {k: v for k, v in sorted(plan.log.items()) if not k.startswith("review:")}
    reviews = {k: v for k, v in sorted(plan.log.items()) if k.startswith("review:")}
    lines += ["", "## 資料變更"] + ([] if changes else ["", "沒有。"])
    for kind, texts in changes.items():
        lines += ["", f"### {LABELS.get(kind, kind)}（{len(texts)}）", "", *(f"- {t}" for t in texts)]
    lines += ["", "## 待確認（沒有改資料）"] + ([] if reviews else ["", "沒有。"])
    for kind, texts in reviews.items():
        section(LABELS.get(kind, kind), [(f"{kind}|{t}", t) for t in texts])
    lines += ["", "## 新店候選（沒有上架）", "", "來自 Cafe Nomad 和 © OpenStreetMap contributors，可能已經歇業，要查證後才能加入。"]
    if run.get("source_errors"):
        lines += ["", "這次讀不到：" + "、".join(run["source_errors"])]
    fresh = [c for c in candidates if c.key not in seen]
    keys.update(c.key for c in candidates)
    lines += ["", f"共 {len(candidates)} 家，新出現 {len(fresh)} 家。以前列過的不重複列出。", "", *(f"- {c}" for c in fresh)]
    return "\n".join(lines) + "\n", keys


def log(severity: str, message: str, **fields: Any) -> None:
    print(json.dumps({"severity": severity, "message": message, **fields}, ensure_ascii=False), flush=True)


def run(store: Store, *, apply: bool, simulate_closed: int = 0, now: datetime | None = None) -> dict[str, Any]:
    now = now or datetime.now(TAIPEI)
    run_id = now.strftime("%Y%m%dT%H%M%S")
    info: dict[str, Any] = {
        "run_id": run_id, "time": now.strftime("%Y-%m-%d %H:%M"), "result": "執行失敗", "problems": [],
        "mode": "simulate" if simulate_closed else "apply" if apply else "dry-run",
    }
    plan: Plan | None = None
    candidates: list[Candidate] = []
    previous = store.read("state/seen.json")
    seen = set(json.loads(previous[0])) if previous else set()
    with run_lock(store, run_id):
        try:
            rows = fetch_rows()
            places, calls = (
                (fake_closures(rows, simulate_closed), 0)
                if simulate_closed else fetch_places(rows, max_calls=MAX_PLACES_CALLS)
            )
            plan = build_plan(rows, places, {}, get_index())
            info |= {
                "rows": len(rows), "places_calls": calls, "updates": len(plan.updates),
                "visible": sum(r["business_status"] == "operational" and not r["duplicate_of"] for r in rows),
                "counts": {k: len(v) for k, v in sorted(plan.log.items())},
            }
            if problems := check_guards(plan, rows, MONTHLY_LIMITS):
                info["problems"] = problems
                raise RefreshAborted("差異超過門檻，整批沒有寫入：" + "；".join(problems))
            if not simulate_closed:
                candidates, info["source_errors"] = find_candidates(rows, decode_point)
                info["counts"]["candidates"] = len(candidates)
            if apply and not simulate_closed:
                info["backup"] = backup(store, run_id, len(rows))
                apply_plan(plan)
                left = build_plan(fetch_rows(), places, {}, get_index()).updates
                if left:
                    raise RuntimeError(f"寫入後核對不符，還有 {len(left)} 家和預期不同")
                info["result"] = "已寫入" if plan.updates else "已完成，沒有資料要改"
                info["applied"] = True
            else:
                info["result"] = "只預覽，沒有寫入"
        except Exception as exc:
            info["problems"] = info["problems"] or [f"{type(exc).__name__}: {exc}"]
            raise
        finally:
            report, keys = render(info, plan, candidates, seen)
            info["new_items"] = len(keys - seen)
            store.write(f"reports/{run_id}.md", report)
            store.write("reports/latest.md", report)
            if info.get("applied"):
                store.write("state/seen.json", json.dumps(sorted(keys), ensure_ascii=False))
            info["report"] = report
    return info


def main() -> None:
    ap = argparse.ArgumentParser(description="每月更新店家資料（預設 dry-run）")
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true", help="通過門檻後備份並寫入")
    mode.add_argument("--dry-run", action="store_true", help="預設值；用來覆蓋排程的 --apply")
    ap.add_argument("--simulate-closed", type=int, default=0, metavar="N",
                    help="假裝有 N 家歇業來測試門檻與通知；不呼叫 Places，也絕不寫入")
    args = ap.parse_args()
    try:
        info = run(GcsStore(os.environ["REFRESH_BUCKET"]), apply=args.apply, simulate_closed=args.simulate_closed)
    except Locked as exc:
        log("WARNING", f"已有另一份在執行（{exc}），這次不做事")
        return
    except RefreshAborted as exc:
        log("ERROR", f"{'模擬測試' if args.simulate_closed else '每月更新'}失敗：{exc}")
        sys.exit(1)
    except Exception as exc:
        # Type and location only: messages from HTTP clients can quote user rows.
        where = traceback.extract_tb(exc.__traceback__)[-1]
        log("ERROR", f"每月更新失敗：{type(exc).__name__}（{Path(where.filename).name}:{where.lineno}）")
        sys.exit(1)
    report = info.pop("report")
    log("INFO", report, summary=info)


if __name__ == "__main__":
    main()
