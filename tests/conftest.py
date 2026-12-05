"""
Test setup. Environment variables must be set before any app module is
imported, because providers and the database are configured at import time.

    pytest tests -m "not integration"          # fast unit tests
    TEST_DATABASE_URL=postgresql://... pytest   # everything, on Postgres

Integration tests run the real embedding/reranker models on CPU and a local
on-disk Qdrant, with a fake OpenAI-compatible LLM provider.
"""

import os
import sys
import tempfile

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import fake_llm  # noqa: E402

_server = fake_llm.start()
_base = f"http://127.0.0.1:{_server.server_address[1]}"
_tmp = tempfile.mkdtemp(prefix="vrl_test_")

os.environ.update({
    "GROQ_BASE_URL": f"{_base}/groq",
    "OPENROUTER_BASE_URL": f"{_base}/openrouter",
    "GROQ_API_KEY": "gsk_server_shared_key",
    "SERVER_MODELS": "openai/gpt-oss-120b",
    "SERVER_LLM_PROVIDER": "groq",
    "DATABASE_URL": os.getenv("TEST_DATABASE_URL", f"sqlite:///{_tmp}/test.db"),
    "HF_HUB_OFFLINE": "1",
    "HF_HUB_DISABLE_XET": "1",
    "MODEL_DEVICE": "cpu",
})
os.chdir(_tmp)


@pytest.fixture(scope="session")
def fake_llm_server():
    return fake_llm


@pytest.fixture(scope="session")
def qdrant():
    from qdrant_client import QdrantClient

    import embed
    import retrieve

    client = QdrantClient(path=os.path.join(_tmp, "qdrant"))
    retrieve._client = client
    embed._client = client
    return client


@pytest.fixture(scope="session")
def client(qdrant):
    """FastAPI TestClient. Log in as anyone with the X-Test-User header."""
    from fastapi import Header
    from fastapi.testclient import TestClient

    import app as app_module
    from auth import CurrentUser, get_current_user

    def fake_user(x_test_user: str = Header("alice")):
        return CurrentUser(id=x_test_user, email=f"{x_test_user}@example.com")

    app_module.app.dependency_overrides[get_current_user] = fake_user
    with TestClient(app_module.app) as c:
        yield c


def pytest_configure(config):
    config.addinivalue_line("markers", "integration: needs real models, Qdrant and the database")
