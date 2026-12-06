"""
ingest.py

Production Streaming Ingestion

Architecture

PDF
 ↓
Lazy Load
 ↓
Chunk Stream (pluggable strategy, see chunking.py)
 ↓
Embed Batch
 ↓
Qdrant Batch

No Pickle
Low Memory
Large Corpus Ready
"""

import uuid
from pathlib import Path

from langchain_core.documents import (
    Document,
)

from chunking import (
    DEFAULT_CHUNKING,
    ChunkingConfig,
    chunk_document,
    chunk_metrics,
    get_tokenizer,
    load_pdf,
    summarize_for_storage,
)

# ==================================================
# PDF DISCOVERY
# ==================================================

def discover_pdfs(
    pdf_directory: str,
):

    root = Path(pdf_directory)

    if not root.exists():

        raise FileNotFoundError(
            f"{pdf_directory} not found"
        )

    pdfs = sorted(
        root.rglob("*.pdf")
    )

    if not pdfs:

        raise ValueError(
            "No PDFs found"
        )

    return pdfs


# ==================================================
# STREAM CHUNKS
# ==================================================

def stream_chunks(
    pdf_directory: str,
    id_prefix: str = None,
    chunking: ChunkingConfig | None = None,
    stats: dict | None = None,
):
    """
    Yields one Document per chunk, using the chosen chunking strategy.
    If `stats` is a dict, it receives per-document chunk metrics
    (paper_name -> summary) as each document is processed.
    """

    # IDs must be unique across uploads: hybrid fusion keys results by
    # chunk_id, so restarting at 0 on every upload made chunks collide.
    if id_prefix is None:
        id_prefix = uuid.uuid4().hex[:12]

    cfg = chunking or DEFAULT_CHUNKING
    tokenizer = get_tokenizer()
    chunk_id = 0

    for pdf_path in discover_pdfs(pdf_directory):

        doc = load_pdf(pdf_path)
        chunks = chunk_document(doc, cfg, tokenizer)

        if stats is not None:
            stats[doc.paper_name] = summarize_for_storage(
                chunk_metrics([doc], chunks, cfg, tokenizer)
            )

        for chunk in chunks:

            yield Document(
                page_content=chunk.text,
                metadata={
                    "paper_name": doc.paper_name,
                    "source": str(pdf_path),
                    "page": chunk.page,
                    "chunk_id": f"{id_prefix}-{chunk_id}",
                    "chunk_type": "chunk",
                    "chunk_strategy": cfg.strategy,
                    "tokens": chunk.tokens,
                },
            )

            chunk_id += 1


# ==================================================
# BATCH GENERATOR
# ==================================================

def chunk_batches(
    pdf_directory: str,
    batch_size: int = 100,
    id_prefix: str = None,
    chunking: ChunkingConfig | None = None,
    stats: dict | None = None,
):

    batch = []

    for chunk in stream_chunks(
        pdf_directory,
        id_prefix=id_prefix,
        chunking=chunking,
        stats=stats,
    ):

        batch.append(chunk)

        if len(batch) >= batch_size:

            yield batch

            batch = []

    if batch:

        yield batch


# ==================================================
# INGEST STATS
# ==================================================

def collection_stats(
    pdf_directory: str,
):

    documents = len(
        discover_pdfs(
            pdf_directory
        )
    )

    child_chunks = 0

    for batch in chunk_batches(
        pdf_directory,
        batch_size=500,
    ):

        child_chunks += len(batch)

    return {

        "documents":
        documents,

        "child_chunks":
        child_chunks,
    }