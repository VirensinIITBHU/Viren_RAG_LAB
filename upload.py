"""
upload.py

Production Upload Service

Uploaded PDFs are staged in a temporary directory, chunked and embedded into
Qdrant, recorded in the database, then deleted. Nothing depends on the local
disk afterwards, so the service survives restarts of ephemeral hosts such as
Hugging Face Spaces.
"""

import re
import shutil
import tempfile
from pathlib import Path

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from sqlalchemy.orm import Session

from auth import CurrentUser, get_current_user

from database import (
    add_document,
    create_collection_record,
    get_collection,
    get_db,
    list_document_names,
)
from embed import embed_collection
from retrieve_bm25 import invalidate_collection_cache

router = APIRouter()

MAX_FILE_BYTES = 50 * 1024 * 1024


def sanitize_collection_name(name: str) -> str:
    name = name.strip().lower()
    name = re.sub(r"[^a-zA-Z0-9_-]", "_", name)
    return re.sub(r"_+", "_", name)


def safe_filename(filename: str) -> str:
    """Strips any client-supplied directory components."""
    return Path(filename or "").name.strip()


def ingest_files(db: Session, collection, files: list[UploadFile]):
    """
    Embeds the new PDFs in `files` into `collection`.
    Returns (new_files, skipped_files, embed_result).
    """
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

            destination = staging / name
            with open(destination, "wb") as buffer:
                shutil.copyfileobj(file.file, buffer)

            if destination.stat().st_size > MAX_FILE_BYTES:
                destination.unlink()
                skipped.append({"file": name, "reason": "larger than 50 MB"})
                continue

            staged.append(name)

        if not staged:
            return [], skipped, {"message": "No new files uploaded"}

        embed_result = embed_collection(
            collection_name=collection.store_name,
            pdf_directory=str(staging),
        )
        invalidate_collection_cache(collection.store_name)

        per_document = embed_result.get("per_document", {})
        for name in staged:
            add_document(
                db,
                collection_id=collection.id,
                filename=name,
                chunk_count=int(per_document.get(Path(name).stem, 0)),
            )

        return staged, skipped, embed_result

    finally:
        shutil.rmtree(staging, ignore_errors=True)


@router.post("/upload")
def upload_documents(
    collection_name: str = Form(...),
    files: list[UploadFile] = File(...),
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    """Creates a new collection from uploaded PDFs."""
    if not files:
        raise HTTPException(status_code=400, detail="No files uploaded")

    collection_name = sanitize_collection_name(collection_name)

    if get_collection(db, collection_name, user.id):
        raise HTTPException(status_code=409, detail=f"Collection {collection_name} already exists")

    collection = create_collection_record(db=db, user_id=user.id, name=collection_name)

    new_files, skipped, embed_result = ingest_files(db, collection, files)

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
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(get_current_user),
):
    """Adds PDFs to an existing collection (already-present files are skipped)."""
    collection = get_collection(db, sanitize_collection_name(collection_name), user.id)

    if not collection:
        raise HTTPException(status_code=404, detail="Collection not found")

    new_files, skipped, embed_result = ingest_files(db, collection, files)

    return {
        "status": "success",
        "collection": collection.name,
        "new_files": new_files,
        "skipped": skipped,
        "total_documents": len(list_document_names(db, collection.id)),
        "embedding": embed_result,
    }
