"""
eval_runner.py

Runs evaluation sets in a background thread.

* Items run sequentially (free-tier providers rate-limit), with backoff on 429.
* Progress and each result are saved as they complete, so the UI can poll.
* API keys live only in this process's memory for the run's duration. After a
  restart, unfinished runs can't resume (the key is gone) and are marked
  "interrupted"; the user simply re-runs them.
"""

import json
import logging
import threading
import time
from datetime import datetime

from database import EvalItem, EvalResult, EvalRun, SessionLocal, record_usage
from evals import aggregate, citation_metrics, judge_answer, retrieval_metrics
from generate import build_context, generate_answer
from llm import LLMConfig, LLMError
from pipeline import PipelineConfig

log = logging.getLogger("eval")

_active: dict[int, threading.Event] = {}
_lock = threading.Lock()

MAX_ITEM_RETRIES = 4


def is_running(run_id: int) -> bool:
    with _lock:
        return run_id in _active


def active_runs_for(run_ids) -> set:
    with _lock:
        return {r for r in run_ids if r in _active}


def cancel_run(run_id: int) -> bool:
    with _lock:
        event = _active.get(run_id)
    if event:
        event.set()
        return True
    return False


def mark_interrupted_runs():
    """Called at startup: no run can still be executing in a fresh process."""
    db = SessionLocal()
    try:
        stale = db.query(EvalRun).filter(EvalRun.status.in_(["queued", "running"])).all()
        for run in stale:
            run.status = "interrupted"
            run.error = "The server restarted while this run was in progress. Run it again."
            run.finished_at = datetime.utcnow()
        if stale:
            db.commit()
    except Exception:  # noqa: BLE001 - tables may not exist yet on first boot
        db.rollback()
    finally:
        db.close()


def start_run(run_id: int, user_id: str, store_name: str, llm: LLMConfig, judge: LLMConfig | None, pipeline: PipelineConfig):
    cancel = threading.Event()
    with _lock:
        _active[run_id] = cancel
    thread = threading.Thread(
        target=_run,
        args=(run_id, user_id, store_name, llm, judge, pipeline, cancel),
        name=f"eval-run-{run_id}",
        daemon=True,
    )
    thread.start()
    return thread


def _answer_with_retry(question: str, store_name: str, llm: LLMConfig, pipeline: PipelineConfig, cancel: threading.Event):
    attempt = 0
    while True:
        try:
            return generate_answer(query=question, collection_name=store_name, chat_history=[], llm=llm, pipeline=pipeline)
        except LLMError as e:
            if e.retryable and attempt < MAX_ITEM_RETRIES and not cancel.is_set():
                attempt += 1
                time.sleep(min(30, 2 ** attempt))
                continue
            raise


def _evaluate_item(item: EvalItem, store_name, llm, judge, pipeline, cancel) -> tuple[str | None, dict]:
    start = time.perf_counter()
    response = _answer_with_retry(item.question, store_name, llm, pipeline, cancel)
    latency_ms = round((time.perf_counter() - start) * 1000, 2)

    trace = response["trace"]
    trace_data = trace.finish()
    answer = response.get("answer") or ""
    sources = response.get("sources") or []

    retrieved = [{"chunk_id": f.get("chunk_id"), "paper": f.get("paper")} for f in trace_data.get("final", [])]
    expected_ids = json.loads(item.expected_chunk_ids) if item.expected_chunk_ids else None
    metrics = retrieval_metrics(retrieved, expected_ids, item.expected_doc, k=pipeline.final_k)
    metrics.update(citation_metrics(answer, len(sources)))

    judge_result = None
    if judge is not None and not cancel.is_set():
        context = build_context([(s["chunk_id"], {"paper_name": s["paper_name"], "page": s["page"], "text": s.get("content", "")}, s["score"]) for s in sources])[0]
        try:
            judge_result = judge_answer(judge, item.question, context, answer, item.expected_answer)
            metrics.update(
                faithfulness=judge_result["faithfulness"],
                relevance=judge_result["relevance"],
                correctness=judge_result["correctness"],
            )
        except LLMError as e:
            judge_result = {"error": e.message}

    data = {
        "metrics": metrics,
        "route": response.get("route"),
        "retrieved": retrieved,
        "latency_ms": latency_ms,
        "usage": trace_data.get("usage"),
        "cost": trace_data.get("cost"),
        "judge": {k: v for k, v in (judge_result or {}).items() if k != "usage"} or None,
        "judge_cost": ((judge_result or {}).get("usage") or {}).get("cost"),
        "judge_usage": (judge_result or {}).get("usage"),
        "trace": trace_data,
    }
    return answer, data


def _run(run_id, user_id, store_name, llm, judge, pipeline, cancel):
    db = SessionLocal()
    try:
        run = db.get(EvalRun, run_id)
        items = db.query(EvalItem).filter(EvalItem.set_id == run.set_id).order_by(EvalItem.id).all()
        run.status = "running"
        run.started_at = datetime.utcnow()
        run.total = len(items)
        run.progress = 0
        db.commit()

        rows = []
        for item in items:
            if cancel.is_set():
                break
            try:
                answer, data = _evaluate_item(item, store_name, llm, judge, pipeline, cancel)
            except LLMError as e:
                answer, data = None, {"error": e.message, "metrics": {}}
            except Exception as e:  # noqa: BLE001 - one bad item shouldn't kill the run
                log.exception("Evaluation item %s failed", item.id)
                answer, data = None, {"error": f"{type(e).__name__}: {e}"[:500], "metrics": {}}

            db.add(EvalResult(run_id=run_id, item_id=item.id, answer=answer, data=json.dumps(data, default=str)))
            # Usage for observability (generation calls + judge).
            trace = data.get("trace") or {}
            record_usage(db, user_id, "eval", trace.get("llm_calls"))
            if data.get("judge_usage") and judge is not None:
                record_usage(db, user_id, "judge", [{
                    "kind": "judge", "provider": judge.provider, "model": judge.model,
                    "usage": data["judge_usage"], "cost": data.get("judge_cost"),
                }])
            rows.append(data)

            run = db.get(EvalRun, run_id)
            run.progress = len(rows)
            run.summary = json.dumps(aggregate(rows))
            db.commit()

        run = db.get(EvalRun, run_id)
        run.summary = json.dumps(aggregate(rows))
        run.status = "cancelled" if cancel.is_set() else "done"
        if rows and all(r.get("error") for r in rows):
            run.status = "failed"
            run.error = rows[0]["error"]
        run.finished_at = datetime.utcnow()
        db.commit()
    except Exception as e:  # noqa: BLE001
        log.exception("Evaluation run %s failed", run_id)
        db.rollback()
        run = db.get(EvalRun, run_id)
        if run:
            run.status = "failed"
            run.error = f"{type(e).__name__}: {e}"[:500]
            run.finished_at = datetime.utcnow()
            db.commit()
    finally:
        db.close()
        with _lock:
            _active.pop(run_id, None)
