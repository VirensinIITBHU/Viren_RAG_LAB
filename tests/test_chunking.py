"""
Chunking strategies and metrics.

Unit tests use the real embedding tokenizer (no model weights) and a small
deterministic embedder for the semantic strategy. Integration tests exercise
the preview/upload/documents endpoints end to end.
"""

import hashlib
import json

import numpy as np
import pytest

import chunking as C

TEXT_PAGES = [
    (0, "Retrieval-augmented generation grounds answers in documents. It retrieves passages first. "
        "Then a generator writes the answer.\n\nDense retrieval embeds the query and passages. "
        "BM25 matches exact keywords and rare terms."),
    (1, "LoRA freezes the pretrained weights. It trains small low-rank matrices instead. "
        "The matrices can be merged after training.\n\nQuantization reduces memory further. "
        "QLoRA combines both ideas for efficient fine-tuning. " * 3),
]


@pytest.fixture(scope="module")
def tok():
    try:
        from transformers import AutoTokenizer
        return AutoTokenizer.from_pretrained("BAAI/bge-small-en-v1.5")
    except Exception as e:  # noqa: BLE001
        pytest.skip(f"tokenizer not cached: {e}")


def fake_embedder(texts):
    """Bag-of-words hashing vectors: similar wording -> similar vectors."""
    out = []
    for t in texts:
        v = np.zeros(64, dtype=np.float32)
        for w in t.lower().split():
            v[int(hashlib.md5(w.strip(".,").encode()).hexdigest(), 16) % 64] += 1
        out.append(v + 1e-3)
    return np.stack(out)


@pytest.fixture()
def doc():
    return C.build_source_doc("paper", TEXT_PAGES)


@pytest.mark.parametrize("strategy", list(C.STRATEGIES))
def test_every_strategy_covers_text_and_respects_size(strategy, doc, tok):
    cfg = C.ChunkingConfig(strategy=strategy, chunk_size=48, chunk_overlap=8, min_chunk_tokens=8)
    chunks = C.chunk_document(doc, cfg, tok, embedder=fake_embedder)
    assert chunks
    for c in chunks:
        assert doc.text[c.start:c.end] == c.text
        assert c.text == c.text.strip()
        assert c.paper_name == "paper"
        assert c.page in (0, 1)
        # merging small tails may exceed the size by at most min_chunk_tokens
        assert c.tokens <= cfg.chunk_size + cfg.min_chunk_tokens + 2
    m = C.chunk_metrics([doc], chunks, cfg, tok)
    assert m["coverage_pct"] >= 99.0
    assert sum(m["histogram"]["counts"]) == m["chunks"] == len(chunks)
    assert m["strategy"] == strategy


def test_fixed_windows_overlap_exactly(doc, tok):
    cfg = C.ChunkingConfig(strategy="fixed", chunk_size=40, chunk_overlap=10)
    chunks = C.chunk_document(doc, cfg, tok)
    assert len(chunks) > 2
    assert all(c.tokens <= 40 for c in chunks)
    # consecutive windows share text
    assert all(b.start < a.end for a, b in zip(chunks, chunks[1:]))
    m = C.chunk_metrics([doc], chunks, cfg, tok)
    assert m["duplication"] > 1.1 and m["avg_overlap_chars"] > 0


def test_sentence_and_paragraph_keep_boundaries(doc, tok):
    for strategy in ("sentence", "paragraph"):
        cfg = C.ChunkingConfig(strategy=strategy, chunk_size=64, chunk_overlap=0, min_chunk_tokens=0)
        chunks = C.chunk_document(doc, cfg, tok)
        m = C.chunk_metrics([doc], chunks, cfg, tok)
        assert m["clean_start_pct"] == 100.0, strategy
        assert m["clean_end_pct"] == 100.0, strategy


def test_page_strategy_one_chunk_per_short_page(doc, tok):
    chunks = C.chunk_document(doc, C.ChunkingConfig(strategy="page", chunk_size=512, chunk_overlap=0), tok)
    assert [c.page for c in chunks] == [0, 1]


def test_chunks_can_cross_pages_and_record_start_page(tok):
    d = C.build_source_doc("x", [(0, "Alpha sentence one."), (1, "Beta sentence two.")])
    chunks = C.chunk_document(d, C.ChunkingConfig(strategy="sentence", chunk_size=64, chunk_overlap=0, min_chunk_tokens=0), tok)
    assert len(chunks) == 1 and chunks[0].page == 0 and "Beta" in chunks[0].text
    assert d.page_at(d.text.index("Beta")) == 1


def test_metrics_flag_chunks_over_embedding_limit(tok):
    long_text = "word " * 1500
    d = C.build_source_doc("big", [(0, long_text)])
    cfg = C.ChunkingConfig(strategy="page", chunk_size=1024, chunk_overlap=0)
    chunks = C.chunk_document(d, cfg, tok)
    m = C.chunk_metrics([d], chunks, cfg, tok)
    assert m["over_limit_pct"] > 0
    assert m["tokens"]["max"] <= 1024


def test_semantic_metrics(doc, tok):
    cfg = C.ChunkingConfig(strategy="sentence", chunk_size=48, chunk_overlap=0)
    chunks = C.chunk_document(doc, cfg, tok)
    m = C.chunk_metrics([doc], chunks, cfg, tok, embedder=fake_embedder, semantic=True)
    sem = m["semantic"]
    assert -1 <= sem["adjacent_similarity"] <= 1
    assert sem["sampled"] == len(chunks) and sem["estimated_embed_s"] >= 0


def test_empty_document_yields_no_chunks(tok):
    d = C.build_source_doc("empty", [(0, "   "), (1, "")])
    assert C.chunk_document(d, C.DEFAULT_CHUNKING, tok) == []


@pytest.mark.parametrize("bad", [
    {"chunk_size": 64, "chunk_overlap": 40},
    {"chunk_size": 64, "min_chunk_tokens": 64},
    {"chunk_size": 8},
    {"strategy": "magic"},
])
def test_invalid_configs_rejected(bad):
    with pytest.raises(ValueError):
        C.ChunkingConfig(**bad)


def test_describe_and_storage_summary(doc, tok):
    cfg = C.ChunkingConfig(strategy="semantic", chunk_size=96, breakpoint_percentile=85)
    assert C.ChunkingConfig().describe() == "Recursive · 128 tok · 20 overlap"
    assert cfg.describe() == "Semantic · 96 tok · p85"
    m = C.chunk_metrics([doc], C.chunk_document(doc, C.DEFAULT_CHUNKING, tok), C.DEFAULT_CHUNKING, tok)
    s = C.summarize_for_storage(m)
    assert set(s["tokens"]) == {"mean", "median", "p95", "min", "max"}
    json.dumps(s)


# ==================================================
# API (integration)
# ==================================================

ALICE = {"X-Test-User": "alice"}
BOB = {"X-Test-User": "bob"}


@pytest.fixture(scope="module")
def pdf(tmp_path_factory):
    from test_integration import make_pdf

    d = tmp_path_factory.mktemp("chunkpdfs")
    return make_pdf(d / "notes.pdf", [
        "Hybrid retrieval combines BM25 with dense search. Reciprocal rank fusion merges the lists. " * 5,
        "A cross-encoder reranker scores query and passage together. It is slower but more precise. " * 5,
    ])


@pytest.mark.integration
def test_preview_all_strategies(client, pdf):
    configs = [{"strategy": s, "chunk_size": 64, "chunk_overlap": 8} for s in C.STRATEGIES]
    r = client.post("/chunking/preview", headers=ALICE,
                    files=[("files", ("notes.pdf", open(pdf, "rb"), "application/pdf"))],
                    data={"configs": json.dumps(configs), "semantic_metrics": "true"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert [x["config"]["strategy"] for x in body["results"]] == list(C.STRATEGIES)
    for res in body["results"]:
        m = res["metrics"]
        assert m["chunks"] > 0 and m["pages"] == 2 and m["coverage_pct"] >= 99
        assert m["semantic"]["cohesion"] is not None
        assert res["samples"] and res["samples"][0]["page"] == 1


@pytest.mark.integration
def test_preview_rejects_bad_input(client, pdf):
    f = lambda: [("files", ("notes.pdf", open(pdf, "rb"), "application/pdf"))]  # noqa: E731
    r = client.post("/chunking/preview", headers=ALICE, files=f(), data={"configs": json.dumps({"chunk_size": 64, "chunk_overlap": 60})})
    assert r.status_code == 422 and "Overlap" in r.json()["detail"]
    r = client.post("/chunking/preview", headers=ALICE, files=[("files", ("a.txt", b"hello", "text/plain"))], data={"configs": "{}"})
    assert r.status_code == 422


@pytest.mark.integration
def test_upload_with_chunking_is_recorded(client, pdf):
    assert client.post("/collections", json={"name": "chunky"}, headers=ALICE).status_code == 200
    cfg = {"strategy": "sentence", "chunk_size": 64, "chunk_overlap": 0, "min_chunk_tokens": 8, "breakpoint_percentile": 90}
    r = client.post("/collections/chunky/add", headers=ALICE,
                    files=[("files", ("notes.pdf", open(pdf, "rb"), "application/pdf"))],
                    data={"chunking": json.dumps(cfg)})
    assert r.status_code == 200, r.text
    assert r.json()["embedding"]["chunking"]["strategy"] == "sentence"

    docs = client.get("/collections/chunky/documents", headers=ALICE).json()["documents"]
    assert len(docs) == 1 and docs[0]["chunking"] == cfg
    assert docs[0]["chunk_metrics"]["clean_start_pct"] == 100.0
    assert docs[0]["chunk_count"] == docs[0]["chunk_metrics"]["chunks"]

    chunks = client.get("/collections/chunky/documents/notes.pdf/chunks", headers=ALICE).json()["chunks"]
    assert chunks and all(c["strategy"] == "sentence" and c["tokens"] <= 72 for c in chunks)

    assert client.get("/collections/chunky/documents", headers=BOB).status_code == 404
    bad = client.post("/collections/chunky/add", headers=ALICE,
                      files=[("files", ("other.pdf", open(pdf, "rb"), "application/pdf"))],
                      data={"chunking": json.dumps({"strategy": "nope"})})
    assert bad.status_code == 422

    assert client.delete("/collections/chunky", headers=ALICE).status_code == 200
    from database import DocumentChunking, SessionLocal
    db = SessionLocal()
    try:
        assert db.query(DocumentChunking).count() == len([
            d for d in client.get("/collections/papers/documents", headers=ALICE).json().get("documents", [])
            if d["chunking"]
        ])
    finally:
        db.close()


@pytest.mark.integration
def test_default_upload_records_default_chunking(client, pdf):
    assert client.post("/collections", json={"name": "plain"}, headers=ALICE).status_code == 200
    r = client.post("/collections/plain/add", headers=ALICE,
                    files=[("files", ("notes.pdf", open(pdf, "rb"), "application/pdf"))])
    assert r.status_code == 200
    docs = client.get("/collections/plain/documents", headers=ALICE).json()["documents"]
    assert docs[0]["chunking"]["strategy"] == "recursive" and docs[0]["chunking"]["chunk_size"] == 128
    client.delete("/collections/plain", headers=ALICE)
