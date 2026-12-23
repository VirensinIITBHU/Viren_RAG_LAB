"""
pipeline.py

Modular retrieval pipeline. Every stage can be switched on or off:

    query ──► [router] ──► [rewrite] ──► BM25 ─┐
                                          Dense ┴► [RRF fusion | interleave] ──► [rerank] ──► top-k

* At least one retriever (BM25 or dense) must be enabled.
* Fusion applies only when both retrievers are on. With fusion off, the two
  ranked lists are interleaved (b1, d1, b2, d2, ...) and de-duplicated.
* With the reranker off, the top `final_k` of the previous stage are used.
"""

import hashlib
import re
import time
from itertools import zip_longest

from pydantic import BaseModel, Field, model_validator

from reranker import rerank
from retrieve import get_qdrant_client, retrieve
from retrieve_bm25 import bm25_retrieve
from tracing import Trace, candidate

# ==================================================
# CONFIG
# ==================================================


class RetrieverStage(BaseModel):
    enabled: bool = True
    k: int = Field(20, ge=1, le=100)


class FusionStage(BaseModel):
    enabled: bool = True
    rrf_k: int = Field(60, ge=1, le=1000)


class RerankStage(BaseModel):
    enabled: bool = True
    candidates: int = Field(20, ge=1, le=100)
    # Also send each retriever's own top hits that fusion pushed out (see
    # rerank_pool). Off by default; the second look in generate.py turns it on.
    widen_pool: bool = False


class PipelineConfig(BaseModel):
    bm25: RetrieverStage = Field(default_factory=RetrieverStage)
    dense: RetrieverStage = Field(default_factory=RetrieverStage)
    fusion: FusionStage = Field(default_factory=FusionStage)
    rerank: RerankStage = Field(default_factory=RerankStage)
    final_k: int = Field(5, ge=1, le=20)
    rewrite: bool = True
    router: bool = True
    # When the answer is "could not find", search wider and answer again.
    second_look: bool = True

    @model_validator(mode="after")
    def _at_least_one_retriever(self):
        if not self.bm25.enabled and not self.dense.enabled:
            raise ValueError("Enable at least one retriever (BM25 or dense).")
        return self

    @classmethod
    def from_legacy(cls, dense_k=20, bm25_k=20, rerank_candidates=20, final_k=5) -> "PipelineConfig":
        return cls(
            bm25=RetrieverStage(k=bm25_k),
            dense=RetrieverStage(k=dense_k),
            rerank=RerankStage(candidates=rerank_candidates),
            final_k=final_k,
        )

    @property
    def fusion_active(self) -> bool:
        return self.bm25.enabled and self.dense.enabled and self.fusion.enabled

    def describe(self) -> str:
        retrievers = [n for n, s in (("BM25", self.bm25), ("Dense", self.dense)) if s.enabled]
        parts = [" + ".join(retrievers)]
        if len(retrievers) == 2:
            parts.append("RRF" if self.fusion.enabled else "Interleave")
        if self.rerank.enabled:
            parts.append("Rerank")
        return " → ".join(parts)


# ==================================================
# HELPERS
# ==================================================


def _key(chunk_id, payload: dict):
    if chunk_id is not None:
        return chunk_id
    text = (payload or {}).get("text", "")
    return "t:" + hashlib.sha1(text.encode()).hexdigest()[:12]


def _ms(start: float) -> float:
    return round((time.perf_counter() - start) * 1000, 2)


def _to_trace(items: list) -> list:
    return [
        candidate(i, it["chunk_id"], it["payload"], it["score"], it["score_type"], **it.get("extra", {}))
        for i, it in enumerate(items, start=1)
    ]


def rrf_fuse(bm25_items: list, dense_items: list, rrf_k: int) -> list:
    """Reciprocal Rank Fusion: score = Σ 1 / (rrf_k + rank)."""
    fused = {}
    for source, items in (("bm25", bm25_items), ("dense", dense_items)):
        for rank, it in enumerate(items, start=1):
            entry = fused.setdefault(it["key"], {**it, "score": 0.0, "score_type": "rrf", "extra": {}})
            entry["score"] += 1 / (rrf_k + rank)
            entry["extra"][f"{source}_rank"] = rank
    return sorted(fused.values(), key=lambda x: x["score"], reverse=True)


def rerank_pool(combined: list, bm25_items: list, dense_items: list, size: int) -> list:
    """
    The candidates sent to the cross-encoder: the top `size` fused results,
    then each retriever's own top `size` hits that fusion pushed out, taken in
    turn, up to 2 x size in all.

    RRF rewards passages that both retrievers find. A passage only one of them
    finds sinks: a financial table row ("Net income $ 72,361") that BM25 ranks
    17th but the embedding model misses scored below 20 fused results and never
    reached the reranker, so "What was Microsoft's net income?" came back
    "not found". The reranker reads the question and the passage together, so
    it is the right judge for these.
    """
    pool = list(combined[:size])
    seen = {it["key"] for it in pool}
    by_key = {it["key"]: it for it in combined}
    limit = size * 2
    for pair in zip_longest(bm25_items[:size], dense_items[:size]):
        for it in pair:
            if len(pool) >= limit:
                return pool
            if it is not None and it["key"] not in seen and it["key"] in by_key:
                pool.append(by_key[it["key"]])
                seen.add(it["key"])
    return pool


# Words that never start or carry a table-row label on their own.
_ROW_STOP = {
    "a", "an", "and", "are", "as", "at", "be", "by", "did", "do", "does", "for",
    "from", "had", "has", "have", "how", "in", "is", "it", "its", "much", "many",
    "of", "on", "or", "s", "the", "their", "there", "to", "was", "were", "what",
    "when", "which", "who", "why", "with", "fiscal", "year", "years", "fy",
    "quarter", "annual", "report", "reported", "company", "companys",
    "grow", "grew", "change", "changed", "increase", "increased", "decrease",
    "decreased", "about", "also", "give", "me", "please", "show", "tell",
    "that", "this", "these", "those",
}
_ROW_NUMBER = r"[\s:]*\(?\$?\s*\(?(?:\d{1,3}(?:,\d{3})+|\d+\.\d+)"


def row_phrases(query: str) -> list:
    """
    Label phrases a table row could start with: runs of two or three
    consecutive content words from the question ("net income"), longest first.
    Single words are used only when the question has no such run.
    """
    words = re.findall(r"[a-z0-9]+", (query or "").lower().replace("\u2019", "'").replace("'s", ""))
    runs, run = [], []
    for w in words + [""]:
        if w and w not in _ROW_STOP and not w.isdigit():
            run.append(w)
        else:
            if run:
                runs.append(run)
            run = []
    phrases = []
    for n in (3, 2):
        for r in runs:
            for i in range(len(r) - n + 1):
                phrases.append(tuple(r[i:i + n]))
    if not phrases:
        phrases = [(w,) for r in runs for w in r if len(w) > 3]
    return list(dict.fromkeys(phrases))


def table_row_hits(query: str, items: list, limit: int = 3) -> list:
    """
    Passages holding a table row whose label matches the question, followed by
    a figure: "Net income 72,361" for "What was the net income ...?".

    The cross-encoder reads prose well but scores a block of figures low even
    when its row label is the exact phrase asked about, so the second look
    keeps up to `limit` of these. Items keep their earlier order (best
    retrieval rank first) within each phrase length.
    """
    phrases = row_phrases(query)
    if not phrases:
        return []
    patterns = [(len(p), re.compile(r"\b" + r"\s+".join(map(re.escape, p)) + r"\b" + _ROW_NUMBER, re.I))
                for p in phrases]
    scored = []
    for order, it in enumerate(items):
        text = (it.get("payload") or {}).get("text", "")
        best = max((n for n, pat in patterns if pat.search(text)), default=0)
        if best:
            scored.append((-best, order, it))
    scored.sort(key=lambda x: (x[0], x[1]))
    return [it for _, _, it in scored[:limit]]


def interleave(bm25_items: list, dense_items: list) -> list:
    """b1, d1, b2, d2 ... de-duplicated, keeping each item's own score."""
    seen, out = set(), []
    for i in range(max(len(bm25_items), len(dense_items))):
        for source, items in (("bm25", bm25_items), ("dense", dense_items)):
            if i < len(items) and items[i]["key"] not in seen:
                seen.add(items[i]["key"])
                out.append({**items[i], "extra": {f"{source}_rank": i + 1}})
    return out


# ==================================================
# RUN
# ==================================================


def run_retrieval(query: str, collection_name: str, cfg: PipelineConfig, trace: Trace | None = None) -> dict:
    """
    Runs the enabled stages and returns
    {"results": [(chunk_id, payload, score, score_type)], "metrics": {...}}.
    """
    total_start = time.perf_counter()
    metrics = {
        "pipeline": cfg.describe(),
        "dense_k": cfg.dense.k if cfg.dense.enabled else None,
        "bm25_k": cfg.bm25.k if cfg.bm25.enabled else None,
        "rerank_candidates": cfg.rerank.candidates if cfg.rerank.enabled else None,
        "final_k": cfg.final_k,
    }
    bm25_items, dense_items = [], []

    # Qdrant creates the collection on the first upload; before that there is
    # nothing to search.
    if not get_qdrant_client().collection_exists(collection_name):
        metrics["total_ms"] = _ms(total_start)
        return {"results": [], "metrics": metrics}

    # ---------------- BM25 ----------------
    if cfg.bm25.enabled:
        start = time.perf_counter()
        response = bm25_retrieve(query=query, collection_name=collection_name, k=cfg.bm25.k)
        for r in response["results"]:
            payload = r.get("payload") or {}
            cid = payload.get("chunk_id")
            bm25_items.append({"key": _key(cid, payload), "chunk_id": cid, "payload": payload, "score": r["score"], "score_type": "bm25"})
        metrics["bm25_ms"] = _ms(start)
        if trace:
            trace.add_stage("bm25", _to_trace(bm25_items), metrics["bm25_ms"], k=cfg.bm25.k,
                            cache_hit=response.get("metrics", {}).get("cache_hit"))
    elif trace:
        trace.add_stage("bm25", [], None, enabled=False)

    # ---------------- Dense ----------------
    if cfg.dense.enabled:
        start = time.perf_counter()
        response = retrieve(query=query, collection_name=collection_name, k=cfg.dense.k)
        for point in response["results"]:
            payload = point.payload or {}
            cid = payload.get("chunk_id")
            dense_items.append({"key": _key(cid, payload), "chunk_id": cid, "payload": payload, "score": point.score, "score_type": "cosine"})
        metrics["dense_ms"] = _ms(start)
        if trace:
            trace.add_stage("dense", _to_trace(dense_items), metrics["dense_ms"], k=cfg.dense.k,
                            embedding_ms=response.get("metrics", {}).get("embedding_ms"))
    elif trace:
        trace.add_stage("dense", [], None, enabled=False)

    # ---------------- Fusion / combine ----------------
    start = time.perf_counter()
    if cfg.bm25.enabled and cfg.dense.enabled:
        if cfg.fusion.enabled:
            combined = rrf_fuse(bm25_items, dense_items, cfg.fusion.rrf_k)
            method = "rrf"
        else:
            combined = interleave(bm25_items, dense_items)
            method = "interleave"
        metrics["fusion_ms"] = _ms(start)
        if trace:
            trace.add_stage("fusion", _to_trace(combined), metrics["fusion_ms"], method=method,
                            rrf_k=cfg.fusion.rrf_k if method == "rrf" else None)
    else:
        combined = bm25_items or dense_items
        if trace:
            trace.add_stage("fusion", [], None, enabled=False, method="single-retriever")

    # ---------------- Rerank ----------------
    if cfg.rerank.enabled and combined:
        if cfg.rerank.widen_pool:
            pool = rerank_pool(combined, bm25_items, dense_items, cfg.rerank.candidates)
        else:
            pool = combined[: cfg.rerank.candidates]
        prev_rank = {it["key"]: i for i, it in enumerate(combined, start=1)}
        by_key = {it["key"]: it for it in pool}
        response = rerank(query=query, candidates=[(it["key"], it["payload"]) for it in pool])
        reranked = []
        for key, payload, score in response["results"]:
            it = by_key[key]
            reranked.append({**it, "score": score, "score_type": "rerank", "extra": {"prev_rank": prev_rank[key]}})
        rm = response["metrics"]
        metrics.update(rerank_ms=rm["rerank_ms"], candidate_count=rm["candidate_count"], device=rm["device"], model=rm["model"])
        if trace:
            trace.add_stage("rerank", _to_trace(reranked), rm["rerank_ms"], candidates=len(pool),
                            model=rm["model"], device=rm["device"])
        ranked = reranked
    else:
        ranked = combined
        if trace:
            trace.add_stage("rerank", [], None, enabled=False)

    final = ranked[: cfg.final_k]
    if cfg.rerank.enabled and cfg.rerank.widen_pool and combined:
        # Second look only: keep table rows that answer the question by label.
        in_final = {it["key"] for it in final}
        scores = {it["key"]: it for it in ranked}
        rows = [scores.get(it["key"], it) for it in table_row_hits(query, combined)
                if it["key"] not in in_final]
        rows = rows[: cfg.final_k]
        if rows:
            final = ranked[: cfg.final_k - len(rows)] + [
                {**it, "extra": {**it.get("extra", {}), "row_match": True}} for it in rows
            ]
            metrics["row_matches"] = len(rows)
    metrics["total_ms"] = _ms(total_start)
    if trace:
        trace.set_final(_to_trace(final))

    return {
        "results": [(it["chunk_id"] if it["chunk_id"] is not None else it["key"], it["payload"], it["score"], it["score_type"]) for it in final],
        "metrics": metrics,
    }
