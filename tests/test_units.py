"""Fast unit tests (no models, no database)."""

import itertools
import json
from types import SimpleNamespace

import pytest

import evals
import llm
import pipeline
import pricing
from pipeline import PipelineConfig
from tracing import Trace

# ==================================================
# PIPELINE
# ==================================================

DOCS = {f"c{i}": {"chunk_id": f"c{i}", "paper_name": "paper", "page": i, "text": f"chunk {i} text"} for i in range(1, 9)}


def _qdrant_with_collection():
    return SimpleNamespace(collection_exists=lambda name: True)


@pytest.fixture
def fake_retrievers(monkeypatch):
    calls = {"bm25": 0, "dense": 0, "rerank": 0}

    def bm25(query, collection_name, k):
        calls["bm25"] += 1
        order = ["c1", "c2", "c3", "c4", "c5"][:k]
        return {"results": [{"score": 10 - i, "payload": DOCS[c]} for i, c in enumerate(order)], "metrics": {"cache_hit": True}}

    def dense(query, collection_name, k):
        calls["dense"] += 1
        order = ["c3", "c6", "c1", "c7"][:k]
        return {"results": [SimpleNamespace(payload=DOCS[c], score=0.9 - i / 10) for i, c in enumerate(order)], "metrics": {"embedding_ms": 1}}

    def rerank(query, candidates):
        calls["rerank"] += 1
        # Reverse order to make rank movement visible.
        ranked = [(cid, payload, float(i)) for i, (cid, payload) in enumerate(candidates)]
        ranked.sort(key=lambda x: x[2], reverse=True)
        return {"results": ranked, "metrics": {"rerank_ms": 1.0, "candidate_count": len(candidates), "device": "cpu", "model": "fake"}}

    monkeypatch.setattr(pipeline, "get_qdrant_client", _qdrant_with_collection)
    monkeypatch.setattr(pipeline, "bm25_retrieve", bm25)
    monkeypatch.setattr(pipeline, "retrieve", dense)
    monkeypatch.setattr(pipeline, "rerank", rerank)
    return calls


def test_rerank_pool_keeps_single_retriever_hits():
    def item(k):
        return {"key": k}
    bm25 = [item(k) for k in ["a", "b", "c", "t"]]          # "t" only BM25 finds
    dense = [item(k) for k in ["a", "d", "b", "e"]]
    fused = pipeline.rrf_fuse([{**i, "chunk_id": i["key"], "payload": {}, "score": 0, "score_type": "x"} for i in bm25],
                              [{**i, "chunk_id": i["key"], "payload": {}, "score": 0, "score_type": "x"} for i in dense], 60)
    pool = pipeline.rerank_pool(fused, bm25, dense, size=2)
    keys = [p["key"] for p in pool]
    assert keys[:2] == [f["key"] for f in fused[:2]]
    assert len(keys) == len(set(keys)) <= 4
    big = [p["key"] for p in pipeline.rerank_pool(fused, bm25, dense, size=4)]
    assert "t" in big and len(big) == len(set(big))


SUMMARY_ROW = ("SUMMARY RESULTS OF OPERATIONS (In millions) 2023 2022 Percentage Change "
               "Revenue $ 211,915 $ 198,270 7% Operating income 88,523 83,383 6% Net income 72,361 72,738 (1)%")


def test_row_phrases():
    assert pipeline.row_phrases("What was Microsoft's net income for fiscal year 2023?")[-1] == ("net", "income")
    assert ("net", "income") in pipeline.row_phrases("What was Microsoft\u2019s net income?")
    assert pipeline.row_phrases("How many cars did Tesla deliver in 2023?") == [("tesla", "deliver")]
    assert pipeline.row_phrases("What about Azure?") == [("azure",)]


def test_table_row_hits_needs_label_and_figure():
    items = [
        {"key": "prose", "payload": {"text": "an increase in operating income of $3.7 billion and net income of $3.0 billion"}},
        {"key": "years", "payload": {"text": "Net income for fiscal year 2023 grew"}},
        {"key": "row", "payload": {"text": SUMMARY_ROW}},
    ]
    hits = pipeline.table_row_hits("What was Microsoft's net income for fiscal year 2023?", items)
    assert [h["key"] for h in hits] == ["row"]
    assert pipeline.table_row_hits("How many cars did Tesla deliver?", items) == []


def test_second_look_keeps_matching_table_row(monkeypatch):
    docs = {f"p{i}": {"chunk_id": f"p{i}", "text": f"net income prose {i}"} for i in range(6)}
    docs["row"] = {"chunk_id": "row", "text": SUMMARY_ROW}
    bm25_order = ["p0", "p1", "p2", "row", "p3"]
    dense_order = ["p0", "p4", "p5", "p1"]

    monkeypatch.setattr(pipeline, "get_qdrant_client", _qdrant_with_collection)
    monkeypatch.setattr(pipeline, "bm25_retrieve", lambda query, collection_name, k: {
        "results": [{"score": 10 - i, "payload": docs[c]} for i, c in enumerate(bm25_order[:k])], "metrics": {}})
    monkeypatch.setattr(pipeline, "retrieve", lambda query, collection_name, k: {
        "results": [SimpleNamespace(payload=docs[c], score=0.9 - i / 10) for i, c in enumerate(dense_order[:k])], "metrics": {}})

    def rerank(query, candidates):  # the table row always scores last
        ranked = [(cid, payload, 0.01 if cid == "row" else 1 - i / 100) for i, (cid, payload) in enumerate(candidates)]
        ranked.sort(key=lambda x: x[2], reverse=True)
        return {"results": ranked, "metrics": {"rerank_ms": 1.0, "candidate_count": len(candidates), "device": "cpu", "model": "fake"}}
    monkeypatch.setattr(pipeline, "rerank", rerank)

    q = "What was Microsoft's net income for fiscal year 2023?"
    normal = PipelineConfig(final_k=3)
    out = pipeline.run_retrieval(q, "col", normal)
    assert "row" not in [r[0] for r in out["results"]]

    wide = PipelineConfig(final_k=3, rerank={"candidates": 10, "widen_pool": True})
    out = pipeline.run_retrieval(q, "col", wide)
    ids = [r[0] for r in out["results"]]
    assert len(ids) == 3 and ids[-1] == "row"
    assert out["metrics"]["row_matches"] == 1


@pytest.mark.parametrize("bm25,dense,fusion,rerank", list(itertools.product([True, False], repeat=4)))
def test_every_toggle_combination(fake_retrievers, bm25, dense, fusion, rerank):
    spec = {"bm25": {"enabled": bm25, "k": 5}, "dense": {"enabled": dense, "k": 4},
            "fusion": {"enabled": fusion}, "rerank": {"enabled": rerank, "candidates": 6}, "final_k": 3}
    if not bm25 and not dense:
        with pytest.raises(ValueError, match="at least one retriever"):
            PipelineConfig(**spec)
        return
    cfg = PipelineConfig(**spec)
    trace = Trace("q", cfg.model_dump(), {})
    out = pipeline.run_retrieval("q", "col", cfg, trace)

    assert 1 <= len(out["results"]) <= 3
    assert fake_retrievers["bm25"] == int(bm25)
    assert fake_retrievers["dense"] == int(dense)
    assert fake_retrievers["rerank"] == int(rerank)
    ids = [r[0] for r in out["results"]]
    assert len(ids) == len(set(ids)), "results must be de-duplicated"

    stages = {s["name"]: s for s in trace.data["stages"]}
    assert stages["bm25"]["enabled"] is bm25 and stages["dense"]["enabled"] is dense
    assert stages["fusion"]["enabled"] is (bm25 and dense)
    assert stages["rerank"]["enabled"] is rerank
    score_types = {r[3] for r in out["results"]}
    if rerank:
        assert score_types == {"rerank"}
    elif bm25 and dense and fusion:
        assert score_types == {"rrf"}
    if bm25 and dense:
        assert stages["fusion"]["method"] == ("rrf" if fusion else "interleave")
    assert "→" in out["metrics"]["pipeline"] or not (bm25 and dense) and not rerank


def test_rrf_math_and_ranks():
    b = [{"key": k, "chunk_id": k, "payload": DOCS[k], "score": 1, "score_type": "bm25"} for k in ["c1", "c2"]]
    d = [{"key": k, "chunk_id": k, "payload": DOCS[k], "score": 1, "score_type": "cosine"} for k in ["c2", "c3"]]
    fused = pipeline.rrf_fuse(b, d, rrf_k=60)
    assert fused[0]["key"] == "c2"  # in both lists
    assert fused[0]["score"] == pytest.approx(1 / 62 + 1 / 61)
    assert fused[0]["extra"] == {"bm25_rank": 2, "dense_rank": 1}


def test_interleave_dedupes():
    b = [{"key": k, "chunk_id": k, "payload": DOCS[k], "score": 1, "score_type": "bm25"} for k in ["c1", "c2"]]
    d = [{"key": k, "chunk_id": k, "payload": DOCS[k], "score": 1, "score_type": "cosine"} for k in ["c1", "c3"]]
    assert [x["key"] for x in pipeline.interleave(b, d)] == ["c1", "c2", "c3"]


def test_legacy_mapping_and_describe():
    cfg = PipelineConfig.from_legacy(dense_k=7, bm25_k=8, rerank_candidates=9, final_k=4)
    assert (cfg.dense.k, cfg.bm25.k, cfg.rerank.candidates, cfg.final_k) == (7, 8, 9, 4)
    assert cfg.describe() == "BM25 + Dense → RRF → Rerank"
    assert PipelineConfig(dense={"enabled": False}, rerank={"enabled": False}).describe() == "BM25"


# ==================================================
# LLM CONFIG / SECURITY
# ==================================================

def test_server_key_limited_to_allowlist():
    cfg = llm.resolve_llm()
    assert cfg.uses_server_key and cfg.model == "openai/gpt-oss-120b"
    with pytest.raises(llm.LLMError) as e:
        llm.resolve_llm(provider="groq", model="moonshotai/kimi-k2-instruct")
    assert e.value.status == 403
    with pytest.raises(llm.LLMError) as e:
        llm.resolve_llm(provider="openrouter", model="anthropic/claude-x")
    assert e.value.status == 400 and "OpenRouter API key" in e.value.message


def test_user_key_any_model_and_never_public():
    cfg = llm.resolve_llm(provider="openrouter", model="anthropic/claude-x", api_key="sk-or-user-secret-123")
    assert not cfg.uses_server_key
    assert "sk-or-user-secret-123" not in json.dumps(cfg.public())
    assert "sk-or-user-secret-123" not in repr(cfg)


@pytest.mark.parametrize("provider,model,key", [
    ("evil", "m", "k"),
    ("groq", "bad model", "k"),
    ("groq", "m", "key with space"),
    ("groq", "m", "x" * 600),
])
def test_invalid_inputs_rejected(provider, model, key):
    with pytest.raises(llm.LLMError) as e:
        llm.resolve_llm(provider=provider, model=model, api_key=key)
    assert e.value.status == 400


def test_error_mapping_has_no_secrets():
    class Fake(Exception):
        status_code = 401
    cfg = llm.LLMConfig("groq", "m", "gsk_secret_value")
    err = llm.map_error(Fake("Incorrect API key provided: gsk_secret_value"), cfg)
    assert err.status == 401 and "gsk_secret_value" not in err.message
    class Limited(Exception):
        status_code = 429
    assert llm.map_error(Limited(), cfg).retryable


# ==================================================
# PRICING
# ==================================================

def test_pricing_table_override_and_cost():
    p = pricing.get_prices("groq", "llama-3.1-8b-instant")
    assert p["source"] == "groq-table"
    assert pricing.estimate_cost({"prompt_tokens": 1_000_000, "completion_tokens": 1_000_000}, p) == pytest.approx(0.13)
    o = pricing.get_prices("groq", "anything", {"input": 1, "output": 2})
    assert o["source"] == "override"
    assert pricing.estimate_cost({"prompt_tokens": 500_000, "completion_tokens": 250_000}, o) == pytest.approx(1.0)
    assert pricing.get_prices("groq", "unknown-model") is None
    assert pricing.estimate_cost({"prompt_tokens": 10}, None) is None


def test_openrouter_live_prices(fake_llm_server):
    p = pricing.get_prices("openrouter", "anthropic/claude-x")
    assert p == {"input": 3.0, "output": 15.0, "source": "openrouter"}


# ==================================================
# TRACES
# ==================================================

def test_trace_totals_and_no_key():
    t = Trace("q", {"final_k": 3}, llm.LLMConfig("groq", "m", "gsk_secret_value").public())
    t.add_llm_call("router", {"provider": "groq", "model": "m"}, {"prompt_tokens": 10, "completion_tokens": 1, "cost": 0.001}, 5)
    t.add_llm_call("generate", {"provider": "groq", "model": "m"}, {"prompt_tokens": 100, "completion_tokens": 50, "cost": None}, 50, 10)
    usage, cost = t.totals()
    assert usage["total_tokens"] == 161 and cost == 0.001 and usage["cost_partial"]
    t.set_prompt("x" * 100_000)
    out = t.to_json()
    assert "gsk_secret_value" not in out
    assert json.loads(out)["prompt_truncated"] == 100_000


# ==================================================
# EVAL METRICS
# ==================================================

def test_retrieval_metrics():
    retrieved = [{"chunk_id": "a", "paper": "p1"}, {"chunk_id": "b", "paper": "p2"}, {"chunk_id": "c", "paper": "p1"}]
    m = evals.retrieval_metrics(retrieved, ["b", "z"], "P2.pdf", k=3)
    assert m["hit"] == 1 and m["rr"] == 0.5 and m["recall"] == 0.5
    assert m["doc_hit"] == 1 and m["doc_rr"] == 0.5
    miss = evals.retrieval_metrics(retrieved, ["z"], None, k=2)
    assert miss["hit"] == 0 and miss["rr"] == 0 and miss["doc_hit"] is None


def test_citation_metrics():
    assert evals.citation_metrics("a [SOURCE_1] b 【SOURCE_3】", 2) == {"cited": 2, "citation_validity": 0.5}
    assert evals.citation_metrics("no cites", 2)["citation_validity"] is None


def test_judge_json_parsing():
    assert evals._parse_json_object('```json\n{"faithfulness": 1}\n```') == {"faithfulness": 1}
    assert evals._parse_json_object('Sure! {"relevance": 4} hope that helps') == {"relevance": 4}
    assert evals._parse_json_object("nope") is None


def test_aggregate():
    rows = [
        {"metrics": {"hit": 1, "rr": 1, "faithfulness": 1.0}, "latency_ms": 100, "usage": {"prompt_tokens": 10, "completion_tokens": 5}, "cost": 0.01},
        {"metrics": {"hit": 0, "rr": 0, "faithfulness": 0.5}, "latency_ms": 300, "usage": {"prompt_tokens": 10, "completion_tokens": 5}, "cost": 0.02},
        {"error": "boom", "metrics": {}},
    ]
    s = evals.aggregate(rows)
    assert s["completed"] == 2 and s["errors"] == 1
    assert s["hit"] == 0.5 and s["mrr"] == 0.5 and s["faithfulness"] == 0.75
    assert s["latency_p50_ms"] == 200 and s["cost"] == 0.03 and s["prompt_tokens"] == 20


def test_sample_chunks_spreads_across_docs():
    pts = [SimpleNamespace(payload={"paper_name": d, "text": "x" * 300, "chunk_id": f"{d}{i}"}) for d in "ab" for i in range(5)]
    picked = evals.sample_chunks(pts, 4, seed=1)
    assert len(picked) == 4 and {p.payload["paper_name"] for p in picked} == {"a", "b"}
