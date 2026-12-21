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
