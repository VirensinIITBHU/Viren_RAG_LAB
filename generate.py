"""
generate.py

Production Generation Service

Features
--------
✓ Source Grounded Answers
✓ Citation Aware
✓ Hybrid Retrieval Support
✓ Follow-Up Handling
✓ Query Rewriting
✓ Groq LLM (configurable model)
✓ Frontend Configurable Retrieval
✓ Hallucination Guard
✓ FastAPI Ready
"""

import os
import time

from dotenv import load_dotenv
from openai import OpenAI

from router import decide_route
from retrieve_reranked_hybrid import (
    retrieve_hybrid,
    format_sources,
)

load_dotenv()

# ==================================================
# CONFIG
# ==================================================

# Override without code changes via Space variables.
MODEL_NAME = os.getenv(
    "GROQ_MODEL",
    "openai/gpt-oss-120b",
)

GROQ_BASE_URL = os.getenv(
    "GROQ_BASE_URL",
    "https://api.groq.com/openai/v1",
)

# ==================================================
# GROQ CLIENT (OpenAI-compatible API)
# ==================================================

_client = None


def get_client():

    global _client

    if _client is None:

        api_key = os.getenv("GROQ_API_KEY")

        if not api_key:
            raise RuntimeError(
                "GROQ_API_KEY is not set. Add it as a secret "
                "in the Space settings."
            )

        _client = OpenAI(
            api_key=api_key,
            base_url=GROQ_BASE_URL,
        )

    return _client


# ==================================================
# HISTORY HELPERS
# ==================================================

def format_history(
    chat_history,
):

    if not chat_history:

        return (
            "No previous conversation."
        )

    return "\n".join(

        f"{msg['role']}: "
        f"{msg['content']}"

        for msg in chat_history[-8:]
    )


def format_user_history(
    chat_history,
):

    return "\n".join(

        msg["content"]

        for msg in chat_history

        if msg["role"] == "user"
    )


# ==================================================
# QUERY REWRITE
# ==================================================

def rewrite_query(
    query: str,
    chat_history: list,
):

    if not chat_history:
        return query

    ambiguous_words = {

        "it",
        "this",
        "that",
        "they",
        "them",
        "their",
        "its",
        "those",
        "these",
    }

    if not any(

        word in query.lower().split()

        for word in ambiguous_words

    ):
        return query

    history = (
        format_user_history(
            chat_history
        )
    )

    prompt = f"""
Rewrite the user's latest query
into a standalone question.

Conversation History:
{history}

Latest Query:
{query}

Return only the rewritten query.
"""

    try:

        response = (
            get_client()
            .chat
            .completions
            .create(

                model=MODEL_NAME,

                temperature=0,

                messages=[
                    {
                        "role":
                        "user",

                        "content":
                        prompt,
                    }
                ],
            )
        )

        return (
            response
            .choices[0]
            .message.content
            .strip()
        )

    except Exception:

        return query

# ==================================================
# CONTEXT BUILDER
# ==================================================

def build_context(
    retrieval_results,
):

    context_blocks = []
    source_mapping = []

    for idx, (
        chunk_id,
        payload,
        score,
    ) in enumerate(
        retrieval_results,
        start=1,
    ):

        source_id = f"SOURCE_{idx}"
        paper_name = payload.get("paper_name", "Unknown")
        paper_name = payload.get("paper_name", "Unknown")
        raw_page = payload.get("page")
        if raw_page is None:
            raw_page = payload.get("page_number", "?")
            
        # Add 1 to fix zero-indexing, and convert to string!
        if isinstance(raw_page, int):
            page = str(raw_page + 1)
        else:
            page = str(raw_page)
            
        text = payload.get("text", "")

        block = f"""
{source_id}

Paper:
{paper_name}

Chunk:
{chunk_id}

Page:
{page}

Text:
{text}
"""

        context_blocks.append(block)

        # THE FIX: Added "content": text so the frontend can display the preview!
        source_mapping.append({
            "source_id": source_id,
            "paper_name": paper_name,
            "chunk_id": chunk_id,
            "page": page,
            "score": round(score, 4),
            "content": text  
        })

    return (
        "\n\n-----------------------------\n\n".join(context_blocks),
        source_mapping,
    )


# ==================================================
# CHAT RESPONSE
# ==================================================

def generate_chat_response(
    query: str,
):

    response = (

        get_client()
        .chat
        .completions
        .create(

            model=MODEL_NAME,

            temperature=0.3,

            messages=[
                {
                    "role":
                    "user",

                    "content":
                    query,
                }
            ],
        )
    )

    return (
        response
        .choices[0]
        .message.content
    )


# ==================================================
# RAG GENERATION
# ==================================================

RAG_PROMPT = """
You are a research assistant.

Use ONLY the provided sources.

Rules:

1. Every factual claim MUST cite:
   [SOURCE_X]

2. Use multiple citations when needed.

3. If information is not present
   in the sources, say:

   "I could not find this information
   in the uploaded documents."

4. Do not use outside knowledge.

Conversation:
{history}

Sources:
{context}

Question:
{query}

Answer:
"""


def build_rag_prompt(
    query: str,
    history: str,
    retrieval_results,
):

    context, source_mapping = (
        build_context(
            retrieval_results
        )
    )

    prompt = RAG_PROMPT.format(
        history=history,
        context=context,
        query=query,
    )

    return prompt, source_mapping


def generate_rag_response(
    query: str,
    history: str,
    retrieval_results,
):

    prompt, source_mapping = build_rag_prompt(
        query,
        history,
        retrieval_results,
    )

    llm_start = time.perf_counter()
    response = (

        get_client()
        .chat
        .completions
        .create(

            model=MODEL_NAME,

            temperature=0,

            messages=[
                {
                    "role":
                    "user",

                    "content":
                    prompt,
                }
            ],
        )
    )
    llm_ms = round(
        (time.perf_counter() - llm_start) * 1000,
        2,
    )

    answer = (
        response
        .choices[0]
        .message.content
    )

    return (
        answer,
        source_mapping,
        llm_ms,
    )

# ==================================================
# MAIN ENTRYPOINT
# ==================================================

def generate_answer(

    query: str,

    collection_name: str,

    chat_history: list = None,

    dense_k: int = 20,

    bm25_k: int = 20,

    rerank_candidates: int = 20,

    final_k: int = 5,
):

    if chat_history is None:

        chat_history = []

    history = (
        format_history(
            chat_history
        )
    )

    route_result = (
        decide_route(
            query=query,
            history=history,
        )
    )

    route = (
        route_result[
            "route"
        ]
    )

    # ==========================================
    # CHAT
    # ==========================================

    if route == "CHAT":

        answer = (
            generate_chat_response(
                query
            )
        )

        return {

            "answer":
            answer,

            "route":
            route,

            "sources":
            [],

            "retrieval_metrics":
            {},

            "routing_metrics":
            route_result,
        }

    # ==========================================
    # FOLLOWUP
    # ==========================================

    standalone_query = (
        rewrite_query(
            query,
            chat_history,
        )
    )

    # ==========================================
    # RETRIEVE
    # ==========================================

    retrieval_response = (
        retrieve_hybrid(

            query=
            standalone_query,

            collection_name=
            collection_name,

            dense_k=
            dense_k,

            bm25_k=
            bm25_k,

            rerank_candidates=
            rerank_candidates,

            final_k=
            final_k,
        )
    )

    retrieval_results = (
        retrieval_response[
            "results"
        ]
    )

    retrieval_metrics = (
        retrieval_response[
            "metrics"
        ]
    )


    print("\nRetrieved Sources:\n")

    for chunk_id, payload, score in retrieval_results:

        print(
            payload.get("paper_name"),
            score,
        )

    # ==========================================
    # GENERATE
    # ==========================================

    answer, sources , llm_ms = (
        generate_rag_response(

            query=query,

            history=history,

            retrieval_results=
            retrieval_results,
        )
    )
    retrieval_metrics["llm_ms"] = llm_ms
    retrieval_metrics["total_ms"] += llm_ms

    return {

        "answer":
        answer,

        "route":
        route,

        "sources":
        sources,

        "retrieval_metrics":
        retrieval_metrics,

        "routing_metrics":
        route_result,
    }


# ==================================================
# STREAMING ENTRYPOINT
# ==================================================

def stream_llm(
    prompt: str,
    temperature: float,
):
    """Yields pieces of the model's answer as they are generated."""

    stream = (
        get_client()
        .chat
        .completions
        .create(
            model=MODEL_NAME,
            temperature=temperature,
            messages=[{"role": "user", "content": prompt}],
            stream=True,
        )
    )

    try:
        for chunk in stream:
            if not chunk.choices:
                continue
            text = chunk.choices[0].delta.content
            if text:
                yield text
    finally:
        # Stops the upstream request if the client went away early.
        stream.close()


def generate_answer_stream(

    query: str,

    collection_name: str,

    chat_history: list = None,

    dense_k: int = 20,

    bm25_k: int = 20,

    rerank_candidates: int = 20,

    final_k: int = 5,
):
    """
    Same pipeline as generate_answer, but yields events as it goes:

    {"type": "stage", "stage": "routing" | "retrieving" | "generating"}
    {"type": "meta", "route", "sources", "retrieval_metrics", "routing_metrics"}
    {"type": "delta", "text": "..."}            (many)
    {"type": "done", "answer", "retrieval_metrics"}
    """

    if chat_history is None:
        chat_history = []

    history = format_history(chat_history)

    yield {"type": "stage", "stage": "routing"}

    route_result = decide_route(
        query=query,
        history=history,
    )
    route = route_result["route"]

    if route == "CHAT":
        prompt = query
        temperature = 0.3
        sources = []
        retrieval_metrics = {}
    else:
        yield {"type": "stage", "stage": "retrieving"}

        standalone_query = rewrite_query(
            query,
            chat_history,
        )

        retrieval_response = retrieve_hybrid(
            query=standalone_query,
            collection_name=collection_name,
            dense_k=dense_k,
            bm25_k=bm25_k,
            rerank_candidates=rerank_candidates,
            final_k=final_k,
        )

        retrieval_metrics = retrieval_response["metrics"]

        prompt, sources = build_rag_prompt(
            query,
            history,
            retrieval_response["results"],
        )
        temperature = 0

    yield {
        "type": "meta",
        "route": route,
        "sources": sources,
        "retrieval_metrics": retrieval_metrics,
        "routing_metrics": route_result,
    }

    yield {"type": "stage", "stage": "generating"}

    llm_start = time.perf_counter()
    parts = []

    for text in stream_llm(prompt, temperature):
        parts.append(text)
        yield {"type": "delta", "text": text}

    if route != "CHAT":
        llm_ms = round(
            (time.perf_counter() - llm_start) * 1000,
            2,
        )
        retrieval_metrics["llm_ms"] = llm_ms
        retrieval_metrics["total_ms"] = (
            retrieval_metrics.get("total_ms", 0) + llm_ms
        )

    yield {
        "type": "done",
        "answer": "".join(parts),
        "retrieval_metrics": retrieval_metrics,
    }


# ==================================================
# TEST
# ==================================================

if __name__ == "__main__":

    response = generate_answer(

        query=
        "What is Attention Is All You Need?",

        collection_name=
        "research_papers",

        chat_history=[],

        dense_k=20,

        bm25_k=20,

        rerank_candidates=20,

        final_k=5,
    )

    print()

    print(
        response["answer"]
    )

    print()

    print(
        response["sources"]
    )

    print()

    print(
        response["retrieval_metrics"]
    )