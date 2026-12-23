"""
observability.py

Endpoints for AI engineers: model catalog (with pricing), key test, pipeline
traces, answer feedback, token/cost usage, and a chunk browser.

All endpoints require login and only ever return the caller's own data.
"""

import json
from collections import defaultdict
from datetime import datetime, timedelta

import numpy as np
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from qdrant_client.models import FieldCondition, Filter, MatchAny, MatchValue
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


# ==================================================
# EMBEDDING MAP
# ==================================================

def project_3d(vectors: np.ndarray) -> tuple[np.ndarray, float]:
    """PCA to three axes, scaled to [-1, 1]. Returns (points, share of variance kept)."""
    centered = vectors - vectors.mean(axis=0)
    values, axes = np.linalg.eigh(centered.T @ centered)  # ascending
    total = float(values.sum())
    top = axes[:, ::-1][:, :3]
    # An eigenvector's sign is arbitrary; fix it so the map doesn't flip between loads.
    top = top * np.where(top[np.abs(top).argmax(axis=0), range(3)] < 0, -1, 1)
    points = centered @ top
    scale = float(np.abs(points).max()) or 1.0
    kept = float(values[::-1][:3].sum()) / total if total > 0 else 1.0
    return points / scale, kept


@router.get("/collections/{collection_name}/map")
def embedding_map(
    collection_name: str,
    limit: int = Query(1500, ge=10, le=3000),
    include: list[str] = Query([], max_length=40),
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    """
    The collection's chunk embeddings projected to 3D. Large collections are
    sampled (point ids are random UUIDs, so the first `limit` are a fair
    sample); chunks named in `include` are always part of it.
    """
    collection = get_collection(db, collection_name, user.id)
    if not collection:
        raise HTTPException(status_code=404, detail="Collection not found")
    client = get_qdrant_client()
    empty = {"total": 0, "variance": None, "points": []}
    if not client.collection_exists(collection.store_name):
        return empty

    fields = ["chunk_id", "paper_name", "page", "text"]
    found, _ = client.scroll(collection.store_name, limit=limit, with_payload=fields, with_vectors=True)
    if include:
        wanted, _ = client.scroll(
            collection.store_name, limit=len(include), with_payload=fields, with_vectors=True,
            scroll_filter=Filter(must=[FieldCondition(key="chunk_id", match=MatchAny(any=include))]),
        )
        found = list({p.id: p for p in [*found, *wanted]}.values())
    if not found:
        return empty

    points, kept = project_3d(np.asarray([p.vector for p in found], dtype=np.float64))
    return {
        "total": client.count(collection.store_name).count,
        "variance": round(kept, 4),
        "points": [
            {
                "chunk_id": p.payload.get("chunk_id"),
                "document": p.payload.get("paper_name"),
                "page": p.payload["page"] + 1 if isinstance(p.payload.get("page"), int) else None,
                "text": (p.payload.get("text") or "")[:180],
                "xyz": [round(float(v), 4) for v in xyz],
            }
            for p, xyz in zip(found, points)
        ],
    }
