"""
schemas.py

Request models shared by the chat, stream and eval endpoints.
"""

from fastapi import Header, HTTPException
from pydantic import BaseModel, Field

from llm import LLMConfig, LLMError, resolve_llm
from pipeline import PipelineConfig


class PriceOverride(BaseModel):
    input: float = Field(..., ge=0, le=10000)   # USD per 1M input tokens
    output: float = Field(..., ge=0, le=10000)  # USD per 1M output tokens


class LLMRequest(BaseModel):
    """Which model to use. The API key is NOT part of the body: it travels in
    the X-LLM-Api-Key header so it can never end up in stored request data."""

    provider: str | None = None
    model: str | None = None
    price_override: PriceOverride | None = None


class ChatRequest(BaseModel):
    session_id: int
    query: str = Field(..., min_length=1, max_length=8000)
    # Legacy knobs (still accepted; ignored when `pipeline` is given).
    dense_k: int = Field(20, ge=1, le=100)
    bm25_k: int = Field(20, ge=1, le=100)
    rerank_candidates: int = Field(20, ge=1, le=100)
    final_k: int = Field(5, ge=1, le=20)
    llm: LLMRequest | None = None
    pipeline: PipelineConfig | None = None

    def pipeline_config(self) -> PipelineConfig:
        return self.pipeline or PipelineConfig.from_legacy(
            self.dense_k, self.bm25_k, self.rerank_candidates, self.final_k
        )


def llm_api_key(x_llm_api_key: str | None = Header(None, alias="X-LLM-Api-Key")) -> str | None:
    """FastAPI dependency: the user's own provider key, if they sent one."""
    return x_llm_api_key


def resolve_request_llm(spec: LLMRequest | None, api_key: str | None) -> LLMConfig:
    """Builds an LLMConfig or raises an HTTPException with a friendly message."""
    spec = spec or LLMRequest()
    try:
        return resolve_llm(
            provider=spec.provider,
            model=spec.model,
            api_key=api_key,
            price_override=spec.price_override.model_dump() if spec.price_override else None,
        )
    except LLMError as e:
        raise HTTPException(status_code=e.status, detail=e.message) from None
