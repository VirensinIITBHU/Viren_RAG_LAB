"""
eval_api.py

Evaluation lab endpoints. Everything is scoped to the logged-in user.
"""

import json
from datetime import datetime

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import func
from sqlalchemy.orm import Session

from auth import CurrentUser, get_current_user
from database import (
    Collection,
    EvalItem,
    EvalResult,
    EvalRun,
    EvalSet,
    delete_eval_set_records,
    get_collection,
    get_db,
    record_usage,
)
from eval_runner import active_runs_for, cancel_run, start_run
from limits import eval_limit
from evals import sample_chunks, synthesize_item
from llm import LLMError
from pipeline import PipelineConfig
from retrieve import get_qdrant_client
from schemas import LLMRequest, llm_api_key, resolve_request_llm

router = APIRouter(prefix="/eval")

MAX_ITEMS_PER_SET = 500
MAX_SYNTH_PER_CALL = 20


# ==================================================
# HELPERS
# ==================================================

def _owned_set(db: Session, set_id: int, user_id: str) -> EvalSet:
    eval_set = db.query(EvalSet).filter(EvalSet.id == set_id, EvalSet.user_id == user_id).first()
    if not eval_set:
        raise HTTPException(status_code=404, detail="Test set not found")
    return eval_set


def _owned_run(db: Session, run_id: int, user_id: str) -> EvalRun:
    run = db.query(EvalRun).filter(EvalRun.id == run_id, EvalRun.user_id == user_id).first()
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")
    return run


def _item_json(item: EvalItem) -> dict:
    return {
        "id": item.id,
        "question": item.question,
        "expected_answer": item.expected_answer,
        "expected_chunk_ids": json.loads(item.expected_chunk_ids) if item.expected_chunk_ids else None,
        "expected_doc": item.expected_doc,
        "source": item.source,
        "created_at": item.created_at,
    }


def _run_json(run: EvalRun) -> dict:
    status = run.status
    return {
        "id": run.id,
        "set_id": run.set_id,
        "name": run.name,
        "status": status,
        "config": json.loads(run.config),
        "summary": json.loads(run.summary) if run.summary else None,
        "progress": run.progress,
        "total": run.total,
        "error": run.error,
        "created_at": run.created_at,
        "started_at": run.started_at,
        "finished_at": run.finished_at,
    }


# ==================================================
# SETS
# ==================================================

class CreateSetRequest(BaseModel):
    collection_name: str
    name: str = Field(..., min_length=1, max_length=120)
    description: str | None = Field(None, max_length=2000)


class UpdateSetRequest(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=120)
    description: str | None = Field(None, max_length=2000)


@router.get("/sets")
def list_sets(
    collection_name: str | None = Query(None),
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    q = db.query(EvalSet).filter(EvalSet.user_id == user.id)
    if collection_name:
        collection = get_collection(db, collection_name, user.id)
        if not collection:
            raise HTTPException(status_code=404, detail="Collection not found")
        q = q.filter(EvalSet.collection_id == collection.id)
    sets = q.order_by(EvalSet.created_at.desc()).all()
    counts = dict(
        db.query(EvalItem.set_id, func.count(EvalItem.id))
        .filter(EvalItem.set_id.in_([s.id for s in sets] or [0]))
        .group_by(EvalItem.set_id)
        .all()
    )
    names = {c.id: c.name for c in db.query(Collection).filter(Collection.user_id == user.id)}
    return {
        "sets": [
            {
                "id": s.id,
                "name": s.name,
                "description": s.description,
                "collection_name": names.get(s.collection_id),
                "items": counts.get(s.id, 0),
                "created_at": s.created_at,
            }
            for s in sets
        ]
    }


@router.post("/sets")
def create_set(
    request: CreateSetRequest,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    collection = get_collection(db, request.collection_name, user.id)
    if not collection:
        raise HTTPException(status_code=404, detail="Collection not found")
    eval_set = EvalSet(user_id=user.id, collection_id=collection.id, name=request.name.strip(), description=request.description)
    db.add(eval_set)
    db.commit()
    db.refresh(eval_set)
    return {"id": eval_set.id, "name": eval_set.name}


@router.get("/sets/{set_id}")
def get_set(set_id: int, db: Session = Depends(get_db), user: CurrentUser = Depends(get_current_user)):
    eval_set = _owned_set(db, set_id, user.id)
    runs = db.query(EvalRun).filter(EvalRun.set_id == set_id).order_by(EvalRun.created_at.desc()).all()
    collection = db.get(Collection, eval_set.collection_id)
    return {
        "id": eval_set.id,
        "name": eval_set.name,
        "description": eval_set.description,
        "collection_name": collection.name if collection else None,
        "items": [_item_json(i) for i in eval_set.items],
        "runs": [_run_json(r) for r in runs],
    }


@router.put("/sets/{set_id}")
def update_set(set_id: int, request: UpdateSetRequest, db: Session = Depends(get_db), user: CurrentUser = Depends(get_current_user)):
    eval_set = _owned_set(db, set_id, user.id)
    if request.name is not None:
        eval_set.name = request.name.strip()
    if request.description is not None:
        eval_set.description = request.description
    db.commit()
    return {"id": eval_set.id, "name": eval_set.name, "description": eval_set.description}


@router.delete("/sets/{set_id}")
def delete_set(set_id: int, db: Session = Depends(get_db), user: CurrentUser = Depends(get_current_user)):
    eval_set = _owned_set(db, set_id, user.id)
    run_ids = [r.id for r in eval_set.runs]
    if active_runs_for(run_ids):
        raise HTTPException(status_code=409, detail="Cancel the running evaluation before deleting this set.")
    delete_eval_set_records(db, eval_set)
    return {"success": True}


# ==================================================
# ITEMS
# ==================================================

class ItemIn(BaseModel):
    question: str = Field(..., min_length=1, max_length=2000)
    expected_answer: str | None = Field(None, max_length=4000)
    expected_doc: str | None = Field(None, max_length=300)
    expected_chunk_ids: list[str] | None = None


class AddItemsRequest(BaseModel):
    items: list[ItemIn] = Field(..., min_length=1, max_length=MAX_ITEMS_PER_SET)
    source: str = Field("manual", pattern="^(manual|import)$")


@router.post("/sets/{set_id}/items")
def add_items(set_id: int, request: AddItemsRequest, db: Session = Depends(get_db), user: CurrentUser = Depends(get_current_user)):
    _owned_set(db, set_id, user.id)
    existing = db.query(func.count(EvalItem.id)).filter(EvalItem.set_id == set_id).scalar()
    if existing + len(request.items) > MAX_ITEMS_PER_SET:
        raise HTTPException(status_code=422, detail=f"A test set can hold at most {MAX_ITEMS_PER_SET} questions.")
    added = []
    for it in request.items:
        item = EvalItem(
            set_id=set_id,
            question=it.question.strip(),
            expected_answer=(it.expected_answer or "").strip() or None,
            expected_doc=(it.expected_doc or "").strip() or None,
            expected_chunk_ids=json.dumps(it.expected_chunk_ids) if it.expected_chunk_ids else None,
            source=request.source,
        )
        db.add(item)
        added.append(item)
    db.commit()
    return {"items": [_item_json(i) for i in added]}


@router.delete("/items/{item_id}")
def delete_item(item_id: int, db: Session = Depends(get_db), user: CurrentUser = Depends(get_current_user)):
    item = (
        db.query(EvalItem)
        .join(EvalSet, EvalItem.set_id == EvalSet.id)
        .filter(EvalItem.id == item_id, EvalSet.user_id == user.id)
        .first()
    )
    if not item:
        raise HTTPException(status_code=404, detail="Question not found")
    db.query(EvalResult).filter(EvalResult.item_id == item_id).delete(synchronize_session=False)
    db.delete(item)
    db.commit()
    return {"success": True}


class GenerateRequest(BaseModel):
    n: int = Field(5, ge=1, le=MAX_SYNTH_PER_CALL)
    llm: LLMRequest | None = None


@router.post("/sets/{set_id}/generate", dependencies=[eval_limit])
def generate_items(
    set_id: int,
    request: GenerateRequest,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
    api_key: str | None = Depends(llm_api_key),
):
    """Writes N questions from random chunks; each knows its source chunk."""
    eval_set = _owned_set(db, set_id, user.id)
    cfg = resolve_request_llm(request.llm, api_key)
    collection = db.get(Collection, eval_set.collection_id)
    client = get_qdrant_client()
    if not collection or not collection.store_name or not client.collection_exists(collection.store_name):
        raise HTTPException(status_code=422, detail="Upload documents to this collection first.")

    points, _ = client.scroll(collection_name=collection.store_name, limit=2000, with_payload=True, with_vectors=False)
    chunks = sample_chunks(points, request.n)
    if not chunks:
        raise HTTPException(status_code=422, detail="No passages long enough to write questions from.")

    added, calls, errors = [], [], []
    for point in chunks:
        try:
            item, usage = synthesize_item(cfg, point)
        except LLMError as e:
            errors.append(e.message)
            if e.status in (401, 402, 403, 404):
                break
            continue
        calls.append({"kind": "synth", "provider": cfg.provider, "model": cfg.model, "usage": usage, "cost": (usage or {}).get("cost")})
        if item:
            row = EvalItem(
                set_id=set_id,
                question=item["question"],
                expected_answer=item["expected_answer"],
                expected_doc=item["expected_doc"],
                expected_chunk_ids=json.dumps(item["expected_chunk_ids"]) if item["expected_chunk_ids"] else None,
                source="synthetic",
            )
            db.add(row)
            added.append(row)
    db.commit()
    record_usage(db, user.id, "synth", calls)

    if not added and errors:
        raise HTTPException(status_code=502, detail=errors[0])
    cost = sum(c["cost"] for c in calls if c["cost"] is not None) if calls else None
    return {"items": [_item_json(i) for i in added], "requested": request.n, "errors": errors[:3], "cost": cost}


# ==================================================
# RUNS
# ==================================================

class CreateRunRequest(BaseModel):
    set_id: int
    name: str | None = Field(None, max_length=120)
    llm: LLMRequest | None = None
    pipeline: PipelineConfig = Field(default_factory=PipelineConfig)
    judge: LLMRequest | None = None
    use_judge: bool = True


@router.post("/runs", dependencies=[eval_limit])
def create_run(
    request: CreateRunRequest,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
    api_key: str | None = Depends(llm_api_key),
    judge_api_key: str | None = Header(None, alias="X-Judge-Api-Key"),
):
    eval_set = _owned_set(db, request.set_id, user.id)
    if not eval_set.items:
        raise HTTPException(status_code=422, detail="Add some questions to this test set first.")

    mine = [r.id for r in db.query(EvalRun.id).filter(EvalRun.user_id == user.id, EvalRun.status.in_(["queued", "running"]))]
    if active_runs_for(mine):
        raise HTTPException(status_code=409, detail="You already have an evaluation running. Wait for it or cancel it.")

    llm = resolve_request_llm(request.llm, api_key)
    judge = None
    if request.use_judge:
        judge_spec = request.judge or request.llm
        same_provider = (judge_spec.provider if judge_spec else None) == (request.llm.provider if request.llm else None)
        judge = resolve_request_llm(judge_spec, judge_api_key or (api_key if same_provider else None))

    collection = db.get(Collection, eval_set.collection_id)
    if not collection or not collection.store_name:
        raise HTTPException(status_code=422, detail="This test set's collection no longer exists.")

    config = {
        "pipeline": request.pipeline.model_dump(),
        "pipeline_label": request.pipeline.describe(),
        "llm": llm.public(),
        "judge": judge.public() if judge else None,
    }
    run = EvalRun(
        set_id=eval_set.id,
        user_id=user.id,
        name=(request.name or "").strip() or f"{llm.model} · {request.pipeline.describe()}",
        status="queued",
        config=json.dumps(config),
        total=len(eval_set.items),
        created_at=datetime.utcnow(),
    )
    db.add(run)
    db.commit()
    db.refresh(run)

    start_run(run.id, user.id, collection.store_name, llm, judge, request.pipeline)
    return _run_json(run)


@router.get("/runs/{run_id}")
def get_run(run_id: int, db: Session = Depends(get_db), user: CurrentUser = Depends(get_current_user)):
    return _run_json(_owned_run(db, run_id, user.id))


@router.get("/runs/{run_id}/results")
def run_results(
    run_id: int,
    include_trace: bool = Query(False),
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    _owned_run(db, run_id, user.id)
    rows = (
        db.query(EvalResult, EvalItem)
        .join(EvalItem, EvalResult.item_id == EvalItem.id)
        .filter(EvalResult.run_id == run_id)
        .order_by(EvalResult.id)
        .all()
    )
    results = []
    for result, item in rows:
        data = json.loads(result.data)
        if not include_trace:
            data.pop("trace", None)
        results.append({
            "id": result.id,
            "item_id": item.id,
            "question": item.question,
            "expected_answer": item.expected_answer,
            "expected_doc": item.expected_doc,
            "answer": result.answer,
            **data,
        })
    return {"results": results}


@router.get("/results/{result_id}/trace")
def result_trace(result_id: int, db: Session = Depends(get_db), user: CurrentUser = Depends(get_current_user)):
    row = (
        db.query(EvalResult)
        .join(EvalRun, EvalResult.run_id == EvalRun.id)
        .filter(EvalResult.id == result_id, EvalRun.user_id == user.id)
        .first()
    )
    if not row:
        raise HTTPException(status_code=404, detail="Result not found")
    trace = json.loads(row.data).get("trace")
    if not trace:
        raise HTTPException(status_code=404, detail="No trace for this result")
    return trace


@router.post("/runs/{run_id}/cancel")
def cancel(run_id: int, db: Session = Depends(get_db), user: CurrentUser = Depends(get_current_user)):
    run = _owned_run(db, run_id, user.id)
    if not cancel_run(run.id):
        if run.status in ("queued", "running"):
            run.status = "interrupted"
            run.finished_at = datetime.utcnow()
            db.commit()
    return {"id": run.id, "cancelling": True}


@router.delete("/runs/{run_id}")
def delete_run(run_id: int, db: Session = Depends(get_db), user: CurrentUser = Depends(get_current_user)):
    run = _owned_run(db, run_id, user.id)
    if active_runs_for([run.id]):
        raise HTTPException(status_code=409, detail="Cancel this run before deleting it.")
    db.delete(run)
    db.commit()
    return {"success": True}


@router.get("/compare")
def compare(
    runs: str = Query(..., description="Comma-separated run ids (2)"),
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    try:
        ids = [int(x) for x in runs.split(",") if x.strip()]
    except ValueError:
        raise HTTPException(status_code=422, detail="runs must be comma-separated ids") from None
    if len(ids) != 2:
        raise HTTPException(status_code=422, detail="Choose exactly two runs to compare.")
    run_a, run_b = (_owned_run(db, i, user.id) for i in ids)
    if run_a.set_id != run_b.set_id:
        raise HTTPException(status_code=422, detail="Both runs must use the same test set.")

    def by_item(run_id):
        out = {}
        for r in db.query(EvalResult).filter(EvalResult.run_id == run_id):
            data = json.loads(r.data)
            out[r.item_id] = {"answer": r.answer, "metrics": data.get("metrics", {}), "error": data.get("error"), "latency_ms": data.get("latency_ms")}
        return out

    a, b = by_item(run_a.id), by_item(run_b.id)
    items = {i.id: i.question for i in db.query(EvalItem).filter(EvalItem.set_id == run_a.set_id)}
    rows = [
        {"item_id": iid, "question": items.get(iid), "a": a.get(iid), "b": b.get(iid)}
        for iid in sorted(set(a) | set(b))
    ]
    return {"a": _run_json(run_a), "b": _run_json(run_b), "items": rows}
