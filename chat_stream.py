"""
chat_stream.py

POST /chat/stream: the same as POST /chat, but the answer is sent piece by
piece while the model writes it.

The response is newline-delimited JSON (one event per line):

    {"type": "start", "session_title": "..."}
    {"type": "stage", "stage": "routing" | "retrieving" | "generating"}
    {"type": "meta", "route", "sources", "retrieval_metrics", "routing_metrics", "llm", "pipeline"}
    {"type": "delta", "text": "..."}          (many)
    {"type": "done", "message_id", "retrieval_metrics", "usage", "cost", "trace"}
    {"type": "error", "message": "..."}       (instead of "done" on failure)

The full answer is saved to the chat history when generation finishes, with
its pipeline trace and token usage. If the browser disconnects early, whatever
was written so far is saved instead.

The model is chosen per request (`llm` in the body) and the user's own
provider key travels in the X-LLM-Api-Key header; it is never stored.
"""

import asyncio
import json
import threading
import traceback

import httpx
import httpcore
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from qdrant_client.http.exceptions import UnexpectedResponse
from sqlalchemy.orm import Session

from auth import CurrentUser, get_current_user
from database import (
    SessionLocal,
    add_message,
    build_chat_history,
    get_chat_session,
    get_db,
    record_usage,
    save_trace,
    update_session_title,
)
from generate import generate_answer_stream
from llm import LLMError
from schemas import ChatRequest, llm_api_key, resolve_request_llm
from tracing import Trace

router = APIRouter()


StreamChatRequest = ChatRequest


def _line(event: dict) -> str:
    return json.dumps(event, default=str) + "\n"


def _friendly_error(exc: Exception) -> str:
    if isinstance(exc, LLMError):
        return exc.message
    if isinstance(exc, (UnexpectedResponse, httpx.ConnectError, httpcore.ConnectError)):
        return "The vector database is currently overloaded or unreachable. Please try again."
    return f"An error occurred during generation: {exc}"


def _save_answer(session_id: int, answer: str, sources: list, user_id: str, trace: Trace | None = None):
    """Saves the answer (+ trace and usage). Returns the new message id."""
    # A fresh DB session: the request's session may already be closed while
    # the response is still streaming.
    db = SessionLocal()
    try:
        message = add_message(
            db=db,
            session_id=session_id,
            role="assistant",
            content=answer,
            sources=json.dumps(sources),
        )
        if trace is not None:
            try:
                save_trace(db, message.id, user_id, trace.to_json())
                record_usage(db, user_id, "chat", trace.data.get("llm_calls"))
            except Exception:  # noqa: BLE001 - never lose the answer over a trace
                db.rollback()
                traceback.print_exc()
        return message.id
    finally:
        db.close()


@router.post("/chat/stream")
def chat_stream(
    request: StreamChatRequest,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
    api_key: str | None = Depends(llm_api_key),
):
    # Validate the model choice up front so a bad key/model is a clean HTTP error.
    llm = resolve_request_llm(request.llm, api_key)
    pipeline = request.pipeline_config()

    session = get_chat_session(db, request.session_id, user.id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    if session.title and session.title.strip().lower() == "new chat":
        update_session_title(db=db, session_id=request.session_id, title=request.query[:60])
        session = get_chat_session(db, request.session_id, user.id)

    session_id = request.session_id
    session_title = session.title
    store_name = session.collection.store_name
    chat_history = build_chat_history(db, session_id)
    user_id = user.id

    add_message(db=db, session_id=session_id, role="user", content=request.query)

    # Generation runs in a worker thread that feeds a queue. The response
    # reads from the queue; if the browser goes away, the response is
    # cancelled, the worker notices, stops calling the model and saves what
    # was written so far.
    cancelled = threading.Event()
    DONE = object()

    trace = Trace(request.query, pipeline.model_dump(), llm.public())

    def worker(emit):
        parts = []
        sources = []
        saved = False
        try:
            for event in generate_answer_stream(
                query=request.query,
                collection_name=store_name,
                chat_history=chat_history,
                llm=llm,
                pipeline=pipeline,
                trace=trace,
            ):
                if cancelled.is_set():
                    break
                kind = event["type"]
                if kind == "meta":
                    sources = event.get("sources") or []
                elif kind == "delta":
                    parts.append(event["text"])
                elif kind == "done":
                    message_id = _save_answer(session_id, event["answer"], sources, user_id, trace)
                    saved = True
                    event = {
                        "type": "done",
                        "message_id": message_id,
                        "retrieval_metrics": event.get("retrieval_metrics", {}),
                        "usage": event.get("usage"),
                        "cost": event.get("cost"),
                        "trace": trace.data,
                    }
                emit(event)
        except Exception as exc:
            print("\n" + "=" * 80 + "\nCHAT STREAM ERROR\n" + "=" * 80)
            traceback.print_exc()
            print("=" * 80 + "\n")
            trace.set_error(_friendly_error(exc))
            emit({"type": "error", "message": _friendly_error(exc)})
        finally:
            # Stopped or failed after some text was written: keep what the
            # user already saw in the history (with the partial trace).
            if not saved and parts:
                try:
                    _save_answer(session_id, "".join(parts), sources, user_id, trace)
                except Exception:
                    traceback.print_exc()
            emit(DONE)

    async def events():
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue = asyncio.Queue()

        def emit(item):
            loop.call_soon_threadsafe(queue.put_nowait, item)

        yield _line({"type": "start", "session_title": session_title})
        threading.Thread(target=worker, args=(emit,), daemon=True).start()
        try:
            while True:
                item = await queue.get()
                if item is DONE:
                    break
                yield _line(item)
        finally:
            cancelled.set()

    return StreamingResponse(
        events(),
        media_type="application/x-ndjson",
        headers={
            # Ask proxies not to buffer or compress, so each line arrives at once.
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
        },
    )
