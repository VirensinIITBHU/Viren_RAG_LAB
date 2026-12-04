"""
router.py

Production Query Router

Pipeline
--------
User Query
    ↓
Rule Router
    ↓

CHAT
RETRIEVE
FOLLOWUP
AMBIGUOUS

    ↓

LLM Router (fallback only)

Features
--------
✓ Rule-first routing
✓ Follow-up detection
✓ Confidence scoring
✓ Latency profiling
✓ Groq support
✓ FastAPI ready
✓ Cheap (LLM only when needed)
"""

import os
import re
import time

from dotenv import load_dotenv
from openai import OpenAI

load_dotenv()

# Router model defaults to the main generation model.
ROUTER_MODEL = os.getenv(
    "GROQ_ROUTER_MODEL",
    os.getenv("GROQ_MODEL", "openai/gpt-oss-120b"),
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
# ROUTING RULES
# ==================================================

CHAT_PATTERNS = {
    "hi",
    "hello",
    "hey",
    "thanks",
    "thank you",
    "good morning",
    "good evening",
    "how are you",
    "who are you",
}

FOLLOWUP_WORDS = {
    "it",
    "this",
    "that",
    "they",
    "them",
    "their",
    "those",
    "these",
}

RETRIEVAL_TERMS = {

    # AI / RAG

    "rag",
    "lora",
    "bert",
    "gpt",
    "llm",
    "embedding",
    "embeddings",
    "vector",
    "vectors",
    "transformer",
    "attention",
    "retrieval",
    "reranker",
    "chunking",
    "langchain",
    "qdrant",
    "chroma",

    # Research

    "paper",
    "papers",
    "research",
    "study",
    "studies",
    "document",
    "documents",

    # Medical

    "diabetes",
    "metformin",
    "cancer",
    "glucose",
    "insulin",
}


# ==================================================
# HELPERS
# ==================================================

def tokenize(text: str):

    return re.findall(
        r"\b\w+\b",
        text.lower(),
    )


def build_response(
    route: str,
    source: str,
    confidence: float,
    start_time: float,
):

    return {
        "route": route,
        "source": source,
        "confidence": round(
            confidence,
            2,
        ),
        "latency_ms": round(
            (
                time.perf_counter()
                - start_time
            ) * 1000,
            2,
        ),
    }


# ==================================================
# RULE ROUTER
# ==================================================

def rule_route(
    query: str,
):

    start_time = (
        time.perf_counter()
    )

    query = (
        query.strip()
    )

    query_lower = (
        query.lower()
    )

    tokens = (
        tokenize(
            query_lower
        )
    )

    # ------------------------------------------
    # CHAT
    # ------------------------------------------

    if query_lower in CHAT_PATTERNS:

        return build_response(
            route="CHAT",
            source="RULE",
            confidence=1.0,
            start_time=start_time,
        )

    # ------------------------------------------
    # FOLLOW-UP
    # ------------------------------------------

    if len(tokens) <= 6:

        followup_hits = sum(

            token
            in FOLLOWUP_WORDS

            for token
            in tokens
        )

        if followup_hits > 0:

            return build_response(
                route="FOLLOWUP",
                source="RULE",
                confidence=0.80,
                start_time=start_time,
            )

    # ------------------------------------------
    # RETRIEVAL
    # ------------------------------------------

    retrieval_hits = sum(

        token
        in RETRIEVAL_TERMS

        for token
        in tokens
    )

    if retrieval_hits > 0:

        confidence = min(
            retrieval_hits / 2,
            1.0,
        )

        return build_response(
            route="RETRIEVE",
            source="RULE",
            confidence=confidence,
            start_time=start_time,
        )

    # ------------------------------------------
    # QUESTIONS
    # ------------------------------------------

    if (
        query.endswith("?")
        or len(tokens) > 3
    ):

        return build_response(
            route="AMBIGUOUS",
            source="RULE",
            confidence=0.50,
            start_time=start_time,
        )

    return build_response(
        route="CHAT",
        source="RULE",
        confidence=0.60,
        start_time=start_time,
    )


# ==================================================
# LLM ROUTER
# ==================================================

def llm_route(
    query: str,
    history: str = "",
):

    start_time = (
        time.perf_counter()
    )

    prompt = f"""
You are a query routing classifier.

Return ONLY one word.

CHAT
RETRIEVE
FOLLOWUP

Definitions:

CHAT
- greetings
- small talk
- conversational requests

RETRIEVE
- factual questions
- document questions
- research questions
- technical explanations

FOLLOWUP
- depends on previous context

Conversation:
{history}

User:
{query}
"""

    try:

        response = (

            get_client().chat
            .completions
            .create(

                model=ROUTER_MODEL,

                temperature=0,

                messages=[
                    {
                        "role": "user",
                        "content": prompt,
                    }
                ],
            )
        )

        decision = (
            (response.choices[0].message.content or "")
            .strip()
            .upper()
        )

    except Exception as e:

        # Never fail the whole request because routing failed:
        # default to retrieval, the safe choice for a RAG app.
        print(f"LLM router failed, defaulting to RETRIEVE: {e}")

        return build_response(
            route="RETRIEVE",
            source="FALLBACK",
            confidence=0.0,
            start_time=start_time,
        )

    if decision not in {
        "CHAT",
        "RETRIEVE",
        "FOLLOWUP",
    }:

        decision = (
            "RETRIEVE"
        )

    return build_response(
        route=decision,
        source="LLM",
        confidence=0.90,
        start_time=start_time,
    )


# ==================================================
# PUBLIC API
# ==================================================

def decide_route(
    query: str,
    history: str = "",
):

    rule_result = (
        rule_route(
            query
        )
    )

    if rule_result["route"] in {
        "CHAT",
        "RETRIEVE",
        "FOLLOWUP",
    }:

        return rule_result

    return llm_route(
        query=query,
        history=history,
    )


# ==================================================
# TEST
# ==================================================

if __name__ == "__main__":

    test_queries = [

        "hi",

        "what is lora",

        "how does attention work",

        "tell me more",

        "what about it",

        "metformin mechanism",

        "summarize this paper",

        "explain rag fusion",
    ]

    for query in test_queries:

        result = (
            decide_route(
                query
            )
        )

        print(
            f"\nQuery: {query}"
        )

        print(
            result
        )