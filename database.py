"""
database.py

Persistence Layer

Production: set DATABASE_URL to a Postgres connection string (e.g. Neon,
Supabase). The Hugging Face Space disk is wiped on every restart, so all
application state (collections, documents, chats) must live in Postgres.

Local development: without DATABASE_URL, a SQLite file is used.
"""

import json
import os
from datetime import datetime

from dotenv import load_dotenv
from sqlalchemy import (
    Column,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
    create_engine,
)
from sqlalchemy.orm import (
    Session,
    declarative_base,
    joinedload,
    relationship,
    sessionmaker,
)

load_dotenv()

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
    print("Database: SQLite (local file, not persistent on Spaces)")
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
    print("Database: Postgres")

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

class Collection(Base):
    __tablename__ = "collections"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String, unique=True, nullable=False, index=True)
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

# --------------------------------------------------
# DB INIT
# --------------------------------------------------

def init_db():
    Base.metadata.create_all(bind=engine)
    print("Database initialized.")

# --------------------------------------------------
# COLLECTION HELPERS
# --------------------------------------------------

def create_collection_record(db: Session, name: str, chunk_dir: str = "", description: str = None):
    existing = db.query(Collection).filter(Collection.name == name).first()
    if existing:
        return existing

    collection = Collection(
        name=name,
        chunk_dir=chunk_dir,
        description=description,
    )
    db.add(collection)
    db.commit()
    db.refresh(collection)
    return collection

def get_collection(db: Session, collection_name: str):
    return db.query(Collection).filter(Collection.name == collection_name).first()

def list_collections(db: Session):
    return db.query(Collection).order_by(Collection.created_at.desc()).all()

def delete_collection_records(db: Session, collection: Collection):
    """Deletes a collection with its documents, sessions and messages."""
    session_ids = [
        s.id for s in db.query(ChatSession.id).filter(ChatSession.collection_id == collection.id)
    ]
    if session_ids:
        db.query(Message).filter(Message.session_id.in_(session_ids)).delete(synchronize_session=False)
        db.query(ChatSession).filter(ChatSession.id.in_(session_ids)).delete(synchronize_session=False)
    db.query(Document).filter(Document.collection_id == collection.id).delete(synchronize_session=False)
    db.delete(collection)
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

def add_document(db: Session, collection_id: int, filename: str, chunk_count: int):
    document = Document(
        collection_id=collection_id,
        filename=filename,
        chunk_count=chunk_count,
    )
    db.add(document)
    db.commit()
    db.refresh(document)
    return document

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

def get_chat_session(db: Session, session_id: int):
    return (
        db.query(ChatSession)
        .options(joinedload(ChatSession.collection))
        .filter(ChatSession.id == session_id)
        .first()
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

def build_chat_history(db: Session, session_id: int):
    messages = get_session_messages(db, session_id)
    history = []
    for msg in messages:
        history.append({
            "role": msg.role,
            "content": msg.content,
            "sources": json.loads(msg.sources) if msg.sources else []
        })
    return history

if __name__ == "__main__":
    init_db()
    print("Database ready.")
