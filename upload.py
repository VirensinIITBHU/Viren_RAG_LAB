"""
upload.py

Production Upload Service

Uploaded PDFs are staged in a temporary directory, chunked and embedded into
Qdrant, recorded in the database, then deleted. Nothing depends on the local
disk afterwards, so the service survives restarts of ephemeral hosts such as
Hugging Face Spaces.
"""

import json
import os
import re
import shutil
import tempfile
import time
from pathlib import Path

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from pydantic import ValidationError
from sqlalchemy import func
from sqlalchemy.orm import Session

from auth import CurrentUser, get_current_user

from database import (
    Collection,
    Document,
    add_document,
    create_collection_record,
    get_collection,
    get_db,
    list_document_names,
    list_documents_detail,
)
from chunking import (
    DEFAULT_CHUNKING,
    STRATEGIES,
    ChunkingConfig,
    chunk_document,
    chunk_metrics,
    get_tokenizer,
    load_pdf,
)
from embed import embed_collection
from retrieve_bm25 import invalidate_collection_cache

router = APIRouter()

MAX_FILE_BYTES = 50 * 1024 * 1024

# Guests (anonymous sign-ins) can try everything, with smaller limits so a
# throwaway account can't fill the vector store. Creating an account lifts them.
GUEST_MAX_DOCUMENTS = int(os.getenv("GUEST_MAX_DOCUMENTS", "3"))
GUEST_MAX_FILE_BYTES = int(os.getenv("GUEST_MAX_FILE_MB", "10")) * 1024 * 1024
GUEST_LIMIT_MESSAGE = (
    f"Guests can upload up to {GUEST_MAX_DOCUMENTS} PDFs. "
    "Create a free account to upload more."
)


def count_user_documents(db: Session, user_id: str) -> int:
    return (
        db.query(func.count(Document.id))
        .join(Collection, Document.collection_id == Collection.id)
        .filter(Collection.user_id == user_id)
        .scalar()
        or 0
    )


def guest_slots(db: Session, user: CurrentUser) -> int | None:
    """How many more PDFs this user may upload, or None for no limit.
    Raises 403 when a guest has no slots left."""
    if not user.is_anonymous:
        return None
    remaining = GUEST_MAX_DOCUMENTS - count_user_documents(db, user.id)
    if remaining <= 0:
        raise HTTPException(status_code=403, detail=GUEST_LIMIT_MESSAGE)
    return remaining


def sanitize_collection_name(name: str) -> str:
    name = name.strip().lower()
    name = re.sub(r"[^a-zA-Z0-9_-]", "_", name)
    return re.sub(r"_+", "_", name)


def safe_filename(filename: str) -> str:
    """Strips any client-supplied directory components."""
    return Path(filename or "").name.strip()


def parse_chunking(raw: str | None) -> ChunkingConfig:
    """Chunking config from a multipart form field (JSON). Empty -> default."""
    if not raw or not raw.strip():
        return DEFAULT_CHUNKING
    try:
        return ChunkingConfig.model_validate(json.loads(raw))
    except (ValueError, ValidationError) as e:
        errors = getattr(e, "errors", lambda: [])()
        msg = errors[0].get("msg") if errors else str(e)
        raise HTTPException(status_code=422, detail=f"Invalid chunking settings: {msg}") from None


def ingest_files(db: Session, collection, files: list[UploadFile], slots: int | None = None,
                 chunking: ChunkingConfig = DEFAULT_CHUNKING):
    """
    Embeds the new PDFs in `files` into `collection`.
    `slots` caps how many new files are accepted (guests); None means no cap.
    Returns (new_files, skipped_files, embed_result).
    """
    max_bytes = MAX_FILE_BYTES if slots is None else GUEST_MAX_FILE_BYTES
    existing = set(list_document_names(db, collection.id))
    staging = Path(tempfile.mkdtemp(prefix="vrl_upload_"))
    staged = []
    skipped = []

    try:
        for file in files:
            name = safe_filename(file.filename)
            if not name.lower().endswith(".pdf"):
                skipped.append({"file": name or "(unnamed)", "reason": "not a PDF"})
                continue
            if name in existing or name in staged:
                skipped.append({"file": name, "reason": "already in collection"})
                continue
            if slots is not None and len(staged) >= slots:
                skipped.append({"file": name, "reason": "guest upload limit reached"})
                continue

            destination = staging / name
            with open(destination, "wb") as buffer:
                shutil.copyfileobj(file.file, buffer)

            if destination.stat().st_size > max_bytes:
                destination.unlink()
                skipped.append({"file": name, "reason": f"larger than {max_bytes // (1024 * 1024)} MB"})
                continue

            staged.append(name)

        if not staged:
            return [], skipped, {"message": "No new files uploaded"}

        embed_result = embed_collection(
            collection_name=collection.store_name,
            pdf_directory=str(staging),
            chunking=chunking,
        )
        invalidate_collection_cache(collection.store_name)

        per_document = embed_result.get("per_document", {})
        chunk_stats = embed_result.pop("chunk_stats", {}) or {}
        for name in staged:
            stem = Path(name).stem
            add_document(
                db,
                collection_id=collection.id,
                filename=name,
                chunk_count=int(per_document.get(stem, 0)),
                chunking=chunking.model_dump(),
                chunk_metrics=chunk_stats.get(stem),
            )
        embed_result["chunk_stats"] = chunk_stats

        return staged, skipped, embed_result

    finally:
        shutil.rmtree(staging, ignore_errors=True)


@router.post("/upload")
def upload_documents(
    collection_name: str = Form(...),
    files: list[UploadFile] = File(...),
    chunking: str | None = Form(None),
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    """Creates a new collection from uploaded PDFs."""
    chunking_cfg = parse_chunking(chunking)
    if not files:
        raise HTTPException(status_code=400, detail="No files uploaded")

    collection_name = sanitize_collection_name(collection_name)

    if get_collection(db, collection_name, user.id):
        raise HTTPException(status_code=409, detail=f"Collection {collection_name} already exists")

    slots = guest_slots(db, user)
    collection = create_collection_record(db=db, user_id=user.id, name=collection_name)

    new_files, skipped, embed_result = ingest_files(db, collection, files, slots, chunking_cfg)

    return {
        "status": "success",
        "collection": collection_name,
        "documents": new_files,
        "document_count": len(new_files),
        "skipped": skipped,
        "embedding": embed_result,
    }


@router.post("/collections/{collection_name}/add")
def add_documents_to_collection(
    collection_name: str,
    files: list[UploadFile] = File(...),
    chunking: str | None = Form(None),
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    """Adds PDFs to an existing collection (already-present files are skipped)."""
    chunking_cfg = parse_chunking(chunking)
    collection = get_collection(db, sanitize_collection_name(collection_name), user.id)

    if not collection:
        raise HTTPException(status_code=404, detail="Collection not found")

    slots = guest_slots(db, user)
    new_files, skipped, embed_result = ingest_files(db, collection, files, slots, chunking_cfg)

    return {
        "status": "success",
        "collection": collection.name,
        "new_files": new_files,
        "skipped": skipped,
        "total_documents": len(list_document_names(db, collection.id)),
        "embedding": embed_result,
    }


# ==================================================
# CHUNKING: STRATEGIES, PREVIEW, PER-DOCUMENT DETAILS
# ==================================================

PREVIEW_MAX_FILES = 5
PREVIEW_MAX_PAGES = 300
PREVIEW_MAX_CONFIGS = 6
PREVIEW_SAMPLE_CHUNKS = 8


@router.get("/chunking/strategies")
def chunking_strategies(user: CurrentUser = Depends(get_current_user)):
    return {
        "default": DEFAULT_CHUNKING.model_dump(),
        "strategies": [{"id": k, **v} for k, v in STRATEGIES.items()],
        "limits": {
            "chunk_size": [32, 1024],
            "embed_max_tokens": 512,
            "preview_max_files": PREVIEW_MAX_FILES,
            "preview_max_pages": PREVIEW_MAX_PAGES,
        },
    }


@router.post("/chunking/preview")
def chunking_preview(
    files: list[UploadFile] = File(...),
    configs: str = Form(...),
    semantic_metrics: bool = Form(False),
    user: CurrentUser = Depends(get_current_user),
):
    """
    Chunks the given PDFs with one or more configs and returns quality metrics
    and sample chunks. Nothing is embedded into the index or stored.
    """
    try:
        raw = json.loads(configs)
        raw = raw if isinstance(raw, list) else [raw]
        cfgs = [ChunkingConfig.model_validate(c) for c in raw]
    except (ValueError, ValidationError) as e:
        errors = getattr(e, "errors", lambda: [])()
        msg = errors[0].get("msg") if errors else str(e)
        raise HTTPException(status_code=422, detail=f"Invalid chunking settings: {msg}") from None
    if not 1 <= len(cfgs) <= PREVIEW_MAX_CONFIGS:
        raise HTTPException(status_code=422, detail=f"Preview 1 to {PREVIEW_MAX_CONFIGS} configurations at a time.")

    pdfs = [f for f in files if safe_filename(f.filename).lower().endswith(".pdf")]
    if not pdfs:
        raise HTTPException(status_code=422, detail="Add at least one PDF to preview.")
    pdfs = pdfs[:PREVIEW_MAX_FILES]

    staging = Path(tempfile.mkdtemp(prefix="vrl_preview_"))
    try:
        docs, pages_left, truncated = [], PREVIEW_MAX_PAGES, False
        for f in pdfs:
            name = safe_filename(f.filename)
            path = staging / name
            with open(path, "wb") as buffer:
                shutil.copyfileobj(f.file, buffer)
            if path.stat().st_size > MAX_FILE_BYTES:
                continue
            try:
                doc = load_pdf(path)
            except Exception:  # noqa: BLE001 - unreadable PDF: skip it in the preview
                continue
            if doc.pages > pages_left:
                truncated = True
                cut = doc.page_starts[pages_left] if pages_left < doc.pages else len(doc.text)
                doc.text = doc.text[:cut]
                doc.page_starts = doc.page_starts[:pages_left]
                doc.page_numbers = doc.page_numbers[:pages_left]
            pages_left -= doc.pages
            if doc.pages:
                docs.append(doc)
            if pages_left <= 0:
                break
        if not docs:
            raise HTTPException(status_code=422, detail="Couldn't read any text from these PDFs.")

        tokenizer = get_tokenizer()
        results = []
        for cfg in cfgs:
            start = time.perf_counter()
            chunks = [c for d in docs for c in chunk_document(d, cfg, tokenizer)]
            ms = round((time.perf_counter() - start) * 1000, 1)
            metrics = chunk_metrics(docs, chunks, cfg, tokenizer, semantic=semantic_metrics, chunking_ms=ms)
            samples = []
            for i, c in enumerate(chunks[:PREVIEW_SAMPLE_CHUNKS]):
                prev = chunks[i - 1] if i else None
                overlap = max(0, prev.end - c.start) if prev and prev.paper_name == c.paper_name else 0
                samples.append({
                    "index": i,
                    "paper_name": c.paper_name,
                    "page": c.page + 1 if isinstance(c.page, int) else c.page,
                    "tokens": c.tokens,
                    "overlap_chars": overlap,
                    "text": c.text[:1200],
                    "truncated": len(c.text) > 1200,
                })
            results.append({"config": cfg.model_dump(), "metrics": metrics, "samples": samples})
        return {
            "documents": [{"paper_name": d.paper_name, "pages": d.pages} for d in docs],
            "truncated": truncated,
            "max_pages": PREVIEW_MAX_PAGES,
            "results": results,
        }
    finally:
        shutil.rmtree(staging, ignore_errors=True)


@router.get("/collections/{collection_name}/documents")
def collection_documents(
    collection_name: str,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    """The collection's documents with chunk counts and how each was chunked."""
    collection = get_collection(db, sanitize_collection_name(collection_name), user.id)
    if not collection:
        raise HTTPException(status_code=404, detail="Collection not found")
    return {"collection": collection.name, "documents": list_documents_detail(db, collection.id)}
