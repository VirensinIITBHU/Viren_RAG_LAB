"""
database.py

Persistence Layer

Production: set DATABASE_URL to a Postgres connection string (e.g. Neon,
Supabase). The Hugging Face Space disk is wiped on every restart, so all
application state (collections, documents, chats) must live in Postgres.

Local development: without DATABASE_URL, a SQLite file is used.
"""

import json
import logging
import os
import re
from datetime import datetime

from dotenv import load_dotenv
from sqlalchemy import (
    Column,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
    create_engine,
    inspect,
    text,
)
from sqlalchemy.orm import (
    Session,
    declarative_base,
    joinedload,
    relationship,
    sessionmaker,
)

load_dotenv()

log = logging.getLogger("database")

# --------------------------------------------------
# CONFIG
# --------------------------------------------------


def _normalize_database_url(url: str) -> str:
    """Use the psycopg (v3) driver for Postgres URLs from any provider."""
    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://"):]
    if url.startswith("postgresql://"):
        url = "postgresql+psycopg://" + url[len("postgresql://"):]
    return url


DATABASE_URL = _normalize_database_url(
    os.getenv("DATABASE_URL", "sqlite:///firstrag.db").strip()
)
IS_SQLITE = DATABASE_URL.startswith("sqlite")

if IS_SQLITE:
    engine = create_engine(
        DATABASE_URL,
        echo=False,
        connect_args={"check_same_thread": False},
    )
    log.warning("Using a local SQLite file. Set DATABASE_URL to use Postgres.")
else:
    engine = create_engine(
        DATABASE_URL,
        echo=False,
        # Serverless Postgres (Neon) closes idle connections; check before use.
        pool_pre_ping=True,
        pool_recycle=300,
        pool_size=5,
        max_overflow=5,
    )
    log.info("Using Postgres")

SessionLocal = sessionmaker(
    bind=engine,
    autoflush=False,
    autocommit=False,
)

Base = declarative_base()

# --------------------------------------------------
# DEPENDENCY INJECTION
# --------------------------------------------------

def get_db():
    """Yields a single database session per web request."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()

# --------------------------------------------------
# COLLECTIONS
# --------------------------------------------------

def make_store_name(user_id: str, name: str) -> str:
    """Qdrant collection name for a user's collection."""
    owner = re.sub(r"[^a-zA-Z0-9]", "", user_id)[:32] or "anon"
    return f"u_{owner}__{name}"


class Collection(Base):
    __tablename__ = "collections"
    __table_args__ = (
        UniqueConstraint("user_id", "name", name="uq_collection_user_name"),
    )

    id = Column(Integer, primary_key=True, index=True)
    # Supabase user id (the JWT "sub") of the owner.
    user_id = Column(String, nullable=True, index=True)
    # Name shown to the user. Unique per user, not across the app.
    name = Column(String, nullable=False, index=True)
    # Name of the Qdrant collection holding the vectors. Includes the owner
    # so two users can both have a collection called "notes".
    store_name = Column(String, nullable=True, unique=True)
    description = Column(Text, nullable=True)
    # Legacy column (was a local PDF folder). Kept for schema compatibility.
    chunk_dir = Column(String, nullable=False, default="")
    created_at = Column(DateTime, default=datetime.utcnow)
    sessions = relationship(
        "ChatSession",
        back_populates="collection",
        cascade="all, delete-orphan",
    )
    documents = relationship(
        "Document",
        back_populates="collection",
        cascade="all, delete-orphan",
        order_by="Document.filename",
    )

# --------------------------------------------------
# DOCUMENTS
# --------------------------------------------------

class Document(Base):
    """A PDF indexed into a collection. Its chunks live in Qdrant."""

    __tablename__ = "documents"
    __table_args__ = (
        UniqueConstraint("collection_id", "filename", name="uq_document_collection_filename"),
    )

    id = Column(Integer, primary_key=True, index=True)
    collection_id = Column(Integer, ForeignKey("collections.id"), nullable=False, index=True)
    filename = Column(String, nullable=False)
    chunk_count = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime, default=datetime.utcnow)

    collection = relationship("Collection", back_populates="documents")
    chunking = relationship("DocumentChunking", uselist=False, cascade="all, delete-orphan", back_populates="document")


class DocumentChunking(Base):
    """How a document was chunked (strategy + parameters) and its chunk metrics."""

    __tablename__ = "document_chunking"

    id = Column(Integer, primary_key=True, index=True)
    document_id = Column(Integer, ForeignKey("documents.id", ondelete="CASCADE"), nullable=False, unique=True, index=True)
    config = Column(Text, nullable=False)   # JSON ChunkingConfig
    metrics = Column(Text, nullable=True)   # JSON summary (see chunking.summarize_for_storage)
    created_at = Column(DateTime, default=datetime.utcnow)

    document = relationship("Document", back_populates="chunking")

# --------------------------------------------------
# CHAT SESSIONS
# --------------------------------------------------

class ChatSession(Base):
    __tablename__ = "chat_sessions"

    id = Column(Integer, primary_key=True, index=True)
    title = Column(String, default="New Chat", nullable=False)
    collection_id = Column(Integer, ForeignKey("collections.id"), nullable=False, index=True)
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow)

    collection = relationship("Collection", back_populates="sessions")
    messages = relationship(
        "Message",
        back_populates="session",
        cascade="all, delete-orphan",
    )

# --------------------------------------------------
# MESSAGES
# --------------------------------------------------

class Message(Base):
    __tablename__ = "messages"

    id = Column(Integer, primary_key=True, index=True)
    session_id = Column(Integer, ForeignKey("chat_sessions.id"), nullable=False, index=True)
    role = Column(String, nullable=False)
    content = Column(Text, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow)
    sources = Column(Text, nullable=True)  # JSON-encoded list
    session = relationship("ChatSession", back_populates="messages")
    trace = relationship("TraceRecord", uselist=False, cascade="all, delete-orphan", back_populates="message")
    feedback = relationship("MessageFeedback", cascade="all, delete-orphan", back_populates="message")

# --------------------------------------------------
# TRACES, FEEDBACK, USAGE
# --------------------------------------------------

class TraceRecord(Base):
    """Full pipeline trace of one assistant answer (JSON, no credentials)."""

    __tablename__ = "traces"

    id = Column(Integer, primary_key=True, index=True)
    message_id = Column(Integer, ForeignKey("messages.id", ondelete="CASCADE"), nullable=False, unique=True, index=True)
    user_id = Column(String, nullable=False, index=True)
    data = Column(Text, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow)

    message = relationship("Message", back_populates="trace")


class MessageFeedback(Base):
    __tablename__ = "message_feedback"
    __table_args__ = (UniqueConstraint("message_id", "user_id", name="uq_feedback_message_user"),)

    id = Column(Integer, primary_key=True, index=True)
    message_id = Column(Integer, ForeignKey("messages.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id = Column(String, nullable=False, index=True)
    rating = Column(Integer, nullable=False)  # +1 / -1
    note = Column(Text, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow)

    message = relationship("Message", back_populates="feedback")


class UsageEvent(Base):
    """One LLM call: tokens and estimated cost (for usage/cost observability)."""

    __tablename__ = "usage_events"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, nullable=False, index=True)
    kind = Column(String, nullable=False)  # chat | eval | judge | synth
    call = Column(String, nullable=True)   # router | rewrite | generate | judge | synth
    provider = Column(String, nullable=False)
    model = Column(String, nullable=False)
    prompt_tokens = Column(Integer, nullable=False, default=0)
    completion_tokens = Column(Integer, nullable=False, default=0)
    cost = Column(Float, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow, index=True)

# --------------------------------------------------
# EVALUATION LAB
# --------------------------------------------------

class EvalSet(Base):
    __tablename__ = "eval_sets"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, nullable=False, index=True)
    collection_id = Column(Integer, ForeignKey("collections.id", ondelete="CASCADE"), nullable=False, index=True)
    name = Column(String, nullable=False)
    description = Column(Text, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)

    items = relationship("EvalItem", cascade="all, delete-orphan", back_populates="eval_set", order_by="EvalItem.id")
    runs = relationship("EvalRun", cascade="all, delete-orphan", back_populates="eval_set")


class EvalItem(Base):
    __tablename__ = "eval_items"

    id = Column(Integer, primary_key=True, index=True)
    set_id = Column(Integer, ForeignKey("eval_sets.id", ondelete="CASCADE"), nullable=False, index=True)
    question = Column(Text, nullable=False)
    expected_answer = Column(Text, nullable=True)
    expected_chunk_ids = Column(Text, nullable=True)  # JSON list
    expected_doc = Column(String, nullable=True)      # paper_name (PDF stem)
    source = Column(String, nullable=False, default="manual")  # manual | synthetic | import
    created_at = Column(DateTime, default=datetime.utcnow)

    eval_set = relationship("EvalSet", back_populates="items")


class EvalRun(Base):
    __tablename__ = "eval_runs"

    id = Column(Integer, primary_key=True, index=True)
    set_id = Column(Integer, ForeignKey("eval_sets.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id = Column(String, nullable=False, index=True)
    name = Column(String, nullable=True)
    status = Column(String, nullable=False, default="queued")  # queued|running|done|failed|cancelled|interrupted
    config = Column(Text, nullable=False)    # JSON: pipeline + llm.public() + judge.public()
    summary = Column(Text, nullable=True)    # JSON aggregate metrics
    progress = Column(Integer, nullable=False, default=0)
    total = Column(Integer, nullable=False, default=0)
    error = Column(Text, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)
    started_at = Column(DateTime, nullable=True)
    finished_at = Column(DateTime, nullable=True)

    eval_set = relationship("EvalSet", back_populates="runs")
    results = relationship("EvalResult", cascade="all, delete-orphan", back_populates="run", order_by="EvalResult.id")


class EvalResult(Base):
    __tablename__ = "eval_results"

    id = Column(Integer, primary_key=True, index=True)
    run_id = Column(Integer, ForeignKey("eval_runs.id", ondelete="CASCADE"), nullable=False, index=True)
    item_id = Column(Integer, ForeignKey("eval_items.id", ondelete="CASCADE"), nullable=False, index=True)
    answer = Column(Text, nullable=True)
    data = Column(Text, nullable=False)  # JSON: metrics, retrieved ids, usage, trace
    created_at = Column(DateTime, default=datetime.utcnow)

    run = relationship("EvalRun", back_populates="results")

# --------------------------------------------------
# DB INIT
# --------------------------------------------------

def _upgrade_legacy_schema():
    """
    Brings a database created before login existed up to date. Old rows have
    no owner, so they stay in the table but are not shown to anyone.
    """
    inspector = inspect(engine)
    if "collections" not in inspector.get_table_names():
        return
    columns = {c["name"] for c in inspector.get_columns("collections")}
    with engine.begin() as conn:
        if "user_id" not in columns:
            conn.execute(text("ALTER TABLE collections ADD COLUMN user_id VARCHAR"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS ix_collections_user_id ON collections (user_id)"))
            log.info("Added collections.user_id")
        if "store_name" not in columns:
            conn.execute(text("ALTER TABLE collections ADD COLUMN store_name VARCHAR"))
            log.info("Added collections.store_name")
        # Collection names used to be unique across the whole app. Replace
        # that with uniqueness per user.
        conn.execute(text("DROP INDEX IF EXISTS ix_collections_name"))
        if not IS_SQLITE:
            conn.execute(text("ALTER TABLE collections DROP CONSTRAINT IF EXISTS collections_name_key"))
        conn.execute(text("CREATE INDEX IF NOT EXISTS ix_collections_name ON collections (name)"))
        conn.execute(text(
            "CREATE UNIQUE INDEX IF NOT EXISTS uq_collection_user_name_idx ON collections (user_id, name)"
        ))
        conn.execute(text(
            "CREATE UNIQUE INDEX IF NOT EXISTS ix_collections_store_name ON collections (store_name)"
        ))


def init_db():
    _upgrade_legacy_schema()
    Base.metadata.create_all(bind=engine)
    log.info("Schema ready")

# --------------------------------------------------
# COLLECTION HELPERS
# --------------------------------------------------

def create_collection_record(db: Session, user_id: str, name: str, chunk_dir: str = "", description: str = None):
    existing = get_collection(db, name, user_id)
    if existing:
        return existing

    collection = Collection(
        user_id=user_id,
        name=name,
        store_name=make_store_name(user_id, name),
        chunk_dir=chunk_dir,
        description=description,
    )
    db.add(collection)
    db.commit()
    db.refresh(collection)
    return collection

def get_collection(db: Session, collection_name: str, user_id: str):
    """The user's collection with this name, or None."""
    return (
        db.query(Collection)
        .filter(Collection.name == collection_name, Collection.user_id == user_id)
        .first()
    )

def list_collections(db: Session, user_id: str):
    return (
        db.query(Collection)
        .filter(Collection.user_id == user_id)
        .order_by(Collection.created_at.desc())
        .all()
    )

def delete_collection_records(db: Session, collection: Collection):
    """Deletes a collection with its documents, sessions and messages."""
    session_ids = [
        s.id for s in db.query(ChatSession.id).filter(ChatSession.collection_id == collection.id)
    ]
    if session_ids:
        message_ids = db.query(Message.id).filter(Message.session_id.in_(session_ids))
        db.query(TraceRecord).filter(TraceRecord.message_id.in_(message_ids)).delete(synchronize_session=False)
        db.query(MessageFeedback).filter(MessageFeedback.message_id.in_(message_ids)).delete(synchronize_session=False)
        db.query(Message).filter(Message.session_id.in_(session_ids)).delete(synchronize_session=False)
        db.query(ChatSession).filter(ChatSession.id.in_(session_ids)).delete(synchronize_session=False)
    for eval_set in db.query(EvalSet).filter(EvalSet.collection_id == collection.id).all():
        delete_eval_set_records(db, eval_set, commit=False)
    document_ids = db.query(Document.id).filter(Document.collection_id == collection.id)
    db.query(DocumentChunking).filter(DocumentChunking.document_id.in_(document_ids)).delete(synchronize_session=False)
    db.query(Document).filter(Document.collection_id == collection.id).delete(synchronize_session=False)
    db.delete(collection)
    db.commit()

def delete_eval_set_records(db: Session, eval_set, commit: bool = True):
    """Deletes an eval set children-first (results, runs, items, set), so it
    works the same with or without database-level cascades."""
    run_ids = db.query(EvalRun.id).filter(EvalRun.set_id == eval_set.id)
    db.query(EvalResult).filter(EvalResult.run_id.in_(run_ids)).delete(synchronize_session=False)
    db.query(EvalRun).filter(EvalRun.set_id == eval_set.id).delete(synchronize_session=False)
    db.query(EvalItem).filter(EvalItem.set_id == eval_set.id).delete(synchronize_session=False)
    db.query(EvalSet).filter(EvalSet.id == eval_set.id).delete(synchronize_session=False)
    db.expire_all()
    if commit:
        db.commit()

# --------------------------------------------------
# DOCUMENT HELPERS
# --------------------------------------------------

def list_document_names(db: Session, collection_id: int):
    return [
        row.filename
        for row in db.query(Document.filename)
        .filter(Document.collection_id == collection_id)
        .order_by(Document.filename)
    ]

def add_document(db: Session, collection_id: int, filename: str, chunk_count: int,
                 chunking: dict | None = None, chunk_metrics: dict | None = None):
    document = Document(
        collection_id=collection_id,
        filename=filename,
        chunk_count=chunk_count,
    )
    db.add(document)
    db.flush()
    if chunking is not None:
        db.add(DocumentChunking(
            document_id=document.id,
            config=json.dumps(chunking),
            metrics=json.dumps(chunk_metrics) if chunk_metrics else None,
        ))
    db.commit()
    db.refresh(document)
    return document


def list_documents_detail(db: Session, collection_id: int):
    """Documents with chunk counts and how each was chunked (None for older uploads)."""
    rows = (
        db.query(Document, DocumentChunking)
        .outerjoin(DocumentChunking, DocumentChunking.document_id == Document.id)
        .filter(Document.collection_id == collection_id)
        .order_by(Document.filename)
        .all()
    )
    return [
        {
            "filename": d.filename,
            "chunk_count": d.chunk_count,
            "created_at": d.created_at,
            "chunking": json.loads(c.config) if c else None,
            "chunk_metrics": json.loads(c.metrics) if c and c.metrics else None,
        }
        for d, c in rows
    ]

# --------------------------------------------------
# SESSION HELPERS
# --------------------------------------------------

def create_chat_session(db: Session, collection_id: int, title: str = "New Chat"):
    session = ChatSession(
        title=title,
        collection_id=collection_id,
        updated_at=datetime.utcnow(),
    )
    db.add(session)
    db.commit()
    db.refresh(session)
    return session

def get_chat_session(db: Session, session_id: int, user_id: str):
    """The chat session if it belongs to one of the user's collections, else None."""
    return (
        db.query(ChatSession)
        .join(Collection, ChatSession.collection_id == Collection.id)
        .options(joinedload(ChatSession.collection))
        .filter(ChatSession.id == session_id, Collection.user_id == user_id)
        .first()
    )

def list_chat_sessions(db: Session, user_id: str):
    return (
        db.query(ChatSession)
        .join(Collection, ChatSession.collection_id == Collection.id)
        .options(joinedload(ChatSession.collection))
        .filter(Collection.user_id == user_id)
        .order_by(ChatSession.updated_at.desc())
        .all()
    )

def get_session_messages(db: Session, session_id: int):
    return (
        db.query(Message)
        .filter(Message.session_id == session_id)
        .order_by(Message.created_at.asc(), Message.id.asc())
        .all()
    )

def touch_chat_session(db: Session, session_id: int):
    session = db.query(ChatSession).filter(ChatSession.id == session_id).first()
    if session:
        session.updated_at = datetime.utcnow()
        db.commit()
    return session

def update_session_title(db: Session, session_id: int, title: str):
    session = db.query(ChatSession).filter(ChatSession.id == session_id).first()
    if session:
        session.title = title
        db.commit()

# --------------------------------------------------
# MESSAGE HELPERS
# --------------------------------------------------

def add_message(db: Session, session_id: int, role: str, content: str, sources: str = None):
    message = Message(
        session_id=session_id,
        role=role,
        content=content,
        sources=sources
    )
    db.add(message)

    session = db.query(ChatSession).filter(ChatSession.id == session_id).first()
    if session:
        session.updated_at = datetime.utcnow()

    db.commit()
    db.refresh(message)
    return message

# --------------------------------------------------
# CHAT HISTORY FORMATTER
# --------------------------------------------------

def build_chat_history(db: Session, session_id: int, user_id: str | None = None):
    messages = get_session_messages(db, session_id)
    ids = [m.id for m in messages]
    traced = set()
    ratings = {}
    if ids:
        traced = {row.message_id for row in db.query(TraceRecord.message_id).filter(TraceRecord.message_id.in_(ids))}
        if user_id:
            ratings = {
                row.message_id: row.rating
                for row in db.query(MessageFeedback.message_id, MessageFeedback.rating).filter(
                    MessageFeedback.message_id.in_(ids), MessageFeedback.user_id == user_id
                )
            }
    history = []
    for msg in messages:
        history.append({
            "id": msg.id,
            "role": msg.role,
            "content": msg.content,
            "sources": json.loads(msg.sources) if msg.sources else [],
            "has_trace": msg.id in traced,
            "feedback": ratings.get(msg.id),
        })
    return history

# --------------------------------------------------
# TRACE / FEEDBACK / USAGE HELPERS
# --------------------------------------------------

def save_trace(db: Session, message_id: int, user_id: str, trace_json: str):
    db.add(TraceRecord(message_id=message_id, user_id=user_id, data=trace_json))
    db.commit()


def get_trace(db: Session, message_id: int, user_id: str):
    return (
        db.query(TraceRecord)
        .filter(TraceRecord.message_id == message_id, TraceRecord.user_id == user_id)
        .first()
    )


def get_owned_message(db: Session, message_id: int, user_id: str):
    """A message, only if it belongs to one of the user's collections."""
    return (
        db.query(Message)
        .join(ChatSession, Message.session_id == ChatSession.id)
        .join(Collection, ChatSession.collection_id == Collection.id)
        .filter(Message.id == message_id, Collection.user_id == user_id)
        .first()
    )


def set_feedback(db: Session, message_id: int, user_id: str, rating: int, note: str | None):
    row = (
        db.query(MessageFeedback)
        .filter(MessageFeedback.message_id == message_id, MessageFeedback.user_id == user_id)
        .first()
    )
    if rating == 0:
        if row:
            db.delete(row)
            db.commit()
        return None
    if row is None:
        row = MessageFeedback(message_id=message_id, user_id=user_id, rating=rating)
        db.add(row)
    row.rating = rating
    row.note = note
    row.updated_at = datetime.utcnow()
    db.commit()
    return row


def record_usage(db: Session, user_id: str, kind: str, llm_calls: list):
    """Stores one UsageEvent per LLM call from a trace's `llm_calls`."""
    for call in llm_calls or []:
        usage = call.get("usage") or {}
        db.add(UsageEvent(
            user_id=user_id,
            kind=kind,
            call=call.get("kind"),
            provider=call.get("provider") or "unknown",
            model=call.get("model") or "unknown",
            prompt_tokens=int(usage.get("prompt_tokens") or 0),
            completion_tokens=int(usage.get("completion_tokens") or 0),
            cost=call.get("cost"),
        ))
    db.commit()

if __name__ == "__main__":
    init_db()
    print("Database ready.")
