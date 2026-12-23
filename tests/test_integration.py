"""
End-to-end API tests: real CPU models, local Qdrant, the configured database
(SQLite by default, Postgres via TEST_DATABASE_URL) and a fake LLM provider.
"""

import json
import time

import pytest

pytestmark = pytest.mark.integration

USER_KEY = "sk-or-v1-user-secret-key-abc123"
ALICE = {"X-Test-User": "alice"}
BOB = {"X-Test-User": "bob"}


def make_pdf(path, pages):
    import pymupdf

    doc = pymupdf.open()
    for text in pages:
        page = doc.new_page()
        page.insert_textbox(pymupdf.Rect(50, 50, 550, 800), text, fontsize=11)
    doc.save(path)
    return path


def stream_chat(client, session_id, query, headers=None, **body):
    events = []
    with client.stream("POST", "/chat/stream", json={"session_id": session_id, "query": query, **body},
                       headers={**ALICE, **(headers or {})}) as r:
        assert r.status_code == 200, r.read()
        for line in r.iter_lines():
            if line:
                events.append(json.loads(line))
    return events


@pytest.fixture(scope="module")
def collection(client, tmp_path_factory):
    d = tmp_path_factory.mktemp("pdfs")
    make_pdf(d / "lora.pdf", [
        "LoRA (Low-Rank Adaptation) freezes the pretrained model weights and injects trainable rank "
        "decomposition matrices into each Transformer layer, reducing trainable parameters greatly. " * 4,
        "QLoRA quantizes the frozen base model to 4-bit NormalFloat and trains LoRA adapters on top. " * 4,
    ])
    make_pdf(d / "attention.pdf", [
        "The Transformer relies entirely on self-attention instead of recurrence. Multi-head attention "
        "lets the model attend to information from different representation subspaces. " * 4,
    ])
    r = client.post("/collections", json={"name": "papers"}, headers=ALICE)
    assert r.status_code == 200, r.text
    files = [("files", (n, open(d / n, "rb"), "application/pdf")) for n in ("lora.pdf", "attention.pdf")]
    r = client.post("/collections/papers/add", files=files, headers=ALICE)
    assert r.status_code == 200 and len(r.json()["new_files"]) == 2, r.text
    sid = client.post("/sessions", json={"collection_name": "papers"}, headers=ALICE).json()["session_id"]
    return {"name": "papers", "session_id": sid}


# ==================================================
# CHAT, TRACES, PIPELINE
# ==================================================

def test_stream_chat_returns_trace_usage_cost(client, collection):
    events = stream_chat(client, collection["session_id"], "what is lora")
    kinds = [e["type"] for e in events]
    assert kinds[0] == "start" and kinds[-1] == "done" and "delta" in kinds
    meta = next(e for e in events if e["type"] == "meta")
    assert meta["llm"]["provider"] == "groq" and meta["llm"]["key"] == "server"
    assert meta["pipeline"] == "BM25 + Dense → RRF → Rerank"
    done = events[-1]
    assert done["message_id"] and done["usage"]["total_tokens"] > 0
    assert done["cost"] is not None and done["cost"] > 0  # gpt-oss-120b is in the Groq price table
    stages = {s["name"]: s for s in done["trace"]["stages"]}
    assert set(stages) == {"bm25", "dense", "fusion", "rerank"}
    assert stages["rerank"]["items"] and "prev_rank" in stages["rerank"]["items"][0]
    assert stages["fusion"]["items"][0].get("bm25_rank") or stages["fusion"]["items"][0].get("dense_rank")
    assert done["trace"]["prompt"] and done["trace"]["final"]

    # Saved and reloadable; other users can't see it.
    r = client.get(f"/traces/{done['message_id']}", headers=ALICE)
    assert r.status_code == 200 and r.json()["stages"]
    assert client.get(f"/traces/{done['message_id']}", headers=BOB).status_code == 404
    hist = client.get(f"/history/{collection['session_id']}", headers=ALICE).json()["messages"]
    assert hist[-1]["id"] == done["message_id"] and hist[-1]["has_trace"]


@pytest.mark.parametrize("pipeline_cfg,expected_stages,score_type", [
    ({"dense": {"enabled": False}}, {"bm25": True, "dense": False, "fusion": False, "rerank": True}, "rerank"),
    ({"bm25": {"enabled": False}, "rerank": {"enabled": False}}, {"bm25": False, "dense": True, "fusion": False, "rerank": False}, "cosine"),
    ({"fusion": {"enabled": False}, "rerank": {"enabled": False}}, {"bm25": True, "dense": True, "fusion": True, "rerank": False}, None),
    ({"rerank": {"enabled": False}, "router": False, "rewrite": False}, {"bm25": True, "dense": True, "fusion": True, "rerank": False}, "rrf"),
])
def test_pipeline_presets(client, collection, pipeline_cfg, expected_stages, score_type):
    r = client.post("/chat", json={"session_id": collection["session_id"], "query": "how does attention work", "pipeline": pipeline_cfg}, headers=ALICE)
    assert r.status_code == 200, r.text
    body = r.json()
    stages = {s["name"]: s["enabled"] for s in body["trace"]["stages"]}
    assert stages == expected_stages
    if score_type:
        assert {s["score_type"] for s in body["sources"]} == {score_type}
    if pipeline_cfg.get("router") is False:
        assert body["trace"]["router"]["source"] == "DISABLED"
        assert body["trace"]["rewrite"]["skipped"] == "disabled"


def test_invalid_pipeline_rejected(client, collection):
    r = client.post("/chat", json={"session_id": collection["session_id"], "query": "x",
                                   "pipeline": {"bm25": {"enabled": False}, "dense": {"enabled": False}}}, headers=ALICE)
    assert r.status_code == 422 and "at least one retriever" in r.text


# ==================================================
# PLUG-AND-PLAY MODELS
# ==================================================

def test_bring_your_own_openrouter_key(client, collection, fake_llm_server):
    fake_llm_server.REQUESTS.clear()
    r = client.post("/chat", json={"session_id": collection["session_id"], "query": "what is lora",
                                   "llm": {"provider": "openrouter", "model": "anthropic/claude-x"}},
                    headers={**ALICE, "X-LLM-Api-Key": USER_KEY})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["llm"] == {"provider": "openrouter", "provider_label": "OpenRouter", "model": "anthropic/claude-x", "key": "user"}
    calls = [q for q in fake_llm_server.REQUESTS if q["path"].startswith("/openrouter/chat")]
    assert calls and all(q["auth"] == f"Bearer {USER_KEY}" for q in calls)
    assert calls[0]["headers"].get("x-title") == "VirenRAGLab"
    gen = next(c for c in body["trace"]["llm_calls"] if c["kind"] == "generate")
    assert gen["price_source"] == "openrouter" and gen["cost"] > 0


def test_server_key_allowlist_and_bad_keys(client, collection):
    r = client.post("/chat", json={"session_id": collection["session_id"], "query": "x", "llm": {"provider": "groq", "model": "moonshotai/kimi-k2-instruct"}}, headers=ALICE)
    assert r.status_code == 403 and "Add your own Groq API key" in r.json()["detail"]
    r = client.post("/chat", json={"session_id": collection["session_id"], "query": "x", "llm": {"provider": "openrouter", "model": "anthropic/claude-x"}}, headers=ALICE)
    assert r.status_code == 400 and "OpenRouter API key" in r.json()["detail"]
    r = client.post("/llm/test", json={"provider": "groq", "model": "openai/gpt-oss-120b"}, headers={**ALICE, "X-LLM-Api-Key": "bad-key"})
    assert r.status_code == 401 and "rejected the API key" in r.json()["detail"] and "bad-key" not in r.text
    r = client.post("/llm/test", json={"provider": "openrouter", "model": "anthropic/claude-x"}, headers={**ALICE, "X-LLM-Api-Key": USER_KEY})
    assert r.status_code == 200 and r.json()["reply"] == "OK"


def test_model_catalogs(client):
    providers = client.get("/llm/providers", headers=ALICE).json()["providers"]
    groq = next(p for p in providers if p["id"] == "groq")
    assert groq["server_key"] and groq["server_models"] == ["openai/gpt-oss-120b"]
    models = client.get("/llm/models", params={"provider": "openrouter"}, headers=ALICE).json()["models"]
    claude = next(m for m in models if m["id"] == "anthropic/claude-x")
    assert claude["pricing"] == {"input": 3.0, "output": 15.0} and claude["context_length"] == 200000
    groq_models = client.get("/llm/models", params={"provider": "groq"}, headers=ALICE).json()["models"]
    allowed = {m["id"]: m["server_allowed"] for m in groq_models}
    assert allowed["openai/gpt-oss-120b"] is True and allowed["llama-3.3-70b-versatile"] is False


# ==================================================
# FEEDBACK, USAGE, CHUNKS
# ==================================================

def test_feedback(client, collection):
    hist = client.get(f"/history/{collection['session_id']}", headers=ALICE).json()["messages"]
    msg_id = next(m["id"] for m in hist if m["role"] == "assistant")
    r = client.post(f"/messages/{msg_id}/feedback", json={"rating": -1, "note": "missed the QLoRA part"}, headers=ALICE)
    assert r.status_code == 200 and r.json()["rating"] == -1
    assert client.post(f"/messages/{msg_id}/feedback", json={"rating": 1}, headers=BOB).status_code == 404
    hist = client.get(f"/history/{collection['session_id']}", headers=ALICE).json()["messages"]
    assert next(m for m in hist if m["id"] == msg_id)["feedback"] == -1
    assert client.post(f"/messages/{msg_id}/feedback", json={"rating": 0}, headers=ALICE).json()["rating"] is None


def test_usage(client, collection):
    u = client.get("/usage", headers=ALICE).json()
    assert u["total"]["calls"] > 0 and u["total"]["cost"] > 0
    assert {m["provider"] for m in u["by_model"]} >= {"groq", "openrouter"}
    assert client.get("/usage", headers=BOB).json()["total"]["calls"] == 0


def test_chunk_browser(client, collection):
    r = client.get("/collections/papers/documents/lora.pdf/chunks", headers=ALICE)
    assert r.status_code == 200
    chunks = r.json()["chunks"]
    assert chunks and all(c["text"] and c["page"] in (1, 2) for c in chunks)
    assert client.get("/collections/papers/documents/lora.pdf/chunks", headers=BOB).status_code == 404
    assert client.get("/collections/papers/documents/nope.pdf/chunks", headers=ALICE).status_code == 404


def test_embedding_map(client, collection):
    r = client.get("/collections/papers/map", headers=ALICE)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["total"] == len(body["points"]) > 0 and 0 < body["variance"] <= 1
    assert all(len(p["xyz"]) == 3 and max(map(abs, p["xyz"])) <= 1 for p in body["points"])
    one = body["points"][-1]["chunk_id"]
    sampled = client.get("/collections/papers/map", params={"limit": 10, "include": [one]}, headers=ALICE).json()
    assert one in {p["chunk_id"] for p in sampled["points"]}
    assert client.get("/collections/papers/map", headers=BOB).status_code == 404


# ==================================================
# EVALUATION LAB
# ==================================================

def wait_for_run(client, run_id, timeout=240):
    deadline = time.time() + timeout
    while time.time() < deadline:
        run = client.get(f"/eval/runs/{run_id}", headers=ALICE).json()
        if run["status"] not in ("queued", "running"):
            return run
        time.sleep(1)
    raise AssertionError("eval run did not finish")


def test_evaluation_lab(client, collection, fake_llm_server):
    s = client.post("/eval/sets", json={"collection_name": "papers", "name": "Smoke"}, headers=ALICE).json()
    set_id = s["id"]
    assert client.get(f"/eval/sets/{set_id}", headers=BOB).status_code == 404

    r = client.post(f"/eval/sets/{set_id}/items", json={"items": [
        {"question": "What does LoRA freeze?", "expected_answer": "The pretrained weights", "expected_doc": "lora.pdf"},
    ]}, headers=ALICE)
    assert r.status_code == 200

    r = client.post(f"/eval/sets/{set_id}/generate", json={"n": 3}, headers=ALICE)
    assert r.status_code == 200, r.text
    synth = r.json()["items"]
    assert len(synth) == 3 and all(i["expected_chunk_ids"] and i["source"] == "synthetic" for i in synth)

    # First item hits a 429 once: the runner backs off and retries.
    fake_llm_server.RATE_LIMIT_ONCE["armed"] = True
    run = client.post("/eval/runs", json={"set_id": set_id}, headers=ALICE).json()
    assert run["config"]["llm"]["key"] == "server" and run["config"]["judge"]
    run = wait_for_run(client, run["id"])
    assert run["status"] == "done", run
    summary = run["summary"]
    assert summary["completed"] == 4 and summary["errors"] == 0
    assert summary["hit"] is not None and summary["hit_n"] == 3          # synthetic items have chunk ground truth
    assert summary["doc_hit"] is not None and summary["faithfulness"] == pytest.approx(0.9)
    assert summary["relevance"] == 1.0 and summary["latency_p95_ms"] and summary["cost"] > 0

    results = client.get(f"/eval/runs/{run['id']}/results", headers=ALICE).json()["results"]
    assert len(results) == 4 and "trace" not in results[0] and results[0]["metrics"]
    assert client.get(f"/eval/results/{results[0]['id']}/trace", headers=ALICE).json()["stages"]

    # A second configuration, then compare.
    run2 = client.post("/eval/runs", json={"set_id": set_id, "use_judge": False,
                                           "pipeline": {"dense": {"enabled": False}, "rerank": {"enabled": False}}}, headers=ALICE).json()
    run2 = wait_for_run(client, run2["id"])
    assert run2["status"] == "done" and run2["summary"]["faithfulness"] is None
    cmp = client.get("/eval/compare", params={"runs": f"{run['id']},{run2['id']}"}, headers=ALICE).json()
    assert len(cmp["items"]) == 4 and cmp["a"]["id"] == run["id"]
    assert cmp["b"]["config"]["pipeline_label"] == "BM25"

    usage = client.get("/usage", headers=ALICE).json()["by_kind"]
    assert {"eval", "judge", "synth"} <= set(usage)


def test_interrupted_runs_marked_on_startup(client, collection):
    from database import EvalRun, EvalSet, SessionLocal
    from eval_runner import mark_interrupted_runs

    db = SessionLocal()
    s = db.query(EvalSet).filter(EvalSet.user_id == "alice").first()
    run = EvalRun(set_id=s.id, user_id="alice", status="running", config="{}", total=1)
    db.add(run)
    db.commit()
    run_id = run.id
    db.close()
    mark_interrupted_runs()
    assert client.get(f"/eval/runs/{run_id}", headers=ALICE).json()["status"] == "interrupted"


def test_no_user_key_persisted_anywhere(client, collection):
    """The BYOK key must never be written to the database."""
    from sqlalchemy import inspect, text

    from database import engine

    with engine.connect() as conn:
        for table in inspect(engine).get_table_names():
            for row in conn.execute(text(f'SELECT * FROM "{table}"')):
                assert USER_KEY not in json.dumps([str(v) for v in row]), f"key found in {table}"
                assert "gsk_server_shared_key" not in json.dumps([str(v) for v in row]), f"server key found in {table}"


def test_delete_collection_cascades(client, collection):
    r = client.delete("/collections/papers", headers=ALICE)
    assert r.status_code == 200, r.text
    from database import EvalSet, MessageFeedback, SessionLocal, TraceRecord

    db = SessionLocal()
    assert db.query(TraceRecord).filter(TraceRecord.user_id == "alice").count() == 0
    assert db.query(EvalSet).filter(EvalSet.user_id == "alice").count() == 0
    assert db.query(MessageFeedback).count() == 0
    db.close()
