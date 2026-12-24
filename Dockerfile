# syntax=docker/dockerfile:1
# FastAPI backend: retrieval, reranking and generation, on CPU.

FROM python:3.12-slim AS deps
COPY --from=ghcr.io/astral-sh/uv:0.9 /uv /bin/uv
ENV UV_LINK_MODE=copy UV_COMPILE_BYTECODE=1
RUN uv venv /opt/venv
ENV VIRTUAL_ENV=/opt/venv
COPY requirements.lock .
RUN --mount=type=cache,target=/root/.cache/uv \
    uv pip install --torch-backend cpu -r requirements.lock

FROM python:3.12-slim AS models
RUN pip install --no-cache-dir huggingface_hub
ENV HF_HOME=/opt/hf
COPY download_models.py .
RUN python download_models.py

FROM python:3.12-slim AS runtime
RUN useradd --system --uid 10001 --create-home app
COPY --from=deps /opt/venv /opt/venv
COPY --from=models --chown=app /opt/hf /opt/hf
ENV PATH=/opt/venv/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    HF_HOME=/opt/hf \
    HF_HUB_OFFLINE=1 \
    TOKENIZERS_PARALLELISM=false
WORKDIR /app
COPY *.py ./
USER app
EXPOSE 8000
# Liveness only. /ready also checks Postgres, Qdrant and the models.
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=5 \
    CMD ["python", "-c", "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/health', timeout=4)"]
# One worker on purpose: the BM25 cache, rate limits and running evaluations
# live in this process. Scale up the container, not the worker count.
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--no-server-header", "--timeout-graceful-shutdown", "20"]
