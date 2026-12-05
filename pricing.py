"""
pricing.py

Estimated LLM pricing (USD per 1M tokens).

* OpenRouter: live list prices from its public model catalog (cached).
* Groq: Groq has no pricing API, so this is a static table of list prices.
  These are ESTIMATES: verify at https://groq.com/pricing and update
  GROQ_PRICES (or let users set an override in the UI).
"""

import os
import threading
import time

import httpx

# Groq list prices (input, output) in USD per 1M tokens. Last reviewed 2025;
# treat as estimates and update when Groq changes pricing.
GROQ_PRICES = {
    "openai/gpt-oss-120b": (0.15, 0.75),
    "openai/gpt-oss-20b": (0.10, 0.50),
    "llama-3.3-70b-versatile": (0.59, 0.79),
    "llama-3.1-8b-instant": (0.05, 0.08),
    "meta-llama/llama-4-scout-17b-16e-instruct": (0.11, 0.34),
    "meta-llama/llama-4-maverick-17b-128e-instruct": (0.20, 0.60),
    "qwen/qwen3-32b": (0.29, 0.59),
    "moonshotai/kimi-k2-instruct": (1.00, 3.00),
}

OPENROUTER_MODELS_URL = os.getenv("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1").rstrip("/") + "/models"
_OR_TTL = 3600
_or_cache = {"at": 0.0, "models": None}
_or_lock = threading.Lock()


def _per_million(value) -> float | None:
    """OpenRouter prices are strings in USD per token."""
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    if v < 0:  # "-1" means variable pricing
        return None
    return round(v * 1_000_000, 6)


def openrouter_catalog() -> list[dict]:
    """[{id, name, context_length, pricing}] from OpenRouter (cached 1h)."""
    with _or_lock:
        if _or_cache["models"] is not None and time.time() - _or_cache["at"] < _OR_TTL:
            return _or_cache["models"]
    response = httpx.get(OPENROUTER_MODELS_URL, timeout=20)
    response.raise_for_status()
    models = []
    for m in response.json().get("data", []):
        p = m.get("pricing") or {}
        inp, out = _per_million(p.get("prompt")), _per_million(p.get("completion"))
        models.append({
            "id": m.get("id"),
            "name": m.get("name") or m.get("id"),
            "context_length": m.get("context_length"),
            "pricing": {"input": inp, "output": out} if inp is not None and out is not None else None,
        })
    models = [m for m in models if m["id"]]
    models.sort(key=lambda m: m["id"])
    with _or_lock:
        _or_cache.update(at=time.time(), models=models)
    return models


def table_price(provider: str, model: str) -> dict | None:
    if provider == "groq" and model in GROQ_PRICES:
        inp, out = GROQ_PRICES[model]
        return {"input": inp, "output": out}
    return None


def get_prices(provider: str, model: str, override: dict | None = None) -> dict | None:
    """{input, output, source} in USD per 1M tokens, or None if unknown."""
    if override and "input" in override and "output" in override:
        return {"input": float(override["input"]), "output": float(override["output"]), "source": "override"}
    if provider == "openrouter":
        try:
            for m in openrouter_catalog():
                if m["id"] == model and m["pricing"]:
                    return {**m["pricing"], "source": "openrouter"}
        except Exception:  # noqa: BLE001 - pricing must never break a request
            return None
        return None
    price = table_price(provider, model)
    return {**price, "source": f"{provider}-table"} if price else None


def estimate_cost(usage: dict | None, prices: dict | None) -> float | None:
    """Estimated USD cost of one call, or None when the price is unknown."""
    if not usage or not prices:
        return None
    cost = (
        usage.get("prompt_tokens", 0) * prices["input"]
        + usage.get("completion_tokens", 0) * prices["output"]
    ) / 1_000_000
    return round(cost, 8)
