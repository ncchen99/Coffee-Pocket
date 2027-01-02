# Cloud Run Job `cafe-refresh` (monthly data refresh). See docs/monthly-refresh.md.
# Build context = repo root; data/doorplate/tainan.csv must exist locally.
FROM ghcr.io/astral-sh/uv:0.11-python3.13-trixie-slim AS deps
WORKDIR /app
ENV UV_LINK_MODE=copy UV_COMPILE_BYTECODE=1 UV_PYTHON_DOWNLOADS=0
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --only-group refresh --no-install-project

FROM python:3.13-slim-trixie
WORKDIR /app
ENV PATH=/app/.venv/bin:$PATH PYTHONPATH=/app/src PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
COPY --from=deps /app/.venv ./.venv
COPY data/doorplate/tainan.csv ./data/doorplate/tainan.csv
COPY src ./src
USER nobody
ENTRYPOINT ["python", "-m", "coffee_pocket.agents.prepare.monthly_refresh"]
