"""Upload checks, rate limits, readiness and failure handling."""

import io

import pytest
from fastapi import HTTPException, UploadFile

from auth import CurrentUser


def _upload(data: bytes, name="x.pdf"):
    return UploadFile(io.BytesIO(data), filename=name)


def _pdf(text="Hello world. This is a page about retrieval."):
    import pymupdf

    doc = pymupdf.open()
    doc.new_page().insert_text((72, 72), text)
    return doc.tobytes()


def test_save_pdf_refuses_bad_files(tmp_path):
    from upload import save_pdf

    path = tmp_path / "x.pdf"
    assert save_pdf(_upload(_pdf()), path, 10**6) is None
    assert save_pdf(_upload(b"<html>hi</html>"), path, 10**6) == "not a PDF"
    assert save_pdf(_upload(b""), path, 10**6) == "empty file"
    assert save_pdf(_upload(b"%PDF-1.7 broken"), path, 10**6) == "damaged or unreadable PDF"
    assert "larger than" in save_pdf(_upload(b"%PDF-" + b"0" * (3 * 1024 * 1024)), path, 2 * 1024 * 1024)


def test_rate_limit_window_and_guests():
    from limits import check

    user, guest = CurrentUser("rl-user"), CurrentUser("rl-guest", is_anonymous=True)
    for _ in range(4):
        check("t", user, 4, now=100)
    with pytest.raises(HTTPException) as e:
        check("t", user, 4, now=120)
    assert e.value.status_code == 429 and e.value.headers["Retry-After"] == "41"
    check("t", user, 4, now=161)  # the window has moved on
    check("t", guest, 4, now=100)
    check("t", guest, 4, now=100)
    with pytest.raises(HTTPException):
        check("t", guest, 4, now=100)
    for _ in range(50):
        check("off", user, 0)


@pytest.mark.integration
def test_ready_and_request_id(client):
    import time

    for _ in range(120):
        r = client.get("/ready")
        if r.status_code == 200:
            break
        time.sleep(0.5)
    assert r.json() == {"ready": True, "checks": {"models": True, "database": True, "qdrant": True}}
    assert client.get("/health", headers={"X-Request-ID": "abc-12345"}).headers["x-request-id"] == "abc-12345"
    assert client.get("/health", headers={"X-Request-ID": "bad id\t"}).headers["x-request-id"] != "bad id\t"


@pytest.mark.integration
def test_chat_in_empty_collection(client):
    headers = {"X-Test-User": "empty-user"}
    client.post("/collections", json={"name": "empty"}, headers=headers)
    sid = client.post("/sessions", json={"collection_name": "empty"}, headers=headers).json()["session_id"]
    r = client.post("/chat", json={"session_id": sid, "query": "What does the document say about LoRA?"}, headers=headers)
    assert r.status_code == 200, r.text
    assert r.json()["sources"] == []


@pytest.mark.integration
def test_failed_indexing_leaves_nothing_behind(client, qdrant, monkeypatch):
    import embed

    headers = {"X-Test-User": "retry-user"}
    client.post("/collections", json={"name": "retry"}, headers=headers)
    files = {"files": ("doc.pdf", _pdf(), "application/pdf")}

    real_count = qdrant.count
    monkeypatch.setattr(embed.get_qdrant_client(), "count", lambda **k: (_ for _ in ()).throw(RuntimeError("down")))
    r = client.post("/collections/retry/add", files=files, headers=headers)
    assert r.status_code == 503 and "down" not in r.text
    monkeypatch.setattr(embed.get_qdrant_client(), "count", real_count)

    r = client.post("/collections/retry/add", files=files, headers=headers)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["new_files"] == ["doc.pdf"]
    assert body["embedding"]["vector_count"] == body["embedding"]["embedded"]  # no leftovers

    again = client.post("/collections/retry/add", files={"files": ("doc.PDF", _pdf(), "application/pdf")}, headers=headers)
    assert again.json()["skipped"][0]["reason"] == "already in collection"
