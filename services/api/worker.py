"""Background worker — runs the full add-cafe pipeline for one cafe.

Stages (sequential; if any fails we log + bail, partial state remains in DB so
the next run picks up where this left off):

  1. Pinyin / slug          → cafes.name_pinyin / cafes.slug
                              (前端搜尋與路由需要;放最前面因為不依賴爬蟲。)
  2. Scrape Google reviews  → data/reviews/<place_id>.json + cafes meta
  3. LLM extract signals    → reviews_raw.extracted_signals
  4. Semantic merge         → cafe_tags / tag_evidence
  5. AI summary             → cafes.summary_ai
                              (要等 step 2 把評論寫進 reviews_raw 後才有素材。)

Each stage is invoked as ``<sys.executable> -m <module> ...`` (i.e. the same
``.venv/bin/python`` that runs the API) rather than imported directly, and
rather than ``uv run`` (which costs ~0.5–1s of resolver startup per stage):
  - Each module's ``main()`` parses argparse; calling it programmatically would
    mean refactoring 5+ modules. Subprocesses give us reuse for free.
  - Subprocess isolation — a Playwright crash in the scraper can't take down
    the FastAPI server.

Safety:
  - Every stage runs in its own process group, and is killed (group-wide, so
    Playwright's Chrome children die too) on timeout, error, or when the SSE
    client disconnects.
  - Subprocess output is drained in fixed-size chunks (no ``readline()``
    64 KiB LimitOverrunError) and only ever logged server-side; clients get
    structured stage events, never raw stdout or exception text.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import signal
import sys
import time
from collections import deque
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = REPO_ROOT / "src"

# Where the scraper writes per-cafe review JSON; google_extract reads from here.
# Pipeline modules use repo-relative paths ("data/reviews"), so stages run with
# cwd=REPO_ROOT.
REVIEWS_DIR = REPO_ROOT / "data" / "reviews"

PIPELINE_TIMEOUT_S = 60 * 15  # 15 min cap per stage — Playwright can be slow.
PROGRESS_INTERVAL_S = 10      # heartbeat so proxies don't drop an idle SSE stream
_READ_CHUNK = 64 * 1024
_LOG_TAIL_LINES = 40

PYTHON = sys.executable


def _stage_env() -> dict[str, str]:
    env = {**os.environ, "PYTHONUNBUFFERED": "1"}
    # The project is installed into the venv, but keep src/ importable even if
    # it was synced with --no-install-project.
    existing = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = os.pathsep.join(p for p in (str(SRC_DIR), existing) if p)
    return env


def _module_argv(module: str, *args: str) -> list[str]:
    return [PYTHON, "-m", module, *args]


async def _spawn(argv: list[str]) -> asyncio.subprocess.Process:
    return await asyncio.create_subprocess_exec(
        *argv,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
        stdin=asyncio.subprocess.DEVNULL,
        cwd=str(REPO_ROOT),
        env=_stage_env(),
        start_new_session=True,  # own process group → killpg reaches Chrome too
    )


async def _terminate(proc: asyncio.subprocess.Process, label: str) -> None:
    """Kill the stage's whole process group if it is still running."""
    if proc.returncode is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
    try:
        await asyncio.wait_for(proc.wait(), timeout=10)
    except (asyncio.TimeoutError, asyncio.CancelledError):
        logger.warning("[pipeline] stage=%s did not exit after SIGKILL", label)
    logger.warning("[pipeline] stage=%s terminated", label)


def _log_tail(label: str, tail: deque[str], level: int) -> None:
    if tail:
        logger.log(level, "[pipeline] stage=%s output tail:\n%s", label, "\n".join(tail))


async def _run_stage_stream(label: str, argv: list[str]) -> AsyncIterator[dict[str, Any]]:
    """Run one stage; yield structured progress events only.

    Events: stage_start, stage_progress{elapsed_s}, stage_done,
            stage_failed{reason: "exit"|"timeout"|"error", returncode?}
    """
    logger.info("[pipeline] start stage=%s module=%s", label, argv[2] if len(argv) > 2 else argv)
    yield {"type": "stage_start", "stage": label}

    try:
        proc = await _spawn(argv)
    except Exception:
        logger.exception("[pipeline] stage=%s failed to spawn", label)
        yield {"type": "stage_failed", "stage": label, "reason": "error"}
        return

    started = time.monotonic()
    deadline = started + PIPELINE_TIMEOUT_S
    last_progress = started
    tail: deque[str] = deque(maxlen=_LOG_TAIL_LINES)
    partial = b""
    assert proc.stdout is not None

    try:
        while True:
            now = time.monotonic()
            remaining = deadline - now
            if remaining <= 0:
                logger.error("[pipeline] stage=%s TIMED OUT after %ds", label, PIPELINE_TIMEOUT_S)
                await _terminate(proc, label)
                _log_tail(label, tail, logging.ERROR)
                yield {"type": "stage_failed", "stage": label, "reason": "timeout"}
                return

            try:
                chunk = await asyncio.wait_for(
                    proc.stdout.read(_READ_CHUNK),
                    timeout=min(remaining, PROGRESS_INTERVAL_S),
                )
            except asyncio.TimeoutError:
                chunk = None  # no output this interval; fall through to heartbeat

            if chunk == b"":
                break  # EOF
            if chunk:
                partial += chunk
                *lines, partial = partial.split(b"\n")
                for raw in lines:
                    line = raw.decode("utf-8", errors="replace").rstrip()
                    if line:
                        tail.append(line[:2000])
                if len(partial) > _READ_CHUNK:  # pathological no-newline output
                    tail.append(partial[:2000].decode("utf-8", errors="replace"))
                    partial = b""

            now = time.monotonic()
            if now - last_progress >= PROGRESS_INTERVAL_S:
                last_progress = now
                yield {
                    "type": "stage_progress",
                    "stage": label,
                    "elapsed_s": int(now - started),
                }

        try:
            await asyncio.wait_for(proc.wait(), timeout=max(deadline - time.monotonic(), 1))
        except asyncio.TimeoutError:
            await _terminate(proc, label)
            _log_tail(label, tail, logging.ERROR)
            yield {"type": "stage_failed", "stage": label, "reason": "timeout"}
            return

        if proc.returncode == 0:
            logger.info("[pipeline] stage=%s OK in %ds", label, int(time.monotonic() - started))
            _log_tail(label, tail, logging.DEBUG)
            yield {"type": "stage_done", "stage": label}
        else:
            logger.error("[pipeline] stage=%s FAILED rc=%s", label, proc.returncode)
            _log_tail(label, tail, logging.ERROR)
            yield {
                "type": "stage_failed",
                "stage": label,
                "reason": "exit",
                "returncode": proc.returncode,
            }
    except Exception:
        logger.exception("[pipeline] stage=%s error while streaming", label)
        await _terminate(proc, label)
        yield {"type": "stage_failed", "stage": label, "reason": "error"}
    finally:
        # Runs on normal exit, timeout, error, AND on client disconnect
        # (generator closed / task cancelled).
        await _terminate(proc, label)


async def _run_stage(label: str, argv: list[str]) -> bool:
    """Non-streaming wrapper: drain events, return True on success."""
    ok = False
    async with contextlib.aclosing(_run_stage_stream(label, argv)) as events:
        async for event in events:
            if event["type"] == "stage_done":
                ok = True
    return ok


def _stage_plan(cafe_id: str, place_id: str | None) -> list[tuple[str, list[str], bool]]:
    """(label, argv, required). Non-required stages don't abort the pipeline."""
    extract_args: list[str] = []
    if place_id:
        target = REVIEWS_DIR / f"{place_id}.json"
        # The file is produced by the scrape stage, so resolve lazily below.
        extract_args = ["--file", str(target)]

    return [
        # Stage 1 — name_pinyin + slug。generate_pinyin 不支援 --cafe-id,
        # 但預設只處理 missing 的列,所以直接 --apply 即可。
        ("pinyin", _module_argv("coffee_pocket.agents.prepare.generate_pinyin", "--apply"), True),
        # Stage 2 — scrape Google reviews; --update-cafe writes meta back to cafes.
        (
            "scrape",
            _module_argv(
                "coffee_pocket.agents.enrich.google_scraper",
                "--cafe-id", cafe_id, "--update-cafe",
            ),
            True,
        ),
        # Stage 2.5 — gallery photos. Non-blocking: cover_image_url was already
        # populated by the scrape stage as a fallback.
        (
            "photos",
            _module_argv("coffee_pocket.agents.enrich.google_photos_scraper", "--cafe-id", cafe_id),
            False,
        ),
        # Stage 3 — LLM extract (narrowed to this cafe's file when possible).
        ("extract", _module_argv("coffee_pocket.agents.process.google_extract", *extract_args), True),
        # Stage 4 — merge extracted signals → cafe_tags.
        (
            "semantic",
            _module_argv("coffee_pocket.agents.process.semantic", "--cafe-id", cafe_id),
            True,
        ),
        # Stage 5 — AI summary. 失敗只是少一段摘要,不擋整體 done。
        (
            "ai_summary",
            _module_argv("coffee_pocket.agents.process.ai_summary", "--cafe-id", cafe_id),
            False,
        ),
    ]


def _resolve_extract_argv(argv: list[str]) -> list[str]:
    """Drop --file if the scraper didn't produce it (fall back to bulk extract)."""
    if "--file" in argv:
        idx = argv.index("--file")
        target = Path(argv[idx + 1])
        if not target.exists():
            logger.warning(
                "[pipeline] expected reviews file missing: %s — falling back to bulk extract",
                target,
            )
            return argv[:idx] + argv[idx + 2:]
    return argv


async def run_pipeline_stream(
    cafe_id: str, place_id: str | None, job_id: str
) -> AsyncIterator[dict[str, Any]]:
    logger.info("[pipeline] job=%s cafe=%s starting stream", job_id, cafe_id)
    yield {"type": "pipeline_start", "cafe_id": cafe_id, "job_id": job_id}

    for label, argv, required in _stage_plan(cafe_id, place_id):
        if label == "extract":
            argv = _resolve_extract_argv(argv)

        success = False
        # aclosing → the stage generator's finally (process kill) runs
        # deterministically if *this* generator is closed by a disconnect.
        async with contextlib.aclosing(_run_stage_stream(label, argv)) as events:
            async for event in events:
                yield event
                if event["type"] == "stage_done":
                    success = True

        if required and not success:
            yield {"type": "pipeline_failed", "error_stage": label}
            return

    logger.info("[pipeline] job=%s cafe=%s done (stream)", job_id, cafe_id)
    yield {"type": "pipeline_done", "cafe_id": cafe_id, "job_id": job_id}


async def _run_pipeline_async(cafe_id: str, place_id: str | None, job_id: str) -> None:
    logger.info("[pipeline] job=%s cafe=%s start", job_id, cafe_id)
    async with contextlib.aclosing(run_pipeline_stream(cafe_id, place_id, job_id)) as events:
        async for event in events:
            if event["type"] in ("pipeline_failed", "pipeline_done"):
                logger.info("[pipeline] job=%s cafe=%s %s", job_id, cafe_id, event["type"])


def run_pipeline_for_cafe(cafe_id: str, job_id: str, place_id: str | None = None) -> None:
    """Sync entry point (e.g. FastAPI BackgroundTasks / scripts).

    Looks up place_id from DB if caller didn't pass it.
    """
    if not place_id:
        from coffee_pocket.db import get_client

        try:
            row = (
                get_client()
                .table("cafes")
                .select("google_place_id")
                .eq("id", cafe_id)
                .single()
                .execute()
                .data
            )
            place_id = (row or {}).get("google_place_id")
        except Exception:
            logger.warning("[pipeline] failed to look up place_id for cafe=%s", cafe_id, exc_info=True)

    try:
        asyncio.run(_run_pipeline_async(cafe_id=cafe_id, place_id=place_id, job_id=job_id))
    except Exception:
        # 任何 unhandled 都吞掉 + 記錄,免得 BackgroundTasks 直接 kill 整個請求 task。
        logger.exception("[pipeline] job=%s cafe=%s crashed", job_id, cafe_id)


__all__ = ["run_pipeline_for_cafe", "run_pipeline_stream"]
