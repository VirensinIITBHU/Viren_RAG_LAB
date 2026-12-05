"""
evals.py

Evaluation metrics, LLM-as-judge scoring and synthetic test-set generation.

Retrieval metrics (need an expected chunk and/or document):
    hit@k     1 if any expected item is in the top-k retrieved, else 0
    rr        1 / rank of the first expected item (averaged → MRR)
    recall@k  share of expected chunks found in the top-k

Generation metrics (LLM judge, 0..1):
    faithfulness   are the answer's claims supported by the retrieved context?
    relevance      does the answer address the question?
    correctness    does it agree with the expected answer? (when given)

Citation metric:
    citation_validity  share of cited SOURCE_n numbers that exist
"""

import json
import random
import re
import statistics

from llm import LLMConfig, complete

CITE_RE = re.compile(r"SOURCE[_ ]?(\d+)", re.IGNORECASE)


# ==================================================
# RETRIEVAL METRICS
# ==================================================

def retrieval_metrics(retrieved: list[dict], expected_chunk_ids: list | None, expected_doc: str | None, k: int) -> dict:
    """
    `retrieved` is the ranked list of {"chunk_id", "paper"} actually passed to
    the LLM. Returns chunk- and doc-level hit@k / rr / recall@k (None when
    there is no ground truth of that kind).
    """
    top = retrieved[:k]
    out = {"k": k}

    expected = {str(c) for c in (expected_chunk_ids or []) if c is not None}
    if expected:
        ranks = [i for i, r in enumerate(top, start=1) if str(r.get("chunk_id")) in expected]
        found = {str(r.get("chunk_id")) for r in top} & expected
        out["hit"] = 1.0 if ranks else 0.0
        out["rr"] = 1.0 / ranks[0] if ranks else 0.0
        out["recall"] = len(found) / len(expected)
    else:
        out["hit"] = out["rr"] = out["recall"] = None

    if expected_doc:
        doc = _norm_doc(expected_doc)
        ranks = [i for i, r in enumerate(top, start=1) if _norm_doc(r.get("paper")) == doc]
        out["doc_hit"] = 1.0 if ranks else 0.0
        out["doc_rr"] = 1.0 / ranks[0] if ranks else 0.0
    else:
        out["doc_hit"] = out["doc_rr"] = None
    return out


def _norm_doc(name) -> str:
    name = str(name or "").strip().lower()
    return name[:-4] if name.endswith(".pdf") else name


def citation_metrics(answer: str, n_sources: int) -> dict:
    cited = [int(n) for n in CITE_RE.findall(answer or "")]
    if not cited:
        return {"cited": 0, "citation_validity": None}
    valid = [n for n in cited if 1 <= n <= n_sources]
    return {"cited": len(set(cited)), "citation_validity": len(valid) / len(cited)}


# ==================================================
# LLM JUDGE
# ==================================================

JUDGE_PROMPT = """You are a strict evaluator of a retrieval-augmented QA system.

Score the ANSWER using only the CONTEXT and the rubric. Respond with ONLY a JSON
object, no prose, no code fences:

{{"faithfulness": <0..1, share of the answer's factual claims supported by CONTEXT; 1 if the answer correctly says the info is not in the documents>,
 "relevance": <1..5, how directly the answer addresses the QUESTION>,
 "correctness": <1..5 agreement with EXPECTED ANSWER, or null if none is given>,
 "reason": "<one short sentence>"}}

QUESTION:
{question}

EXPECTED ANSWER:
{expected}

CONTEXT:
{context}

ANSWER:
{answer}
"""


def _parse_json_object(text: str) -> dict | None:
    if not text:
        return None
    text = re.sub(r"^```(?:json)?|```$", "", text.strip(), flags=re.MULTILINE).strip()
    try:
        value = json.loads(text)
        return value if isinstance(value, dict) else None
    except ValueError:
        match = re.search(r"\{.*\}", text, re.DOTALL)
        if match:
            try:
                value = json.loads(match.group(0))
                return value if isinstance(value, dict) else None
            except ValueError:
                return None
    return None


def _num(value, lo, hi):
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    return max(lo, min(hi, v))


def judge_answer(cfg: LLMConfig, question: str, context: str, answer: str, expected: str | None) -> dict:
    """One judge call. Returns normalized 0..1 scores plus usage."""
    prompt = JUDGE_PROMPT.format(
        question=question,
        expected=expected or "(none given)",
        context=(context or "(no context retrieved)")[:24000],
        answer=answer or "(empty answer)",
    )
    result = complete(cfg, [{"role": "user", "content": prompt}], temperature=0, retries=4)
    parsed = _parse_json_object(result.text) or {}
    faith = _num(parsed.get("faithfulness"), 0, 1)
    rel = _num(parsed.get("relevance"), 1, 5)
    corr = _num(parsed.get("correctness"), 1, 5) if expected else None
    return {
        "faithfulness": faith,
        "relevance": (rel - 1) / 4 if rel is not None else None,
        "correctness": (corr - 1) / 4 if corr is not None else None,
        "reason": str(parsed.get("reason") or "")[:400] or None,
        "parsed": bool(parsed),
        "usage": result.usage,
        "ms": result.ms,
    }


# ==================================================
# SYNTHETIC TEST SET
# ==================================================

SYNTH_PROMPT = """You write evaluation questions for a document QA system.

Read the PASSAGE and write ONE specific question that can be answered using
only this passage, plus its short answer. Avoid yes/no questions and avoid
phrases like "according to the passage". Respond with ONLY a JSON object:

{{"question": "...", "answer": "..."}}

PASSAGE (from "{paper}"):
{text}
"""


def sample_chunks(points: list, n: int, min_chars: int = 200, seed: int | None = None) -> list:
    """Picks up to n substantive chunks, spread round-robin across documents."""
    rng = random.Random(seed)
    by_doc = {}
    for p in points:
        payload = p.payload or {}
        if len(payload.get("text") or "") >= min_chars:
            by_doc.setdefault(payload.get("paper_name"), []).append(p)
    for items in by_doc.values():
        rng.shuffle(items)
    picked = []
    docs = list(by_doc)
    rng.shuffle(docs)
    while len(picked) < n and any(by_doc.values()):
        for d in docs:
            if by_doc[d] and len(picked) < n:
                picked.append(by_doc[d].pop())
    return picked


def synthesize_item(cfg: LLMConfig, point) -> tuple[dict | None, dict]:
    """Returns (item or None, usage) for one chunk."""
    payload = point.payload or {}
    result = complete(
        cfg,
        [{"role": "user", "content": SYNTH_PROMPT.format(paper=payload.get("paper_name"), text=payload.get("text", "")[:6000])}],
        temperature=0.4,
        retries=4,
    )
    parsed = _parse_json_object(result.text) or {}
    question = str(parsed.get("question") or "").strip()
    if len(question) < 8:
        return None, result.usage
    return {
        "question": question[:1000],
        "expected_answer": str(parsed.get("answer") or "").strip()[:2000] or None,
        "expected_chunk_ids": [payload.get("chunk_id")] if payload.get("chunk_id") is not None else None,
        "expected_doc": payload.get("paper_name"),
    }, result.usage


# ==================================================
# AGGREGATION
# ==================================================

METRIC_KEYS = ["hit", "rr", "recall", "doc_hit", "doc_rr", "faithfulness", "relevance", "correctness", "citation_validity"]


def _percentile(values: list, pct: float):
    if not values:
        return None
    values = sorted(values)
    idx = (len(values) - 1) * pct
    lo, hi = int(idx), min(int(idx) + 1, len(values) - 1)
    return round(values[lo] + (values[hi] - values[lo]) * (idx - lo), 2)


def aggregate(rows: list[dict]) -> dict:
    """rows: [{"metrics": {...}, "latency_ms", "usage", "cost", "error"}] → summary."""
    ok = [r for r in rows if not r.get("error")]
    summary = {"items": len(rows), "completed": len(ok), "errors": len(rows) - len(ok)}
    for key in METRIC_KEYS:
        vals = [r["metrics"][key] for r in ok if r.get("metrics", {}).get(key) is not None]
        summary[key] = round(statistics.fmean(vals), 4) if vals else None
        summary[f"{key}_n"] = len(vals)
    summary["mrr"] = summary.pop("rr")
    summary["mrr_n"] = summary.pop("rr_n")
    summary["doc_mrr"] = summary.pop("doc_rr")
    summary["doc_mrr_n"] = summary.pop("doc_rr_n")
    lat = [r["latency_ms"] for r in ok if r.get("latency_ms") is not None]
    summary["latency_p50_ms"] = _percentile(lat, 0.5)
    summary["latency_p95_ms"] = _percentile(lat, 0.95)
    summary["prompt_tokens"] = sum((r.get("usage") or {}).get("prompt_tokens", 0) for r in ok)
    summary["completion_tokens"] = sum((r.get("usage") or {}).get("completion_tokens", 0) for r in ok)
    costs = [r.get("cost") for r in ok if r.get("cost") is not None]
    summary["cost"] = round(sum(costs), 6) if costs else None
    judge_costs = [r.get("judge_cost") for r in ok if r.get("judge_cost") is not None]
    summary["judge_cost"] = round(sum(judge_costs), 6) if judge_costs else None
    return summary
