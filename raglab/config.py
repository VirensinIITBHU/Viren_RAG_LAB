"""Runtime configuration, read once from environment variables.

Every knob has a sane default so the app boots with zero configuration
(demo mode). Set the LLM_* variables to plug in any OpenAI-compatible
provider: OpenRouter, Groq, OpenAI, Together, a local Ollama, vLLM...
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

try:  # optional, for local development
    from dotenv import load_dotenv

    load_dotenv()
except Exception:  # pragma: no cover
    pass


def _env(name: str, default: str = "") -> str:
    return os.getenv(name, default).strip()


def _first(*names: str, default: str = "") -> str:
    for n in names:
        v = _env(n)
        if v:
            return v
    return default


@dataclass(frozen=True)
class Settings:
    data_dir: Path = field(default_factory=lambda: Path(_env("RAGLAB_DATA_DIR", "data")))

    # --- LLM (any OpenAI-compatible /chat/completions endpoint) -----------
    # OPEN_ROUTER_KEY kept for backwards compatibility with v1 deployments.
    llm_api_key: str = field(default_factory=lambda: _first("LLM_API_KEY", "OPEN_ROUTER_KEY", "OPENROUTER_API_KEY"))
    llm_base_url: str = field(default_factory=lambda: _env("LLM_BASE_URL", "https://openrouter.ai/api/v1"))
    llm_model: str = field(default_factory=lambda: _env("LLM_MODEL", "meta-llama/llama-3.3-70b-instruct"))
    # Small/fast model used for query condensing and question synthesis.
    llm_fast_model: str = field(default_factory=lambda: _env("LLM_FAST_MODEL", ""))
    llm_timeout_s: float = field(default_factory=lambda: float(_env("LLM_TIMEOUT_S", "60")))

    # --- Models -------------------------------------------------------------
    embed_model: str = field(default_factory=lambda: _env("EMBED_MODEL", "BAAI/bge-small-en-v1.5"))
    rerank_model: str = field(default_factory=lambda: _env("RERANK_MODEL", "BAAI/bge-reranker-base"))
    # "auto" = use the neural model if importable/downloadable, else fall back.
    # "hash" / "lexical" force the dependency-free fallbacks (tests, tiny CPUs).
    embed_backend: str = field(default_factory=lambda: _env("EMBED_BACKEND", "auto"))
    rerank_backend: str = field(default_factory=lambda: _env("RERANK_BACKEND", "auto"))

    # --- Chunking -------------------------------------------------------------
    child_chars: int = field(default_factory=lambda: int(_env("CHILD_CHARS", "450")))
    child_overlap: int = field(default_factory=lambda: int(_env("CHILD_OVERLAP", "80")))
    parent_chars: int = field(default_factory=lambda: int(_env("PARENT_CHARS", "1500")))

    # --- Limits / safety -------------------------------------------------------
    max_upload_mb: int = field(default_factory=lambda: int(_env("MAX_UPLOAD_MB", "40")))
    # If set, destructive endpoints (delete collection/doc) require this token
    # in the X-Admin-Token header. Strongly recommended on public Spaces.
    admin_token: str = field(default_factory=lambda: _env("ADMIN_TOKEN"))
    seed_demo: bool = field(default_factory=lambda: _env("SEED_DEMO", "1") not in {"0", "false", "no"})

    @property
    def llm_enabled(self) -> bool:
        return bool(self.llm_api_key) or "localhost" in self.llm_base_url or "127.0.0.1" in self.llm_base_url

    @property
    def fast_model(self) -> str:
        return self.llm_fast_model or self.llm_model


settings = Settings()
settings.data_dir.mkdir(parents=True, exist_ok=True)
