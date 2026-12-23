"""
embed.py

Production Streaming Embedding Service

Architecture

PDF
 ↓
Chunk Stream
 ↓
Embedding Batch
 ↓
Qdrant Batch

Features
--------
✓ Constant memory
✓ Streaming ingestion
✓ Multi-user collections
✓ Singleton model
✓ Singleton Qdrant client
✓ Batch embedding
✓ Batch upserts
✓ Large corpus ready
"""

import os
import logging
import time
import uuid
from collections import Counter

from dotenv import load_dotenv

from qdrant_client import (
    QdrantClient,
)

from qdrant_client.models import (
    FieldCondition,
    Filter,
    FilterSelector,
    MatchAny,
    Distance,
    VectorParams,
    PointStruct,
)

from chunking import index_text
from ingest import (
    chunk_batches,
)

# Shared with query-time retrieval so the model is loaded only once.
from retrieve import (
    get_embedding_model,
)

load_dotenv()

log = logging.getLogger("embed")

# ==================================================
# CONFIG
# ==================================================

EMBED_BATCH_SIZE = 64


# ==================================================
# SINGLETON CLIENT
# ==================================================

_client = None


def get_qdrant_client():

    global _client

    if _client is None:

        _client = QdrantClient(
            url=os.getenv(
                "QDRANT_URL"
            ),
            api_key=os.getenv(
                "QDRANT_API_KEY"
            ),
            timeout=60
        )

        log.info(
            "Connected to Qdrant."
        )

    return _client


# ==================================================
# VECTOR SIZE
# ==================================================

_vector_size = None


def get_vector_size():

    global _vector_size

    if _vector_size is None:

        model = (
            get_embedding_model()
        )

        vector = (
            model.encode(
                ["hello world"]
            )[0]
        )

        _vector_size = len(
            vector
        )

    return _vector_size


# ==================================================
# COLLECTION
# ==================================================

def collection_exists(
    collection_name: str
):

    client = (
        get_qdrant_client()
    )

    collections = [

        c.name

        for c in client
        .get_collections()
        .collections
    ]

    return (
        collection_name
        in collections
    )


def create_collection(
    collection_name: str
):

    client = (
        get_qdrant_client()
    )

    if collection_exists(
        collection_name
    ):

        return

    client.create_collection(

        collection_name=
        collection_name,

        vectors_config=
        VectorParams(

            size=
            get_vector_size(),

            distance=
            Distance.COSINE,
        ),
    )

    log.info(
        f"Created collection "
        f"{collection_name}"
    )


def delete_documents(collection_name: str, paper_names: list[str]):
    """Removes every chunk of the given documents."""
    get_qdrant_client().delete(
        collection_name=collection_name,
        points_selector=FilterSelector(filter=Filter(must=[
            FieldCondition(key="paper_name", match=MatchAny(any=paper_names)),
        ])),
        wait=True,
    )


# ==================================================
# STREAM EMBEDDING
# ==================================================

def embed_collection(
    collection_name: str,
    pdf_directory: str,
    chunking=None,
):

    start = (
        time.perf_counter()
    )

    create_collection(
        collection_name
    )

    model = (
        get_embedding_model()
    )

    client = (
        get_qdrant_client()
    )

    total_vectors = 0
    per_document = Counter()
    chunk_stats = {}

    for batch in chunk_batches(

        pdf_directory=
        pdf_directory,

        batch_size=
        EMBED_BATCH_SIZE,

        chunking=
        chunking,

        stats=
        chunk_stats,
    ):

        # Embed the chunk with its document's name on top (see
        # chunking.index_text); the payload keeps the plain chunk text.
        texts = [

            index_text(
                doc.metadata.get("paper_name"),
                doc.page_content,
            )

            for doc in batch
        ]

        embeddings = (
            model.encode(
                texts
            )
        )

        points = []

        for doc, vector in zip(
            batch,
            embeddings,
        ):

            points.append(

                PointStruct(

                    id=str(
                        uuid.uuid4()
                    ),

                    vector=
                    vector.tolist(),

                    payload={

                        "text":
                        doc.page_content,

                        "paper_name":
                        doc.metadata.get(
                            "paper_name"
                        ),

                        "source":
                        doc.metadata.get(
                            "source"
                        ),

                        "page":
                        doc.metadata.get(
                            "page"
                        ),

                        "chunk_id":
                        doc.metadata.get(
                            "chunk_id"
                        ),

                        "chunk_strategy":
                        doc.metadata.get(
                            "chunk_strategy"
                        ),

                        "tokens":
                        doc.metadata.get(
                            "tokens"
                        ),

                        "chunk_type":
                        doc.metadata.get(
                            "chunk_type"
                        ),
                    },
                )
            )

        client.upsert(

            collection_name=
            collection_name,

            points=
            points,

            wait=True,
        )

        total_vectors += len(
            points
        )

        per_document.update(
            doc.metadata.get("paper_name")
            for doc in batch
        )

    count = client.count(
        collection_name=
        collection_name
    )

    total_ms = round(
        (
            time.perf_counter()
            - start
        ) * 1000,
        2,
    )

    return {

        "collection":
        collection_name,

        "vector_count":
        count.count,

        "embedded":
        total_vectors,

        "embedding_ms":
        total_ms,

        # paper_name (PDF file stem) -> number of chunks indexed
        "per_document":
        dict(per_document),

        # paper_name -> chunk metrics summary
        "chunk_stats":
        chunk_stats,

        "chunking":
        (chunking.model_dump() if chunking is not None else None),
    }


# ==================================================
# TEST
# ==================================================

if __name__ == "__main__":

    result = (
        embed_collection(

            collection_name=
            "research_papers",

            pdf_directory=
            "user_uploads",
        )
    )

    print(result)
