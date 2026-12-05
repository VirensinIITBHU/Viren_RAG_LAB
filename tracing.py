"""
tracing.py

Per-answer pipeline traces: what every stage saw and produced, plus model
calls, token usage, estimated cost and timings.

Traces only ever receive `LLMConfig.public()` (no credentials).
"""

import json
import time
from datetime import datetime, timezone

SNIPPET_CHARS = 200
MAX_STAGE_ITEMS = 100
MAX_PROMPT_CHARS = 60_000
MAX_TRACE_BYTES = 1_500_000


def _page(payload: dict):
    raw = payload.get("page")
    if raw is None:
        raw = payload.get("page_number")
    return raw + 1 if isinstance(raw, int) else raw


def candidate(rank: int, chunk_id, payload: dict, score, score_type: str, **extra) -> dict:
    text = (payload or {}).get("text") or ""
    item = {
        "rank": rank,
        "chunk_id": chunk_id,
        "paper": (payload or {}).get("paper_name"),
        "page": _page(payload or {}),
        "score": None if score is None else round(float(score), 6),
        "score_type": score_type,
        "snippet": text[:SNIPPET_CHARS],
    }
    item.update(extra)
    return item


class Trace:
    def __init__(self, query: str, pipeline: dict | None = None, llm: dict | None = None):
        self._start = time.perf_counter()
        self.data = {
            "version": 1,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "query": query,
            "pipeline": pipeline or {},
            "llm": llm or {},
            "route": None,
            "router": None,
            "rewrite": None,
            "stages": [],
            "final": [],
            "prompt": None,
            "llm_calls": [],
            "usage": None,
            "cost": None,
            "timings": {},
            "error": None,
        }

    # -------- recording ---------------------------------------------------

    def set_router(self, result: dict):
        self.data["router"] = result
        self.data["route"] = result.get("route")

    def set_rewrite(self, original: str, rewritten: str, ms: float | None = None, skipped: str | None = None):
        self.data["rewrite"] = {
            "original": original,
            "rewritten": rewritten,
            "changed": rewritten != original,
            "ms": ms,
            "skipped": skipped,
        }

    def add_stage(self, name: str, items: list, ms: float | None = None, enabled: bool = True, **extra):
        stage = {
            "name": name,
            "enabled": enabled,
            "ms": ms,
            "count": len(items),
            "items": items[:MAX_STAGE_ITEMS],
        }
        stage.update(extra)
        self.data["stages"].append(stage)

    def set_final(self, items: list):
        self.data["final"] = items

    def set_prompt(self, prompt: str):
        self.data["prompt"] = prompt[:MAX_PROMPT_CHARS]
        if len(prompt) > MAX_PROMPT_CHARS:
            self.data["prompt_truncated"] = len(prompt)

    def add_llm_call(self, kind: str, llm_public: dict, usage: dict | None, ms: float | None, ttft_ms: float | None = None):
        self.data["llm_calls"].append({
            "kind": kind,
            "provider": llm_public.get("provider"),
            "model": llm_public.get("model"),
            "usage": {k: v for k, v in (usage or {}).items() if k in ("prompt_tokens", "completion_tokens", "total_tokens", "estimated")},
            "cost": (usage or {}).get("cost"),
            "price_source": (usage or {}).get("price_source"),
            "ms": ms,
            "ttft_ms": ttft_ms,
        })

    def set_timing(self, key: str, ms: float | None):
        self.data["timings"][key] = ms

    def set_error(self, message: str):
        self.data["error"] = message

    # -------- totals / output ---------------------------------------------

    def totals(self) -> tuple[dict, float | None]:
        calls = self.data["llm_calls"]
        usage = {
            "prompt_tokens": sum(c["usage"].get("prompt_tokens", 0) for c in calls),
            "completion_tokens": sum(c["usage"].get("completion_tokens", 0) for c in calls),
        }
        usage["total_tokens"] = usage["prompt_tokens"] + usage["completion_tokens"]
        usage["estimated"] = any(c["usage"].get("estimated") for c in calls)
        costs = [c["cost"] for c in calls]
        known = [c for c in costs if c is not None]
        cost = round(sum(known), 8) if known else None
        usage["cost_partial"] = bool(known) and len(known) != len(costs)
        return usage, cost

    def finish(self) -> dict:
        usage, cost = self.totals()
        self.data["usage"] = usage
        self.data["cost"] = cost
        self.data["timings"]["total_ms"] = round((time.perf_counter() - self._start) * 1000, 2)
        return self.data

    def to_json(self) -> str:
        data = self.finish()
        out = json.dumps(data, default=str)
        if len(out.encode()) > MAX_TRACE_BYTES:
            # Keep the trace useful but bounded: drop snippets, then the prompt.
            for stage in data["stages"]:
                for item in stage["items"]:
                    item["snippet"] = item["snippet"][:60]
            out = json.dumps(data, default=str)
            if len(out.encode()) > MAX_TRACE_BYTES:
                data["prompt"] = (data["prompt"] or "")[:5000]
                data["prompt_truncated"] = True
                out = json.dumps(data, default=str)
        return out
