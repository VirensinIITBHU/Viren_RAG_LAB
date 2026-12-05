"""
chat_stream.py

POST /chat/stream: the same as POST /chat, but the answer is sent piece by
piece while the model writes it.

The response is newline-delimited JSON (one event per line):

    {"type": "start", "session_title": "..."}
    {"type": "stage", "stage": "routing" | "retrieving" | "generating"}
    {"type": "meta", "route", "sources", "retrieval_metrics", "routing_metrics"}
    {"type": "delta", "text": "..."}          (many)
    {"type": "done", "retrieval_metrics": {...}}
    {"type": "error", "message": "..."}       (instead of "done" on failure)

The full answer is saved to the chat history when generation finishes. If the
browser disconnects early, whatever was written so far is saved instead.
"""

import asyncio
import json
import threading
import traceback

import httpx
import httpcore
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from qdrant_client.http.exceptions import UnexpectedResponse
from sqlalchemy.orm import Session

from auth import CurrentUser, get_current_user
from database import (
    SessionLocal,
    add_message,
    build_chat_history,
    get_chat_session,
    get_db,
    update_session_title,
)
from generate import generate_answer_stream

router = APIRouter()


class StreamChatRequest(BaseModel):
    session_id: int
    query: str
    dense_k: int = 20
    bm25_k: int = 20
    rerank_candidates: int = 20
    final_k: int = 5


def _line(event: dict) -> str:
    return json.dumps(event, default=str) + "\n"


def _friendly_error(exc: Exception) -> str:
    if isinstance(exc, (UnexpectedResponse, httpx.ConnectError, httpcore.ConnectError)):
        return "The vector database is currently overloaded or unreachable. Please try again."
    return f"An error occurred during generation: {exc}"


def _save_answer(session_id: int, answer: str, sources: list):
    # A fresh DB session: the request's session may already be closed while
    # the response is still streaming.
    db = SessionLocal()
    try:
        add_message(
            db=db,
            session_id=session_id,
            role="assistant",
            content=answer,
            sources=json.dumps(sources),
        )
    finally:
        db.close()


@router.post("/chat/stream")
def chat_stream(
    request: StreamChatRequest,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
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

    add_message(db=db, session_id=session_id, role="user", content=request.query)

    # Generation runs in a worker thread that feeds a queue. The response
    # reads from the queue; if the browser goes away, the response is
    # cancelled, the worker notices, stops calling the model and saves what
    # was written so far.
    cancelled = threading.Event()
    DONE = object()

    def worker(emit):
        parts = []
        sources = []
        saved = False
        try:
            for event in generate_answer_stream(
                query=request.query,
                collection_name=store_name,
                chat_history=chat_history,
                dense_k=request.dense_k,
                bm25_k=request.bm25_k,
                rerank_candidates=request.rerank_candidates,
                final_k=request.final_k,
            ):
                if cancelled.is_set():
                    break
                kind = event["type"]
                if kind == "meta":
                    sources = event.get("sources") or []
                elif kind == "delta":
                    parts.append(event["text"])
                elif kind == "done":
                    _save_answer(session_id, event["answer"], sources)
                    saved = True
                    event = {"type": "done", "retrieval_metrics": event.get("retrieval_metrics", {})}
                emit(event)
        except Exception as exc:
            print("\n" + "=" * 80 + "\nCHAT STREAM ERROR\n" + "=" * 80)
            traceback.print_exc()
            print("=" * 80 + "\n")
            emit({"type": "error", "message": _friendly_error(exc)})
        finally:
            # Stopped or failed after some text was written: keep what the
            # user already saw in the history.
            if not saved and parts:
                try:
                    _save_answer(session_id, "".join(parts), sources)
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
