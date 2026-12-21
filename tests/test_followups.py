"""
Follow-ups, long chats and table rows: the three weak spots found when the
live demo was tested on Apple's and Microsoft's annual reports.
"""

import chunking as C
import generate as G
import router as R

# --------------------------------------------------
# Follow-up detection
# --------------------------------------------------


def test_followup_openers_are_detected():
    for q in [
        "and what about gaming?",
        "What about Apple?",
        "how about 2022",
        "also the operating margin",
        "same for Microsoft",
        "what is it?",          # punctuation used to hide "it"
        "why?",
    ]:
        assert G.looks_like_followup(q), q


def test_standalone_questions_are_not_followups():
    for q in [
        "What was Microsoft's net income for fiscal year 2023?",
        "How many full-time employees did Apple have?",
    ]:
        assert not G.looks_like_followup(q), q


def test_rule_router_sends_openers_to_followup():
    assert R.rule_route("and what about gaming?")["route"] == "FOLLOWUP"
    assert R.rule_route("hi")["route"] == "CHAT"


def _fake_complete(text):
    from types import SimpleNamespace

    def fake(cfg, messages, **kw):
        fake.prompt = messages[0]["content"]
        return SimpleNamespace(text=text, usage=None, ms=1.0)

    return fake


HISTORY = [
    {"role": "user", "content": "How did Microsoft's LinkedIn revenue change in fiscal 2023?"},
    {"role": "assistant", "content": "LinkedIn revenue increased 10% [SOURCE_1]."},
]


def test_rewrite_runs_for_followup(monkeypatch):
    fake = _fake_complete('"How did Microsoft\'s gaming revenue change in fiscal 2023?"')
    monkeypatch.setattr(G, "complete", fake)
    out = G.rewrite_query("and what about gaming?", HISTORY, llm=object())
    assert out == "How did Microsoft's gaming revenue change in fiscal 2023?"
    assert "LinkedIn" in fake.prompt


def test_rewrite_skips_standalone_unless_forced(monkeypatch):
    fake = _fake_complete("rewritten")
    monkeypatch.setattr(G, "complete", fake)
    q = "What was Microsoft's net income for fiscal year 2023?"
    assert G.rewrite_query(q, HISTORY, llm=object()) == q
    assert G.rewrite_query(q, HISTORY, llm=object(), force=True) == "rewritten"


# --------------------------------------------------
# Long chats
# --------------------------------------------------


def test_history_is_short_and_clipped():
    long_history = []
    for i in range(10):
        long_history.append({"role": "user", "content": f"question {i}"})
        long_history.append({"role": "assistant", "content": "x" * 5000})
    text = G.format_history(long_history)
    assert "question 9" in text and "question 3" not in text
    assert len(text) < 4 * (G.HISTORY_MSG_CHARS + 20)


def test_rag_prompt_tells_model_to_answer_from_sources():
    assert "even if the earlier conversation" in G.RAG_PROMPT


# --------------------------------------------------
# Table rows and document names
# --------------------------------------------------


def test_table_values_join_their_row_label():
    raw = "SUMMARY\n \n \nRevenue\n $\n211,915  $\n198,270\n \n7%\nNet income\n  \n72,361   \n72,738\n \n(1)%\nSome text follows."
    out = C.clean_page_text(raw)
    assert "Revenue $ 211,915 $ 198,270 7%" in out
    assert "Net income 72,361 72,738 (1)%" in out
    assert "\n \n" not in out and "Some text follows." in out


def test_index_text_puts_document_name_on_chunk():
    assert C.index_text("MICROSOFT_2023_10K", "Net income 72,361") == "Document: MICROSOFT 2023 10K\nNet income 72,361"
    assert C.index_text(None, "plain") == "plain"


# --------------------------------------------------
# Second look on "could not find"
# --------------------------------------------------


def test_refusal_detection():
    assert G.is_refusal("I could not find this information in the uploaded documents.")
    assert G.is_refusal('  "I could not find this information\nin the uploaded documents."')
    assert not G.is_refusal("I could not find the 2022 figure, but 2023 was $72,361 million [SOURCE_1].")
    assert G.may_become_refusal("I could not")
    assert not G.may_become_refusal("Microsoft's net income")


def test_second_look_config_widens_search():
    from pipeline import PipelineConfig
    wide = G.second_look_config(PipelineConfig())
    assert wide.bm25.k == 50 and wide.dense.k == 50
    assert wide.rerank.candidates == 40 and wide.rerank.widen_pool
    assert wide.final_k == 15


def _run_stream(monkeypatch, answers):
    """Runs generate_answer_stream with fake retrieval and a fake model."""
    from pipeline import PipelineConfig

    calls = {"retrieval": []}

    def fake_retrieval(query, collection, cfg, trace=None):
        calls["retrieval"].append(cfg)
        payload = {"paper_name": "doc", "page": 0, "text": f"passage for k={cfg.final_k}"}
        return {"results": [("c1", payload, 0.9, "rerank")], "metrics": {"total_ms": 1.0}}

    replies = iter(answers)

    def fake_stream(cfg, messages, temperature):
        text = next(replies)
        for i in range(0, len(text), 7):
            yield "delta", text[i:i + 7]
        yield "usage", None
        yield "timing", {"ms": 1.0}

    monkeypatch.setattr(G, "run_retrieval", fake_retrieval)
    monkeypatch.setattr(G, "llm_stream", fake_stream)
    monkeypatch.setattr(G, "decide_route", lambda **kw: {"route": "RETRIEVE", "source": "TEST", "confidence": 1.0, "latency_ms": 0})
    events = list(G.generate_answer_stream("What was net income?", "col", [], llm=_FakeLLM(), pipeline=PipelineConfig()))
    shown = "".join(e["text"] for e in events if e["type"] == "delta")
    done = next(e for e in events if e["type"] == "done")
    return calls, events, shown, done


class _FakeLLM:
    def public(self):
        return {"provider": "test", "model": "test"}


def test_second_look_replaces_not_found(monkeypatch):
    calls, events, shown, done = _run_stream(
        monkeypatch, [G.REFUSAL, "Net income was $72,361 million [SOURCE_1]."])
    assert len(calls["retrieval"]) == 2 and calls["retrieval"][1].final_k == 15
    assert shown == "Net income was $72,361 million [SOURCE_1]."   # the refusal was never shown
    assert done["answer"] == shown
    assert sum(e["type"] == "meta" for e in events) == 2
    assert "second_look" in done["trace"].data


def test_normal_answer_streams_once(monkeypatch):
    calls, events, shown, done = _run_stream(monkeypatch, ["It was $72,361 million [SOURCE_1]."])
    assert len(calls["retrieval"]) == 1
    assert shown == done["answer"] == "It was $72,361 million [SOURCE_1]."


def test_second_refusal_is_shown(monkeypatch):
    calls, events, shown, done = _run_stream(monkeypatch, [G.REFUSAL, G.REFUSAL])
    assert len(calls["retrieval"]) == 2
    assert shown == G.REFUSAL
