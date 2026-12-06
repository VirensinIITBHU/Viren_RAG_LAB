"""
observability.py

Endpoints for AI engineers: model catalog (with pricing), key test, pipeline
traces, answer feedback, token/cost usage, and a chunk browser.

All endpoints require login and only ever return the caller's own data.
"""

import json
from collections import defaultdict
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from qdrant_client.models import FieldCondition, Filter, MatchValue
from sqlalchemy.orm import Session

from auth import CurrentUser, get_current_user
from database import (
    UsageEvent,
    get_collection,
    get_db,
    get_owned_message,
    get_trace,
    list_document_names,
    set_feedback,
)
from llm import LLMError, complete, list_models, providers_info
from retrieve import get_qdrant_client
from schemas import LLMRequest, llm_api_key, resolve_request_llm

router = APIRouter()


# ==================================================
# MODELS
# ==================================================

@router.get("/llm/providers")
def llm_providers(user: CurrentUser = Depends(get_current_user)):
    return {"providers": providers_info()}


@router.get("/llm/models")
def llm_models(
    provider: str = Query(...),
    user: CurrentUser = Depends(get_current_user),
    api_key: str | None = Depends(llm_api_key),
):
    try:
        return {"provider": provider, "models": list_models(provider, api_key)}
    except LLMError as e:
        raise HTTPException(status_code=e.status, detail=e.message) from None
    except Exception:  # noqa: BLE001
        raise HTTPException(status_code=502, detail="Couldn't load the model list. Try again.") from None


@router.post("/llm/test")
def llm_test(
    spec: LLMRequest,
    user: CurrentUser = Depends(get_current_user),
    api_key: str | None = Depends(llm_api_key),
):
    """Sends a tiny request to check that the key/model work."""
    cfg = resolve_request_llm(spec, api_key)
    try:
        result = complete(cfg, [{"role": "user", "content": "Reply with the single word: OK"}], temperature=0, max_tokens=5)
    except LLMError as e:
        raise HTTPException(status_code=e.status, detail=e.message) from None
    return {"ok": True, "llm": cfg.public(), "reply": (result.text or "").strip()[:40], "ms": result.ms, "usage": result.usage}


# ==================================================
# TRACES
# ==================================================

@router.get("/traces/{message_id}")
def trace(
    message_id: int,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    record = get_trace(db, message_id, user.id)
    if not record:
        raise HTTPException(status_code=404, detail="No trace for this message")
    return json.loads(record.data)


# ==================================================
# FEEDBACK
# ==================================================

class FeedbackRequest(BaseModel):
    rating: int = Field(..., ge=-1, le=1)  # 1 = 👍, -1 = 👎, 0 = clear
    note: str | None = Field(None, max_length=2000)


@router.post("/messages/{message_id}/feedback")
def feedback(
    message_id: int,
    request: FeedbackRequest,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    message = get_owned_message(db, message_id, user.id)
    if not message or message.role != "assistant":
        raise HTTPException(status_code=404, detail="Message not found")
    row = set_feedback(db, message_id, user.id, request.rating, (request.note or "").strip() or None)
    return {"message_id": message_id, "rating": row.rating if row else None, "note": row.note if row else None}


# ==================================================
# USAGE / COST
# ==================================================

@router.get("/usage")
def usage(
    days: int = Query(30, ge=1, le=365),
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    since = datetime.utcnow() - timedelta(days=days)
    rows = (
        db.query(UsageEvent)
        .filter(UsageEvent.user_id == user.id, UsageEvent.created_at >= since)
        .all()
    )

    def bucket():
        return {"calls": 0, "prompt_tokens": 0, "completion_tokens": 0, "cost": 0.0, "unpriced_calls": 0}

    total, by_model, by_day, by_kind = bucket(), defaultdict(bucket), defaultdict(bucket), defaultdict(bucket)
    for r in rows:
        for b in (total, by_model[f"{r.provider}:{r.model}"], by_day[r.created_at.date().isoformat()], by_kind[r.kind]):
            b["calls"] += 1
            b["prompt_tokens"] += r.prompt_tokens
            b["completion_tokens"] += r.completion_tokens
            if r.cost is None:
                b["unpriced_calls"] += 1
            else:
                b["cost"] += r.cost

    def rounded(b):
        return {**b, "cost": round(b["cost"], 6)}

    return {
        "days": days,
        "total": rounded(total),
        "by_model": sorted(
            ({"provider": k.split(":", 1)[0], "model": k.split(":", 1)[1], **rounded(v)} for k, v in by_model.items()),
            key=lambda x: x["cost"],
            reverse=True,
        ),
        "by_day": [{"date": d, **rounded(v)} for d, v in sorted(by_day.items())],
        "by_kind": {k: rounded(v) for k, v in by_kind.items()},
        "estimated": True,
    }


# ==================================================
# CHUNK BROWSER
# ==================================================

@router.get("/collections/{collection_name}/documents/{filename}/chunks")
def document_chunks(
    collection_name: str,
    filename: str,
    offset: str | None = Query(None, max_length=200),
    limit: int = Query(20, ge=1, le=100),
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    collection = get_collection(db, collection_name, user.id)
    if not collection or filename not in list_document_names(db, collection.id):
        raise HTTPException(status_code=404, detail="Document not found")

    paper_name = filename[:-4] if filename.lower().endswith(".pdf") else filename
    client = get_qdrant_client()
    if not client.collection_exists(collection.store_name):
        return {"chunks": [], "next_offset": None}

    points, next_offset = client.scroll(
        collection_name=collection.store_name,
        scroll_filter=Filter(must=[FieldCondition(key="paper_name", match=MatchValue(value=paper_name))]),
        limit=limit,
        offset=offset or None,
        with_payload=True,
        with_vectors=False,
    )
    chunks = []
    for p in points:
        payload = p.payload or {}
        page = payload.get("page")
        chunks.append({
            "id": str(p.id),
            "chunk_id": payload.get("chunk_id"),
            "page": page + 1 if isinstance(page, int) else page,
            "chars": len(payload.get("text") or ""),
            "tokens": payload.get("tokens"),
            "strategy": payload.get("chunk_strategy"),
            "text": payload.get("text") or "",
        })
    return {"chunks": chunks, "next_offset": str(next_offset) if next_offset is not None else None}
