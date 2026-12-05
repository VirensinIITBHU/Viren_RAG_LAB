"""
llm.py

Plug-and-play LLM providers (OpenAI-compatible APIs).

Security model
--------------
* Users bring their own API key per request (header `X-LLM-Api-Key`). The key
  lives only in memory for the duration of the request / eval run. It is never
  stored, logged, or included in traces, eval configs or error messages.
* Base URLs are fixed per provider (allowlist). Users cannot point the server
  at arbitrary hosts.
* Without a user key, the server's own key is used, restricted to the models in
  SERVER_MODELS so shared credentials can't be spent on expensive models.
"""

import hashlib
import os
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field

from dotenv import load_dotenv
from openai import OpenAI

import pricing

load_dotenv()

# ==================================================
# PROVIDERS
# ==================================================

APP_URL = os.getenv("APP_URL", "https://virenraglab-frontend.vercel.app")

PROVIDERS = {
    "groq": {
        "label": "Groq",
        "base_url": os.getenv("GROQ_BASE_URL", "https://api.groq.com/openai/v1"),
        "key_env": "GROQ_API_KEY",
        "keys_url": "https://console.groq.com/keys",
        "headers": {},
    },
    "openrouter": {
        "label": "OpenRouter",
        "base_url": os.getenv("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1"),
        "key_env": "OPENROUTER_API_KEY",
        "keys_url": "https://openrouter.ai/keys",
        # Attribution headers recommended by OpenRouter.
        "headers": {"HTTP-Referer": APP_URL, "X-Title": "VirenRAGLab"},
    },
}

SERVER_PROVIDER = os.getenv("SERVER_LLM_PROVIDER", "groq")
SERVER_MODELS = [
    m.strip()
    for m in os.getenv("SERVER_MODELS", os.getenv("GROQ_MODEL", "openai/gpt-oss-120b")).split(",")
    if m.strip()
]

MAX_KEY_LENGTH = 512
MAX_MODEL_LENGTH = 200


class LLMError(Exception):
    """User-facing LLM error. `message` never contains credentials."""

    def __init__(self, message: str, status: int = 502, retryable: bool = False):
        super().__init__(message)
        self.message = message
        self.status = status
        self.retryable = retryable


@dataclass
class LLMConfig:
    provider: str
    model: str
    api_key: str = field(repr=False)
    uses_server_key: bool = False
    price_override: dict | None = None

    def public(self) -> dict:
        """Safe-to-store description (no credentials)."""
        return {
            "provider": self.provider,
            "provider_label": PROVIDERS[self.provider]["label"],
            "model": self.model,
            "key": "server" if self.uses_server_key else "user",
        }


def server_key(provider: str) -> str:
    return (os.getenv(PROVIDERS[provider]["key_env"]) or "").strip()


def _clean_override(price_override) -> dict | None:
    if not isinstance(price_override, dict):
        return None
    out = {}
    for k in ("input", "output"):
        try:
            v = float(price_override.get(k))
        except (TypeError, ValueError):
            continue
        if 0 <= v <= 10000:
            out[k] = v
    return out if len(out) == 2 else None


def resolve_llm(
    provider: str | None = None,
    model: str | None = None,
    api_key: str | None = None,
    price_override: dict | None = None,
) -> LLMConfig:
    """Validates a requested provider/model/key and returns an LLMConfig."""
    provider = (provider or SERVER_PROVIDER).strip().lower()
    if provider not in PROVIDERS:
        raise LLMError(f"Unknown provider '{provider}'. Choose one of: {', '.join(PROVIDERS)}.", 400)

    model = (model or "").strip()
    if len(model) > MAX_MODEL_LENGTH or any(c.isspace() for c in model):
        raise LLMError("Invalid model name.", 400)

    key = (api_key or "").strip()
    override = _clean_override(price_override)

    if key:
        if len(key) > MAX_KEY_LENGTH or any(c.isspace() or ord(c) < 32 for c in key):
            raise LLMError("That API key doesn't look valid.", 400)
        if not model:
            if provider == SERVER_PROVIDER and SERVER_MODELS:
                model = SERVER_MODELS[0]
            else:
                raise LLMError("Choose a model.", 400)
        return LLMConfig(provider, model, key, False, override)

    # Shared server key: restricted provider + model allowlist.
    shared = server_key(provider) if provider == SERVER_PROVIDER else ""
    if not shared:
        label = PROVIDERS[provider]["label"]
        raise LLMError(
            f"Add your own {label} API key in Model settings to use {label}.",
            400,
        )
    model = model or SERVER_MODELS[0]
    if model not in SERVER_MODELS:
        raise LLMError(
            "The shared server key only supports "
            + ", ".join(SERVER_MODELS)
            + f". Add your own {PROVIDERS[provider]['label']} API key to use other models.",
            403,
        )
    return LLMConfig(provider, model, shared, True, override)


def default_llm() -> LLMConfig:
    return resolve_llm()


# ==================================================
# CLIENTS (small LRU keyed by provider + key hash)
# ==================================================

_clients: "OrderedDict[tuple, OpenAI]" = OrderedDict()
_clients_lock = threading.Lock()
_MAX_CLIENTS = 32


def _key_hash(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


def get_client(cfg: LLMConfig) -> OpenAI:
    cache_key = (cfg.provider, _key_hash(cfg.api_key))
    with _clients_lock:
        client = _clients.get(cache_key)
        if client is not None:
            _clients.move_to_end(cache_key)
            return client
        p = PROVIDERS[cfg.provider]
        client = OpenAI(
            api_key=cfg.api_key,
            base_url=p["base_url"],
            default_headers=p["headers"] or None,
            timeout=120,
            max_retries=0,
        )
        _clients[cache_key] = client
        while len(_clients) > _MAX_CLIENTS:
            _clients.popitem(last=False)
        return client


# ==================================================
# ERRORS
# ==================================================

def map_error(exc: Exception, cfg: LLMConfig | None = None) -> LLMError:
    """Converts provider/SDK errors into friendly, credential-free messages."""
    if isinstance(exc, LLMError):
        return exc
    status = getattr(exc, "status_code", None)
    label = PROVIDERS[cfg.provider]["label"] if cfg else "The model provider"
    model = cfg.model if cfg else "the model"
    name = type(exc).__name__

    if status == 401 or name == "AuthenticationError":
        return LLMError(f"{label} rejected the API key. Check the key in Model settings.", 401)
    if status == 402:
        return LLMError(f"{label} says the account has insufficient credits.", 402)
    if status == 403 or name == "PermissionDeniedError":
        return LLMError(f"{label} denied access to {model}.", 403)
    if status == 404 or name == "NotFoundError":
        return LLMError(f"{label} doesn't have a model called '{model}'.", 404)
    if status == 429 or name == "RateLimitError":
        return LLMError(f"{label} rate limit reached. Wait a moment and try again.", 429, retryable=True)
    if status == 400 or name == "BadRequestError":
        return LLMError(f"{label} rejected the request for {model} (it may not support this kind of request).", 400)
    if name in ("APITimeoutError",):
        return LLMError(f"{label} took too long to respond.", 504, retryable=True)
    if name in ("APIConnectionError",):
        return LLMError(f"Couldn't reach {label}.", 502, retryable=True)
    if status and status >= 500:
        return LLMError(f"{label} had a server error. Try again.", 502, retryable=True)
    return LLMError(f"{label} request failed.", 502)


# ==================================================
# USAGE
# ==================================================

def _usage_dict(usage) -> dict | None:
    if usage is None:
        return None
    if not isinstance(usage, dict):
        usage = {
            "prompt_tokens": getattr(usage, "prompt_tokens", None),
            "completion_tokens": getattr(usage, "completion_tokens", None),
            "total_tokens": getattr(usage, "total_tokens", None),
        }
    p = int(usage.get("prompt_tokens") or 0)
    c = int(usage.get("completion_tokens") or 0)
    if not p and not c:
        return None
    return {"prompt_tokens": p, "completion_tokens": c, "total_tokens": int(usage.get("total_tokens") or p + c)}


def _estimate_usage(messages, text) -> dict:
    """Rough fallback (~4 chars/token) when a provider omits usage."""
    p = max(1, sum(len(m.get("content") or "") for m in messages) // 4)
    c = max(1, len(text or "") // 4) if text else 0
    return {"prompt_tokens": p, "completion_tokens": c, "total_tokens": p + c, "estimated": True}


def finalize_usage(cfg: LLMConfig, usage: dict) -> dict:
    """Adds the estimated USD cost to a usage dict."""
    prices = pricing.get_prices(cfg.provider, cfg.model, cfg.price_override)
    out = dict(usage)
    out["cost"] = pricing.estimate_cost(usage, prices)
    out["price_source"] = prices["source"] if prices else None
    return out


# ==================================================
# CALLS
# ==================================================

@dataclass
class LLMResult:
    text: str
    usage: dict
    ms: float


def complete(
    cfg: LLMConfig,
    messages: list,
    temperature: float = 0,
    max_tokens: int | None = None,
    retries: int = 0,
) -> LLMResult:
    """Non-streaming completion with optional 429/5xx backoff."""
    attempt = 0
    while True:
        start = time.perf_counter()
        try:
            kwargs = {"model": cfg.model, "messages": messages, "temperature": temperature}
            if max_tokens:
                kwargs["max_tokens"] = max_tokens
            response = get_client(cfg).chat.completions.create(**kwargs)
            text = (response.choices[0].message.content or "") if response.choices else ""
            usage = _usage_dict(getattr(response, "usage", None)) or _estimate_usage(messages, text)
            return LLMResult(text, finalize_usage(cfg, usage), round((time.perf_counter() - start) * 1000, 2))
        except Exception as exc:  # noqa: BLE001 - mapped below
            err = map_error(exc, cfg)
            if err.retryable and attempt < retries:
                attempt += 1
                time.sleep(min(30, 2 ** attempt))
                continue
            raise err from None


def stream(cfg: LLMConfig, messages: list, temperature: float = 0):
    """
    Streams a completion. Yields ("delta", text) events, then exactly one
    ("usage", usage_dict) and ("timing", {"ttft_ms", "ms"}) at the end.
    """
    start = time.perf_counter()
    ttft = None
    parts = []
    usage = None

    def _open(with_usage: bool):
        kwargs = {"model": cfg.model, "messages": messages, "temperature": temperature, "stream": True}
        if with_usage:
            kwargs["stream_options"] = {"include_usage": True}
        return get_client(cfg).chat.completions.create(**kwargs)

    try:
        try:
            response = _open(True)
        except Exception as exc:  # noqa: BLE001
            # Some providers/models reject stream_options; retry without it.
            if map_error(exc, cfg).status == 400:
                response = _open(False)
            else:
                raise
    except Exception as exc:  # noqa: BLE001
        raise map_error(exc, cfg) from None

    try:
        for chunk in response:
            chunk_usage = getattr(chunk, "usage", None)
            if chunk_usage is None:
                extra = getattr(chunk, "x_groq", None) or (getattr(chunk, "model_extra", None) or {}).get("x_groq")
                if isinstance(extra, dict):
                    chunk_usage = extra.get("usage")
            if chunk_usage is not None:
                usage = _usage_dict(chunk_usage) or usage
            if not chunk.choices:
                continue
            text = chunk.choices[0].delta.content
            if text:
                if ttft is None:
                    ttft = round((time.perf_counter() - start) * 1000, 2)
                parts.append(text)
                yield ("delta", text)
    except Exception as exc:  # noqa: BLE001
        raise map_error(exc, cfg) from None
    finally:
        try:
            response.close()
        except Exception:  # noqa: BLE001
            pass

    usage = usage or _estimate_usage(messages, "".join(parts))
    yield ("usage", finalize_usage(cfg, usage))
    yield ("timing", {"ttft_ms": ttft, "ms": round((time.perf_counter() - start) * 1000, 2)})


# ==================================================
# MODEL CATALOG
# ==================================================

_catalog_cache: dict = {}
_CATALOG_TTL = 3600


def list_models(provider: str, api_key: str | None = None) -> list[dict]:
    """
    Returns [{id, name, context_length, pricing: {input, output} | None,
    server_allowed}] for a provider. Cached for an hour.
    """
    if provider not in PROVIDERS:
        raise LLMError(f"Unknown provider '{provider}'.", 400)

    now = time.time()
    cached = _catalog_cache.get(provider)
    if cached and now - cached[0] < _CATALOG_TTL:
        models = cached[1]
    else:
        if provider == "openrouter":
            models = pricing.openrouter_catalog()
        else:
            key = (api_key or "").strip() or server_key(provider)
            models = None
            if key:
                try:
                    listed = get_client(LLMConfig(provider, "", key)).models.list()
                    models = []
                    for m in listed.data:
                        extra = getattr(m, "model_extra", None) or {}
                        if extra.get("active") is False:
                            continue
                        models.append({
                            "id": m.id,
                            "name": m.id,
                            "context_length": extra.get("context_window"),
                        })
                except Exception as exc:  # noqa: BLE001
                    if (api_key or "").strip():
                        raise map_error(exc, LLMConfig(provider, "", key)) from None
                    models = None
            if models is None:
                models = [{"id": mid, "name": mid, "context_length": None} for mid in pricing.GROQ_PRICES]
            for m in models:
                m["pricing"] = pricing.table_price(provider, m["id"])
            models.sort(key=lambda m: m["id"])
        _catalog_cache[provider] = (now, models)

    allowed = set(SERVER_MODELS) if provider == SERVER_PROVIDER and server_key(provider) else set()
    return [dict(m, server_allowed=m["id"] in allowed) for m in models]


def providers_info() -> list[dict]:
    return [
        {
            "id": pid,
            "label": p["label"],
            "keys_url": p["keys_url"],
            "server_key": pid == SERVER_PROVIDER and bool(server_key(pid)),
            "server_models": SERVER_MODELS if pid == SERVER_PROVIDER and server_key(pid) else [],
        }
        for pid, p in PROVIDERS.items()
    ]
