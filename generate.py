"""
generate.py

Production Generation Service

Features
--------
✓ Source Grounded Answers
✓ Citation Aware
✓ Modular Retrieval Pipeline (every stage can be switched on/off)
✓ Follow-Up Handling / Query Rewriting
✓ Plug-and-play LLM (Groq / OpenRouter, bring your own key)
✓ Token usage + estimated cost per answer
✓ Full pipeline traces
✓ FastAPI Ready
"""

import re
import time

from dotenv import load_dotenv

from llm import LLMConfig, LLMError, complete, default_llm
from llm import stream as llm_stream
from pipeline import PipelineConfig, run_retrieval
from router import decide_route
from tracing import Trace

load_dotenv()


# ==================================================
# HISTORY HELPERS
# ==================================================

HISTORY_TURNS = 4          # messages of history shown to the answer model
HISTORY_MSG_CHARS = 400    # each message is cut to this length


def _clip(text: str, limit: int) -> str:
    text = " ".join((text or "").split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def format_history(
    chat_history,
):
    """
    A short view of the recent conversation for the answer prompt. Long
    histories (several full answers about another document) made the model
    answer "I could not find this" even when the right source was ranked
    first, so only the last few messages go in, each clipped.
    """

    if not chat_history:

        return (
            "No previous conversation."
        )

    return "\n".join(

        f"{msg['role']}: "
        f"{_clip(msg['content'], HISTORY_MSG_CHARS)}"

        for msg in chat_history[-HISTORY_TURNS:]
    )


def format_user_history(
    chat_history,
):
    """The user's recent questions plus the last answer, for the rewriter."""

    users = [m["content"] for m in chat_history if m["role"] == "user"][-4:]
    lines = [f"user: {_clip(q, 300)}" for q in users]
    last_answer = next((m["content"] for m in reversed(chat_history) if m["role"] == "assistant"), "")
    if last_answer:
        lines.append(f"assistant: {_clip(last_answer, 300)}")
    return "\n".join(lines)


# ==================================================
# QUERY REWRITE
# ==================================================

AMBIGUOUS_WORDS = {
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

# Openers that lean on the previous turn: "and what about gaming?",
# "how about Apple?", "also the margins", "same for 2022".
FOLLOWUP_OPENERS = re.compile(
    r"^(and|also|but|so|then|plus|or)\b|\b(what|how) about\b|\bsame (for|with)\b|\bwhat else\b|\bcompared? (to|with) (that|those|it)\b"
)


def looks_like_followup(query: str) -> bool:
    """True when a query probably needs the conversation to make sense."""
    q = query.lower().strip()
    tokens = re.findall(r"[a-z0-9']+", q)  # "it?" -> "it"
    if any(t in AMBIGUOUS_WORDS for t in tokens):
        return True
    if FOLLOWUP_OPENERS.search(q):
        return True
    return len(tokens) <= 3  # "and gaming?", "why?", "the margins"


REWRITE_PROMPT = """
Rewrite the user's latest query
into a standalone question that can
be understood without the conversation.
Keep names, companies, products and
years from the conversation that the
latest query depends on.

Conversation History:
{history}

Latest Query:
{query}

Return only the rewritten query.
"""


def rewrite_query(
    query: str,
    chat_history: list,
    llm: LLMConfig | None = None,
    trace: Trace | None = None,
    force: bool = False,
):
    """Turns a follow-up ("what about it?") into a standalone question."""

    def done(result, skipped=None, ms=None):
        if trace is not None:
            trace.set_rewrite(query, result, ms=ms, skipped=skipped)
        return result

    if not chat_history:
        return done(query, skipped="no history")

    # The router may already have called it a follow-up; otherwise check
    # the wording. (The old check split on spaces, so "it?" never matched.)
    if not force and not looks_like_followup(query):
        return done(query, skipped="not a follow-up")

    prompt = REWRITE_PROMPT.format(
        history=format_user_history(chat_history),
        query=query,
    )

    try:
        cfg = llm or default_llm()
        result = complete(cfg, [{"role": "user", "content": prompt}], temperature=0)
        if trace is not None:
            trace.add_llm_call("rewrite", cfg.public(), result.usage, result.ms)
        rewritten = (result.text or "").strip().strip('"').strip() or query
        return done(rewritten, ms=result.ms)
    except (LLMError, Exception):  # noqa: BLE001 - rewriting is best effort
        return done(query, skipped="rewrite failed")


# ==================================================
# CONTEXT BUILDER
# ==================================================

def build_context(
    retrieval_results,
):
    """
    Accepts (chunk_id, payload, score) or (chunk_id, payload, score, score_type)
    tuples. Returns (context_text, sources_for_frontend).
    """

    context_blocks = []
    source_mapping = []

    for idx, result in enumerate(retrieval_results, start=1):

        chunk_id, payload, score = result[0], result[1], result[2]
        score_type = result[3] if len(result) > 3 else "rerank"

        source_id = f"SOURCE_{idx}"
        paper_name = payload.get("paper_name", "Unknown")
        raw_page = payload.get("page")
        if raw_page is None:
            raw_page = payload.get("page_number", "?")

        # Pages are zero-indexed in the PDF loader.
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

        source_mapping.append({
            "source_id": source_id,
            "paper_name": paper_name,
            "chunk_id": chunk_id,
            "page": page,
            "score": round(float(score), 4),
            "score_type": score_type,
            "content": text,
        })

    return (
        "\n\n-----------------------------\n\n".join(context_blocks),
        source_mapping,
    )


# ==================================================
# RAG PROMPT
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

5. The conversation is only there to
   show what the question refers to.
   Answer the question from the sources,
   even if the earlier conversation was
   about a different document, company
   or topic.

Conversation:
{history}

Sources:
{context}

Question:
{query}

Answer:
"""


REFUSAL = "I could not find this information in the uploaded documents."


def _letters(text: str) -> str:
    return re.sub(r"[^a-z ]", "", " ".join((text or "").lower().split())).strip()


_REFUSAL_LETTERS = _letters(REFUSAL)


def is_refusal(text: str) -> bool:
    """True when the whole answer is the 'could not find' sentence."""
    return _letters(text) == _REFUSAL_LETTERS


def may_become_refusal(text: str) -> bool:
    """True while the streamed text so far could still turn into the refusal."""
    return _REFUSAL_LETTERS.startswith(_letters(text))


def second_look_config(cfg: PipelineConfig) -> PipelineConfig:
    """
    A wider search for the second look: more candidates from each retriever,
    each retriever's own top hits sent to the reranker, and three times as many
    passages to the model. Chunks are small (about 128 tokens), so 15 passages
    are still a short prompt.
    """
    return cfg.model_copy(update={
        "bm25": cfg.bm25.model_copy(update={"k": min(100, max(cfg.bm25.k * 2, 50))}),
        "dense": cfg.dense.model_copy(update={"k": min(100, max(cfg.dense.k * 2, 50))}),
        "rerank": cfg.rerank.model_copy(update={
            "candidates": min(100, max(cfg.rerank.candidates * 2, 40)),
            "widen_pool": True,
        }),
        "final_k": min(20, max(cfg.final_k * 3, 15)),
    })


def build_rag_prompt(
    query: str,
    history: str,
    retrieval_results,
):

    context, source_mapping = build_context(retrieval_results)

    prompt = RAG_PROMPT.format(
        history=history,
        context=context,
        query=query,
    )

    return prompt, source_mapping


# ==================================================
# STREAMING ENTRYPOINT
# ==================================================

def generate_answer_stream(

    query: str,

    collection_name: str,

    chat_history: list = None,

    dense_k: int = 20,

    bm25_k: int = 20,

    rerank_candidates: int = 20,

    final_k: int = 5,

    llm: LLMConfig | None = None,

    pipeline: PipelineConfig | None = None,

    trace: Trace | None = None,
):
    """
    Runs the pipeline and yields events as it goes:

    {"type": "stage", "stage": "routing" | "retrieving" | "generating"}
    {"type": "meta", "route", "sources", "retrieval_metrics", "routing_metrics", "llm", "pipeline"}
    {"type": "delta", "text": "..."}            (many)
    {"type": "done", "answer", "retrieval_metrics", "usage", "cost", "trace"}

    `trace` (a tracing.Trace) is filled in along the way and returned in "done".
    """

    if chat_history is None:
        chat_history = []

    llm = llm or default_llm()
    pipeline = pipeline or PipelineConfig.from_legacy(dense_k, bm25_k, rerank_candidates, final_k)
    trace = trace or Trace(query, pipeline.model_dump(), llm.public())

    history = format_history(chat_history)

    # ---------------- Routing ----------------
    yield {"type": "stage", "stage": "routing"}

    if pipeline.router:
        route_result = decide_route(query=query, history=history, llm=llm, trace=trace)
    else:
        route_result = {"route": "RETRIEVE", "source": "DISABLED", "confidence": 1.0, "latency_ms": 0.0}
    trace.set_router(route_result)
    route = route_result["route"]

    # ---------------- Retrieval ----------------
    if route == "CHAT":
        prompt = query
        temperature = 0.3
        sources = []
        retrieval_metrics = {}
    else:
        yield {"type": "stage", "stage": "retrieving"}

        if pipeline.rewrite:
            standalone_query = rewrite_query(
                query, chat_history, llm=llm, trace=trace, force=route == "FOLLOWUP",
            )
        else:
            standalone_query = query
            trace.set_rewrite(query, query, skipped="disabled")

        retrieval_response = run_retrieval(standalone_query, collection_name, pipeline, trace)
        retrieval_metrics = retrieval_response["metrics"]

        # Ask the answer model the standalone question when the rewriter made
        # one, so "and what about gaming?" arrives as a full question.
        question = query if standalone_query == query else f"{standalone_query}\n(The user asked: {query})"
        prompt, sources = build_rag_prompt(question, history, retrieval_response["results"])
        temperature = 0

    trace.set_prompt(prompt)

    yield {
        "type": "meta",
        "route": route,
        "sources": sources,
        "retrieval_metrics": retrieval_metrics,
        "routing_metrics": route_result,
        "llm": llm.public(),
        "pipeline": pipeline.describe(),
    }

    # ---------------- Generation ----------------
    yield {"type": "stage", "stage": "generating"}

    # While the answer could still turn out to be only the "could not find"
    # sentence, hold its text back; any other answer streams as before.
    look_again = route != "CHAT" and pipeline.second_look and pipeline.rerank.enabled
    parts, held = [], []
    usage = None
    timing = {}

    for kind, value in llm_stream(llm, [{"role": "user", "content": prompt}], temperature):
        if kind == "delta":
            parts.append(value)
            if look_again and held is not None and may_become_refusal("".join(parts)):
                held.append(value)
                continue
            if held:
                yield {"type": "delta", "text": "".join(held)}
            held = None
            yield {"type": "delta", "text": value}
        elif kind == "usage":
            usage = value
        elif kind == "timing":
            timing = value

    trace.add_llm_call("generate", llm.public(), usage, timing.get("ms"), timing.get("ttft_ms"))

    # ---------------- Second look ----------------
    # The first passages did not hold the answer. Search wider and ask again
    # with three times as many passages before telling the user "not found".
    if look_again and held is not None and is_refusal("".join(parts)):
        yield {"type": "stage", "stage": "retrieving"}
        wide = second_look_config(pipeline)
        trace.data["second_look"] = {
            "reason": "first answer was 'not found'",
            "first_answer": "".join(parts),
            "first_sources": [s_["chunk_id"] for s_ in sources],
            "pipeline": wide.model_dump(),
        }
        trace.data["stages"] = []  # the trace shows the search the answer used
        retrieval_response = run_retrieval(standalone_query, collection_name, wide, trace)
        retrieval_metrics = retrieval_response["metrics"]
        prompt, sources = build_rag_prompt(question, history, retrieval_response["results"])
        trace.set_prompt(prompt)
        yield {
            "type": "meta",
            "route": route,
            "sources": sources,
            "retrieval_metrics": retrieval_metrics,
            "routing_metrics": route_result,
            "llm": llm.public(),
            "pipeline": pipeline.describe() + " → second look",
        }
        yield {"type": "stage", "stage": "generating"}
        parts, usage, timing = [], None, {}
        for kind, value in llm_stream(llm, [{"role": "user", "content": prompt}], temperature):
            if kind == "delta":
                parts.append(value)
                yield {"type": "delta", "text": value}
            elif kind == "usage":
                usage = value
            elif kind == "timing":
                timing = value
        trace.add_llm_call("generate_second_look", llm.public(), usage, timing.get("ms"), timing.get("ttft_ms"))
    elif held:
        yield {"type": "delta", "text": "".join(held)}

    if route != "CHAT":
        retrieval_metrics["llm_ms"] = timing.get("ms")
        retrieval_metrics["ttft_ms"] = timing.get("ttft_ms")
        retrieval_metrics["total_ms"] = round(
            (retrieval_metrics.get("total_ms") or 0) + (timing.get("ms") or 0), 2
        )

    total_usage, cost = trace.totals()

    yield {
        "type": "done",
        "answer": "".join(parts),
        "retrieval_metrics": retrieval_metrics,
        "usage": total_usage,
        "cost": cost,
        "trace": trace,
    }


# ==================================================
# NON-STREAMING ENTRYPOINT
# ==================================================

def generate_answer(

    query: str,

    collection_name: str,

    chat_history: list = None,

    dense_k: int = 20,

    bm25_k: int = 20,

    rerank_candidates: int = 20,

    final_k: int = 5,

    llm: LLMConfig | None = None,

    pipeline: PipelineConfig | None = None,
):
    """Same pipeline as the stream, collected into one response."""

    result = {"sources": [], "retrieval_metrics": {}, "routing_metrics": {}, "route": None}
    start = time.perf_counter()

    for event in generate_answer_stream(
        query=query,
        collection_name=collection_name,
        chat_history=chat_history,
        dense_k=dense_k,
        bm25_k=bm25_k,
        rerank_candidates=rerank_candidates,
        final_k=final_k,
        llm=llm,
        pipeline=pipeline,
    ):
        if event["type"] == "meta":
            result.update(
                route=event["route"],
                sources=event["sources"],
                routing_metrics=event["routing_metrics"],
                llm=event["llm"],
                pipeline=event["pipeline"],
            )
        elif event["type"] == "done":
            result.update(
                answer=event["answer"],
                retrieval_metrics=event["retrieval_metrics"],
                usage=event["usage"],
                cost=event["cost"],
                trace=event["trace"],
            )

    result["elapsed_ms"] = round((time.perf_counter() - start) * 1000, 2)
    return result


# ==================================================
# TEST
# ==================================================

if __name__ == "__main__":

    response = generate_answer(
        query="What is Attention Is All You Need?",
        collection_name="research_papers",
    )

    print(response["answer"])
    print(response["sources"])
    print(response["retrieval_metrics"])
    print(response["usage"], response["cost"])
