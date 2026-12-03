"""OpenAI chat helper — gpt-4o-mini by default, JSON-only outputs."""

from __future__ import annotations

import json
import logging
import time
from functools import lru_cache
from typing import Any

import httpx

from .config import settings

logger = logging.getLogger(__name__)

OPENAI_URL = "https://api.openai.com/v1/chat/completions"


class LLMError(RuntimeError):
    pass


@lru_cache(maxsize=1)
def _http() -> httpx.Client:
    """Module-level pooled client: keep-alive across the hundreds of calls a
    pipeline run makes. httpx.Client is thread-safe, so concurrent workers can
    share it. Per-call timeouts are passed on each request."""
    return httpx.Client(
        timeout=httpx.Timeout(90.0, connect=10.0),
        limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
    )


def chat_json(
    system: str,
    user: str,
    *,
    model: str | None = None,
    max_retries: int = 2,
    timeout: float = 90.0,
) -> dict[str, Any]:
    """Call OpenAI and parse a JSON object from the response.

    Retries on transport / JSON-parse failure. Raises LLMError on final failure.
    """
    model = model or settings.openai_model
    headers = {
        "Authorization": f"Bearer {settings.openai_api_key}",
        "Content-Type": "application/json",
    }
    payload: dict[str, Any] = {
        "model": model,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
        "response_format": {"type": "json_object"},
        "temperature": 0.1,
    }

    last_err: Exception | None = None
    for attempt in range(max_retries + 1):
        try:
            resp = _http().post(OPENAI_URL, headers=headers, json=payload, timeout=timeout)
            if resp.status_code == 429:
                # Exponential backoff for rate limits
                sleep_s = 5 * (2**attempt)
                logger.warning("OpenAI 429 — sleeping %ds", sleep_s)
                time.sleep(sleep_s)
                last_err = httpx.HTTPStatusError(
                    "429", request=resp.request, response=resp
                )
                continue
            resp.raise_for_status()
            data = resp.json()
            content = data["choices"][0]["message"]["content"]
            return json.loads(content)
        except (httpx.HTTPError, KeyError, json.JSONDecodeError) as exc:
            last_err = exc
            logger.warning("LLM call failed (attempt %d): %s", attempt + 1, exc)
            time.sleep(1.5 * (attempt + 1))
    raise LLMError(f"chat_json failed after {max_retries + 1} attempts: {last_err}")
