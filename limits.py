"""
limits.py

Per-user rate limits for the endpoints that cost money or CPU. Counts are kept
in this process, which is enough because the API runs as a single worker.

    RATE_LIMIT_CHAT=30      questions per minute
    RATE_LIMIT_UPLOAD=20    uploads and chunking previews per minute
    RATE_LIMIT_EVAL=10      question generation and evaluation runs per minute

0 turns a limit off. Guests get half.
"""

import os
import threading
import time
from collections import defaultdict, deque

from fastapi import Depends, HTTPException

from auth import CurrentUser, get_current_user

WINDOW_SECONDS = 60
_hits: dict[tuple[str, str], deque] = defaultdict(deque)
_lock = threading.Lock()


def _limit(name: str, default: int) -> int:
    return int(os.getenv(f"RATE_LIMIT_{name.upper()}", str(default)))


def check(name: str, user: CurrentUser, limit: int, now: float | None = None):
    if limit <= 0:
        return
    if user.is_anonymous:
        limit = max(1, limit // 2)
    now = time.monotonic() if now is None else now
    with _lock:
        if len(_hits) > 10_000:  # forget idle users
            for key in [k for k, v in _hits.items() if not v or v[-1] <= now - WINDOW_SECONDS]:
                del _hits[key]
        hits = _hits[(name, user.id)]
        while hits and hits[0] <= now - WINDOW_SECONDS:
            hits.popleft()
        if len(hits) >= limit:
            wait = max(1, int(hits[0] + WINDOW_SECONDS - now) + 1)
            raise HTTPException(
                status_code=429,
                detail=f"Too many requests. Try again in {wait} seconds.",
                headers={"Retry-After": str(wait)},
            )
        hits.append(now)


def rate_limit(name: str, default: int):
    """FastAPI dependency factory."""
    limit = _limit(name, default)

    def dependency(user: CurrentUser = Depends(get_current_user)):
        check(name, user, limit)

    return Depends(dependency)


chat_limit = rate_limit("chat", 30)
upload_limit = rate_limit("upload", 20)
eval_limit = rate_limit("eval", 10)
