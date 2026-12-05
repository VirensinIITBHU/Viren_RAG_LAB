"""
app.py

FirstRAG API Server

Run:
python -m uvicorn app:app --reload

Docs:
http://localhost:8000/docs
"""

import json
import os
import re
import threading

import httpx
import httpcore
from qdrant_client.http.exceptions import UnexpectedResponse
from fastapi import FastAPI, HTTPException, Depends
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from sqlalchemy.orm import joinedload, Session

from auth import CurrentUser, get_current_user
from upload import router as upload_router
from chat_stream import router as chat_stream_router
from observability import router as observability_router
from eval_api import router as eval_router
from eval_runner import mark_interrupted_runs
from llm import LLMError
from schemas import ChatRequest, llm_api_key, resolve_request_llm
from generate import generate_answer
from retrieve import get_qdrant_client
from retrieve_bm25 import invalidate_collection_cache
from database import (
    init_db,
    get_db,
    Collection,
    ChatSession,
    Message,
    get_collection,
    create_chat_session,
    add_message,
    build_chat_history,
    get_chat_session,
    update_session_title,
    delete_collection_records,
    list_document_names,
    list_chat_sessions,
    make_store_name,
    record_usage,
    save_trace,
)

# ==================================================
# APP & CORS
# ==================================================

app = FastAPI(title="FirstRAG", version="1.0.0")

# Allowed browser origins. Override with the ALLOWED_ORIGINS env variable
# (comma-separated) and ALLOWED_ORIGIN_REGEX, without touching code.
DEFAULT_ALLOWED_ORIGINS = [
    "https://virenraglab-frontend.vercel.app",
    "http://127.0.0.1:5500",
    "http://localhost:5500",
]
ALLOWED_ORIGINS = [
    o.strip()
    for o in os.getenv("ALLOWED_ORIGINS", ",".join(DEFAULT_ALLOWED_ORIGINS)).split(",")
    if o.strip()
]
# Vercel preview deployments of the frontend project.
ALLOWED_ORIGIN_REGEX = os.getenv(
    "ALLOWED_ORIGIN_REGEX",
    r"^https://virenraglab-f[a-z0-9-]*\.vercel\.app$",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_origin_regex=ALLOWED_ORIGIN_REGEX or None,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allow_headers=["*"],
    max_age=600,
)

# ==================================================
# STARTUP & ROUTERS
# ==================================================

def _warmup_models():
    """Load models in the background so the first question isn't slow."""
    try:
        from retrieve import get_embedding_model
        from reranker import get_reranker
        get_embedding_model()
        get_reranker()
        print("Models warmed up.")
    except Exception as e:
        print(f"Model warmup skipped: {e}")


@app.on_event("startup")
def startup():
    init_db()
    mark_interrupted_runs()
    threading.Thread(target=_warmup_models, daemon=True).start()
    print("FirstRAG API Started")

app.include_router(upload_router, tags=["Upload"])
app.include_router(chat_stream_router, tags=["Chat"])
app.include_router(observability_router, tags=["Observability"])
app.include_router(eval_router, tags=["Evaluation"])

# ==================================================
# REQUEST MODELS
# ==================================================

class CreateSessionRequest(BaseModel):
    collection_name: str
    title: str = "New Chat"

class CreateCollectionRequest(BaseModel):
    name: str
    description: str = ""

# ==================================================
# UTILS & ROOT
# ==================================================

def sanitize_collection_name(name: str) -> str:
    name = name.strip().lower()
    name = re.sub(r"[^a-zA-Z0-9_-]", "_", name)
    return re.sub(r"_+", "_", name)

@app.get("/")
def root():
    return {"name": "FirstRAG", "status": "running"}

@app.get("/health")
def health():
    return {"status": "healthy"}

@app.get("/me")
def me(user: CurrentUser = Depends(get_current_user)):
    """The logged-in user. Useful for checking a token works."""
    return {"id": user.id, "email": user.email}

# ==================================================
# COLLECTIONS
# ==================================================

@app.post("/collections")
def create_collection(
    request: CreateCollectionRequest,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    collection_name = sanitize_collection_name(request.name)

    if not collection_name.strip("_-"):
        raise HTTPException(status_code=422, detail="Collection name must contain letters or numbers")

    if get_collection(db, collection_name, user.id):
        raise HTTPException(status_code=409, detail="Collection already exists")

    collection = Collection(
        user_id=user.id,
        name=collection_name,
        store_name=make_store_name(user.id, collection_name),
        description=request.description,
        chunk_dir="",
    )

    db.add(collection)
    db.commit()
    db.refresh(collection)

    return {
        "success": True,
        "id": collection.id,
        "name": collection.name,
        "description": collection.description,
    }

@app.get("/collections")
def collections(db: Session = Depends(get_db), user: CurrentUser = Depends(get_current_user)):
    rows = (
        db.query(Collection)
        .filter(Collection.user_id == user.id)
        .order_by(Collection.created_at.desc())
        .all()
    )
    return {
        "count": len(rows),
        "collections": [
            {
                "id": row.id,
                "name": row.name,
                "description": row.description,
                "chunk_dir": row.chunk_dir,
                "created_at": row.created_at,
            }
            for row in rows
        ]
    }

@app.get("/collections/{collection_name}")
def collection_details(
    collection_name: str,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    collection = get_collection(db, collection_name, user.id)
    if not collection:
        raise HTTPException(status_code=404, detail="Collection not found")

    return {
        "id": collection.id,
        "name": collection.name,
        "description": collection.description,
        "chunk_dir": collection.chunk_dir,
        "created_at": collection.created_at,
    }

@app.get("/collections/{collection_name}/stats")
def collection_stats(
    collection_name: str,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    collection = get_collection(db, collection_name, user.id)
    if not collection:
        raise HTTPException(status_code=404, detail="Collection not found")

    session_count = db.query(ChatSession).filter(ChatSession.collection_id == collection.id).count()
    message_count = (
        db.query(Message)
        .join(ChatSession, Message.session_id == ChatSession.id)
        .filter(ChatSession.collection_id == collection.id)
        .count()
    )

    # Documents are tracked in the database (the host disk is ephemeral).
    document_list = list_document_names(db, collection.id)

    return {
        "collection": collection.name,
        "description": collection.description,
        "created_at": collection.created_at,
        "sessions": session_count,
        "messages": message_count,
        "documents": len(document_list),
        "document_list": document_list,
    }

@app.delete("/collections/{collection_name}")
def delete_collection(
    collection_name: str,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    collection = get_collection(db, collection_name, user.id)
    if not collection:
        raise HTTPException(status_code=404, detail="Collection not found")

    try:
        client = get_qdrant_client()
        if collection.store_name and client.collection_exists(collection.store_name):
            client.delete_collection(collection.store_name)
    except Exception as e:
        print(f"Qdrant delete warning: {e}")

    if collection.store_name:
        invalidate_collection_cache(collection.store_name)
    delete_collection_records(db, collection)

    return {
        "success": True,
        "collection": collection_name,
        "message": "Collection and all associated data deleted successfully",
    }

# ==================================================
# SESSIONS
# ==================================================

@app.post("/sessions")
def create_session(
    request: CreateSessionRequest,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    collection = get_collection(db, request.collection_name, user.id)
    if not collection:
        raise HTTPException(status_code=404, detail="Collection not found")

    session = create_chat_session(
        db=db,
        collection_id=collection.id,
        title=request.title,
    )

    return {
        "session_id": session.id,
        "collection": collection.name,
    }

@app.get("/sessions")
def list_sessions(db: Session = Depends(get_db), user: CurrentUser = Depends(get_current_user)):
    sessions = list_chat_sessions(db, user.id)

    return {
        "count": len(sessions),
        "sessions": [
            {
                "id": s.id,
                "title": s.title,
                "collection_id": s.collection_id,
                "collection_name": s.collection.name if s.collection else None,
                "updated_at": s.updated_at,
                "created_at": s.created_at,
            }
            for s in sessions
        ]
    }

# ==================================================
# HISTORY
# ==================================================

@app.get("/history/{session_id}")
def history(
    session_id: int,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    if not get_chat_session(db, session_id, user.id):
        raise HTTPException(status_code=404, detail="Session not found")
    history_data = build_chat_history(db, session_id, user.id)
    return {
        "session_id": session_id,
        "messages": history_data,
    }

# ==================================================
# CHAT
# ==================================================

@app.post("/chat")
def chat(
    request: ChatRequest,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
    api_key: str | None = Depends(llm_api_key),
):
    llm = resolve_request_llm(request.llm, api_key)

    session = get_chat_session(db, request.session_id, user.id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    if session.title and session.title.strip().lower() == "new chat":
        update_session_title(
            db=db,
            session_id=request.session_id,
            title=request.query[:60]
        )
        session = get_chat_session(db, request.session_id, user.id)

    collection = session.collection
    chat_history = build_chat_history(db, request.session_id)

    add_message(
        db=db,
        session_id=request.session_id,
        role="user",
        content=request.query,
    )

    try:
        response = generate_answer(
            query=request.query,
            collection_name=collection.store_name,
            chat_history=chat_history,
            llm=llm,
            pipeline=request.pipeline_config(),
        )
    except LLMError as e:
        raise HTTPException(status_code=e.status, detail=e.message) from None
    except (UnexpectedResponse, httpx.ConnectError, httpcore.ConnectError):
        import traceback
        traceback.print_exc()
        raise HTTPException(
            status_code=503,
            detail="The vector database is currently overloaded or unreachable. Please try again."
        ) from None
    except Exception as e:
        import traceback
        traceback.print_exc()
        raise HTTPException(
            status_code=500,
            detail=f"An error occurred during generation: {str(e)}"
        ) from None

    answer = response["answer"]
    sources_data = response.get("sources", [])

    message = add_message(
        db=db,
        session_id=request.session_id,
        role="assistant",
        content=answer,
        sources=json.dumps(sources_data)
    )

    trace = response.get("trace")
    if trace is not None:
        try:
            save_trace(db, message.id, user.id, trace.to_json())
            record_usage(db, user.id, "chat", trace.data.get("llm_calls"))
        except Exception:  # noqa: BLE001 - never lose the answer over a trace
            db.rollback()

    return {
        "message_id": message.id,
        "answer": answer,
        "route": response.get("route"),
        "sources": sources_data,
        "retrieval_metrics": response.get("retrieval_metrics", {}),
        "routing_metrics": response.get("routing_metrics", {}),
        "usage": response.get("usage"),
        "cost": response.get("cost"),
        "llm": response.get("llm"),
        "trace": trace.data if trace is not None else None,
        "session_title": session.title,
    }

# ==================================================
# SESSION ACTIONS (Add this to app.py)
# ==================================================

class RenameSessionRequest(BaseModel):
    title: str

@app.put("/sessions/{session_id}")
def rename_session(
    session_id: int,
    request: RenameSessionRequest,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    session = get_chat_session(db, session_id, user.id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")
    
    update_session_title(db, session_id, title=request.title)
    return {"success": True, "new_title": request.title}

@app.delete("/sessions/{session_id}")
def delete_session(
    session_id: int,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    session = get_chat_session(db, session_id, user.id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")
    
    db.delete(session) # SQLAlchemy automatically deletes associated messages!
    db.commit()
    
    return {"success": True, "message": "Session deleted"}