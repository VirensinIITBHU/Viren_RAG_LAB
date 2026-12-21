"""
chunking.py

Pluggable chunking strategies and chunk-quality metrics.

Every strategy works on a document's full text (pages joined), so chunks can
cross page breaks; each chunk records the page it starts on. Sizes are counted
in tokens of the embedding model's tokenizer, because that is what limits the
embedding (bge-small-en-v1.5 truncates passages at 512 tokens).

Strategies
----------
recursive  Split on paragraphs, then lines, then words, until chunks fit (default).
fixed      Fixed windows of N tokens with a token overlap.
sentence   Pack whole sentences up to N tokens; overlap is whole sentences.
paragraph  Pack whole paragraphs up to N tokens; long paragraphs fall back to sentences.
semantic   Break where the meaning shifts: embed sentences and split where the
           distance between neighbours is above a percentile threshold.
page       One chunk per PDF page (long pages are windowed).
"""

import bisect
import re
import statistics
import time
from dataclasses import dataclass
from typing import Literal

import numpy as np
from pydantic import BaseModel, Field, model_validator

EMBED_MAX_TOKENS = 512
EMBED_DIM = 384

STRATEGIES = {
    "recursive": {
        "label": "Recursive",
        "summary": "Splits on paragraphs, then lines, then words until chunks fit. A strong general default.",
    },
    "fixed": {
        "label": "Fixed tokens",
        "summary": "Equal windows of N tokens with an overlap. Predictable sizes, ignores sentence boundaries.",
    },
    "sentence": {
        "label": "Sentence",
        "summary": "Packs whole sentences up to the size. Clean boundaries, overlap in whole sentences.",
    },
    "paragraph": {
        "label": "Paragraph",
        "summary": "Keeps paragraphs together; long paragraphs fall back to sentences.",
    },
    "semantic": {
        "label": "Semantic",
        "summary": "Embeds sentences and breaks where the topic shifts. Slower to index, often better retrieval.",
    },
    "page": {
        "label": "Page",
        "summary": "One chunk per PDF page. Simple, but chunks are large and mix topics.",
    },
}


class ChunkingConfig(BaseModel):
    strategy: Literal["recursive", "fixed", "sentence", "paragraph", "semantic", "page"] = "recursive"
    chunk_size: int = Field(128, ge=32, le=1024, description="Target maximum tokens per chunk")
    chunk_overlap: int = Field(20, ge=0, le=512, description="Tokens shared with the previous chunk")
    min_chunk_tokens: int = Field(16, ge=0, le=256, description="Smaller chunks are merged into a neighbour")
    breakpoint_percentile: int = Field(90, ge=50, le=99, description="Semantic only: split above this distance percentile")

    @model_validator(mode="after")
    def _check(self):
        if self.chunk_overlap > self.chunk_size // 2:
            raise ValueError("Overlap must be at most half the chunk size.")
        if self.min_chunk_tokens >= self.chunk_size:
            raise ValueError("Minimum chunk size must be smaller than the chunk size.")
        return self

    def describe(self) -> str:
        label = STRATEGIES[self.strategy]["label"]
        parts = [label, f"{self.chunk_size} tok"]
        if self.chunk_overlap and self.strategy in ("recursive", "fixed", "sentence", "page"):
            parts.append(f"{self.chunk_overlap} overlap")
        if self.strategy == "semantic":
            parts.append(f"p{self.breakpoint_percentile}")
        return " · ".join(parts)


DEFAULT_CHUNKING = ChunkingConfig()


@dataclass
class Chunk:
    text: str
    start: int
    end: int
    page: int | None
    paper_name: str
    tokens: int = 0


@dataclass
class SourceDoc:
    """A document's full text plus where each page starts."""
    paper_name: str
    text: str
    page_starts: list[int]   # char offset of each page in `text`
    page_numbers: list[int]  # zero-based page number of each page

    def page_at(self, offset: int) -> int | None:
        if not self.page_starts:
            return None
        i = bisect.bisect_right(self.page_starts, offset) - 1
        return self.page_numbers[max(0, i)]

    @property
    def pages(self) -> int:
        return len(self.page_starts)


PAGE_SEP = "\n\n"


def build_source_doc(paper_name: str, pages: list[tuple[int, str]]) -> SourceDoc:
    """pages: [(zero-based page number, text)]"""
    text, starts, numbers = "", [], []
    for number, page_text in pages:
        if text:
            text += PAGE_SEP
        starts.append(len(text))
        numbers.append(number)
        text += page_text or ""
    return SourceDoc(paper_name, text, starts, numbers)


# A line that holds only numbers, currency, percentages or brackets, such as
# "72,361", "$ 211,915" or "(1)%". PDF tables come out of PyMuPDF one cell per
# line, so a row label and its numbers land on separate lines and a chunk can
# hold the numbers without the label.
_VALUE_LINE = re.compile(r"^[\s$€£¥₹()%\d.,\-–—]+$")


def clean_page_text(text: str) -> str:
    """
    Drops whitespace-only lines (layout padding that splits tables apart) and
    joins value-only lines onto the line before, so a table row such as
    "Net income / 72,361 / 72,738 / (1)%" becomes "Net income 72,361 72,738 (1)%".
    """
    out: list[str] = []
    for raw in (text or "").splitlines():
        line = " ".join(raw.split())
        if not line:
            continue
        if out and _VALUE_LINE.match(line):
            out[-1] = f"{out[-1]} {line}"
        else:
            out.append(line)
    return "\n".join(out)


def readable_name(paper_name: str | None) -> str:
    """ "MICROSOFT_2023_10K" -> "MICROSOFT 2023 10K" """
    return " ".join(re.sub(r"[_\-]+", " ", paper_name or "").split())


def index_text(paper_name: str | None, text: str) -> str:
    """
    The text that search sees for a chunk: the document's name on top of the
    chunk. Chunks are small, so most never mention which document they come
    from ("Net income 72,361" says nothing about Microsoft). The stored text
    and what the user sees stay unchanged.
    """
    name = readable_name(paper_name)
    return f"Document: {name}\n{text}" if name else text


def load_pdf(path) -> SourceDoc:
    from pathlib import Path

    import pymupdf

    path = Path(path)
    with pymupdf.open(str(path)) as doc:
        pages = [(i, clean_page_text(page.get_text())) for i, page in enumerate(doc)]
    return build_source_doc(path.stem, pages)


# ==================================================
# TOKENIZER
# ==================================================

def get_tokenizer():
    from retrieve import get_embedding_model

    return get_embedding_model().tokenizer


def count_tokens(tokenizer, texts: list[str]) -> list[int]:
    if not texts:
        return []
    enc = tokenizer(texts, add_special_tokens=False, truncation=False, verbose=False)
    return [len(ids) for ids in enc["input_ids"]]


def _token_offsets(tokenizer, text: str) -> list[tuple[int, int]]:
    enc = tokenizer(text, add_special_tokens=False, truncation=False, return_offsets_mapping=True, verbose=False)
    return enc["offset_mapping"]


# ==================================================
# SEGMENTATION HELPERS
# ==================================================

_SENT_END = re.compile(r"(?<=[.!?])[\"')\]]*\s+(?=[A-Z0-9\"'(\[•\-–])|\n\s*\n")
_PARA_SPLIT = re.compile(r"\n\s*\n")


def sentence_spans(text: str, start: int = 0, end: int | None = None) -> list[tuple[int, int]]:
    """Character spans of sentences in text[start:end] (whitespace trimmed)."""
    end = len(text) if end is None else end
    spans, cursor = [], start
    for m in _SENT_END.finditer(text, start, end):
        spans.append((cursor, m.start()))
        cursor = m.end()
    spans.append((cursor, end))
    return [s for s in (_trim(text, a, b) for a, b in spans) if s]


def paragraph_spans(text: str) -> list[tuple[int, int]]:
    spans, cursor = [], 0
    for m in _PARA_SPLIT.finditer(text):
        spans.append((cursor, m.start()))
        cursor = m.end()
    spans.append((cursor, len(text)))
    return [s for s in (_trim(text, a, b) for a, b in spans) if s]


def _trim(text: str, a: int, b: int):
    while a < b and text[a].isspace():
        a += 1
    while b > a and text[b - 1].isspace():
        b -= 1
    return (a, b) if b > a else None


def _windows(offsets, size: int, overlap: int, base: int = 0) -> list[tuple[int, int]]:
    """Token windows -> char spans. `offsets` are token char offsets."""
    if not offsets:
        return []
    step = max(1, size - overlap)
    spans = []
    for i in range(0, len(offsets), step):
        window = offsets[i:i + size]
        spans.append((base + window[0][0], base + window[-1][1]))
        if i + size >= len(offsets):
            break
    return spans


def _pack(units: list[tuple[int, int]], unit_tokens: list[int], size: int, overlap: int) -> list[tuple[int, int]]:
    """Greedily packs consecutive units (sentences/paragraphs) up to `size` tokens,
    carrying trailing units worth up to `overlap` tokens into the next chunk."""
    chunks, i, n = [], 0, len(units)
    while i < n:
        j, total = i, 0
        while j < n and (total + unit_tokens[j] <= size or j == i):
            total += unit_tokens[j]
            j += 1
        chunks.append((units[i][0], units[j - 1][1]))
        if j >= n:
            break
        # step back for overlap, but always make progress
        back, k = 0, j
        while overlap and k - 1 > i and back + unit_tokens[k - 1] <= overlap:
            k -= 1
            back += unit_tokens[k]
        i = k if k > i else j
    return chunks


# ==================================================
# STRATEGIES
# ==================================================

def _split_long_units(text, units, tokens, size, tokenizer):
    """Units longer than `size` tokens are windowed so packing can respect size."""
    out_units, out_tokens = [], []
    for (a, b), t in zip(units, tokens):
        if t <= size:
            out_units.append((a, b))
            out_tokens.append(t)
            continue
        offs = _token_offsets(tokenizer, text[a:b])
        for wa, wb in _windows(offs, size, 0, base=a):
            out_units.append((wa, wb))
            out_tokens.append(min(size, t))
    return out_units, out_tokens


def _recursive(doc: SourceDoc, cfg: ChunkingConfig, tokenizer):
    from langchain_text_splitters import RecursiveCharacterTextSplitter

    splitter = RecursiveCharacterTextSplitter.from_huggingface_tokenizer(
        tokenizer, chunk_size=cfg.chunk_size, chunk_overlap=cfg.chunk_overlap, add_start_index=True,
    )
    spans = []
    for d in splitter.create_documents([doc.text]):
        a = d.metadata.get("start_index", -1)
        if a < 0:
            a = doc.text.find(d.page_content)
        spans.append((a, a + len(d.page_content)))
    return spans


def _fixed(doc, cfg, tokenizer):
    return _windows(_token_offsets(tokenizer, doc.text), cfg.chunk_size, cfg.chunk_overlap)


def _sentence(doc, cfg, tokenizer):
    units = sentence_spans(doc.text)
    tokens = count_tokens(tokenizer, [doc.text[a:b] for a, b in units])
    units, tokens = _split_long_units(doc.text, units, tokens, cfg.chunk_size, tokenizer)
    return _pack(units, tokens, cfg.chunk_size, cfg.chunk_overlap)


def _paragraph(doc, cfg, tokenizer):
    units, tokens = [], []
    paras = paragraph_spans(doc.text)
    ptoks = count_tokens(tokenizer, [doc.text[a:b] for a, b in paras])
    for (a, b), t in zip(paras, ptoks):
        if t <= cfg.chunk_size:
            units.append((a, b))
            tokens.append(t)
        else:  # long paragraph: its sentences become units
            sents = sentence_spans(doc.text, a, b)
            stoks = count_tokens(tokenizer, [doc.text[x:y] for x, y in sents])
            s_units, s_tokens = _split_long_units(doc.text, sents, stoks, cfg.chunk_size, tokenizer)
            units += s_units
            tokens += s_tokens
    return _pack(units, tokens, cfg.chunk_size, 0)


def _semantic(doc, cfg, tokenizer, embedder=None):
    sents = sentence_spans(doc.text)
    if not sents:
        return []
    stoks = count_tokens(tokenizer, [doc.text[a:b] for a, b in sents])
    sents, stoks = _split_long_units(doc.text, sents, stoks, cfg.chunk_size, tokenizer)
    if len(sents) < 3:
        return _pack(sents, stoks, cfg.chunk_size, 0)

    embedder = embedder or _default_embedder()
    vecs = _normalize(embedder([doc.text[a:b] for a, b in sents]))
    distances = 1 - np.sum(vecs[:-1] * vecs[1:], axis=1)
    threshold = float(np.percentile(distances, cfg.breakpoint_percentile))

    chunks, start, total = [], 0, stoks[0]
    for i in range(1, len(sents)):
        if distances[i - 1] > threshold or total + stoks[i] > cfg.chunk_size:
            chunks.append((sents[start][0], sents[i - 1][1]))
            start, total = i, 0
        total += stoks[i]
    chunks.append((sents[start][0], sents[-1][1]))
    return chunks


def _page(doc, cfg, tokenizer):
    spans = []
    ends = doc.page_starts[1:] + [len(doc.text) + len(PAGE_SEP)]
    for a, b in zip(doc.page_starts, ends):
        b = min(b - len(PAGE_SEP), len(doc.text)) if b > a else b
        t = _trim(doc.text, a, b)
        if not t:
            continue
        a, b = t
        offs = _token_offsets(tokenizer, doc.text[a:b])
        if len(offs) <= cfg.chunk_size:
            spans.append((a, b))
        else:
            spans += _windows(offs, cfg.chunk_size, cfg.chunk_overlap, base=a)
    return spans


def _default_embedder():
    from retrieve import get_embedding_model

    model = get_embedding_model()
    return lambda texts: np.asarray(model.encode(texts))


def _normalize(v):
    v = np.asarray(v, dtype=np.float32)
    return v / np.maximum(np.linalg.norm(v, axis=1, keepdims=True), 1e-9)


_STRATEGY_FUNCS = {
    "recursive": _recursive,
    "fixed": _fixed,
    "sentence": _sentence,
    "paragraph": _paragraph,
    "semantic": _semantic,
    "page": _page,
}


def _merge_small(doc: SourceDoc, spans, tokens, cfg: ChunkingConfig):
    """Merges chunks below min_chunk_tokens into the previous chunk when it fits."""
    if not cfg.min_chunk_tokens or cfg.strategy == "fixed":
        return spans, tokens
    out_s, out_t = [], []
    for s, t in zip(spans, tokens):
        if out_s and t < cfg.min_chunk_tokens and out_t[-1] + t <= cfg.chunk_size + cfg.min_chunk_tokens:
            a, _ = out_s[-1]
            out_s[-1] = (a, max(out_s[-1][1], s[1]))
            out_t[-1] += t
        else:
            out_s.append(s)
            out_t.append(t)
    return out_s, out_t


def chunk_document(doc: SourceDoc, cfg: ChunkingConfig = DEFAULT_CHUNKING, tokenizer=None, embedder=None) -> list[Chunk]:
    tokenizer = tokenizer or get_tokenizer()
    if not doc.text.strip():
        return []
    func = _STRATEGY_FUNCS[cfg.strategy]
    spans = func(doc, cfg, tokenizer, embedder) if cfg.strategy == "semantic" else func(doc, cfg, tokenizer)
    spans = [t for t in (_trim(doc.text, a, b) for a, b in spans) if t]
    tokens = count_tokens(tokenizer, [doc.text[a:b] for a, b in spans])
    spans, tokens = _merge_small(doc, spans, tokens, cfg)
    if cfg.min_chunk_tokens and cfg.strategy != "fixed":
        tokens = count_tokens(tokenizer, [doc.text[a:b] for a, b in spans])
    return [
        Chunk(text=doc.text[a:b], start=a, end=b, page=doc.page_at(a), paper_name=doc.paper_name, tokens=t)
        for (a, b), t in zip(spans, tokens)
    ]


# ==================================================
# METRICS
# ==================================================

_CLEAN_END = re.compile(r"[.!?:;\"')\]]\s*$")
_CLEAN_START = re.compile(r"^\s*[A-Z0-9\"'(\[•\-–#*]")


def _pct(part, whole):
    return round(100.0 * part / whole, 1) if whole else 0.0


def _histogram(values: list[int], limit: int = EMBED_MAX_TOKENS, bins: int = 16) -> dict:
    top = max(max(values, default=0), 1)
    hi = max(top, 64)
    width = max(8, int(np.ceil(hi / bins / 8.0) * 8))
    edges = [i * width for i in range(bins + 1)]
    counts = [0] * bins
    for v in values:
        counts[min(bins - 1, v // width)] += 1
    return {"edges": edges, "counts": counts, "bin_width": width, "limit": limit}


def chunk_metrics(docs: list[SourceDoc], chunks: list[Chunk], cfg: ChunkingConfig, tokenizer=None,
                  embedder=None, semantic: bool = False, sample_limit: int = 256, chunking_ms: float | None = None,
                  final_k: int = 5) -> dict:
    tokenizer = tokenizer or get_tokenizer()
    toks = [c.tokens for c in chunks]
    doc_tokens = sum(count_tokens(tokenizer, [d.text for d in docs]))
    pages = sum(d.pages for d in docs)
    n = len(chunks)

    # Coverage: share of non-whitespace characters that land in at least one chunk.
    covered = total_chars = 0
    for d in docs:
        mask = np.zeros(len(d.text), dtype=bool)
        for c in chunks:
            if c.paper_name == d.paper_name:
                mask[c.start:c.end] = True
        nonspace = np.array([not ch.isspace() for ch in d.text], dtype=bool) if d.text else np.zeros(0, bool)
        covered += int((mask & nonspace).sum())
        total_chars += int(nonspace.sum())

    # Overlap: characters shared with the previous chunk of the same document.
    overlaps = []
    for prev, cur in zip(chunks, chunks[1:]):
        if prev.paper_name == cur.paper_name:
            overlaps.append(max(0, prev.end - cur.start))

    m = {
        "strategy": cfg.strategy,
        "label": cfg.describe(),
        "documents": len(docs),
        "pages": pages,
        "doc_tokens": doc_tokens,
        "doc_chars": sum(len(d.text) for d in docs),
        "chunks": n,
        "chunks_per_page": round(n / pages, 2) if pages else None,
        "tokens": {
            "mean": round(statistics.fmean(toks), 1) if toks else 0,
            "median": float(np.median(toks)) if toks else 0,
            "std": round(statistics.pstdev(toks), 1) if len(toks) > 1 else 0.0,
            "min": min(toks, default=0),
            "max": max(toks, default=0),
            "p5": float(np.percentile(toks, 5)) if toks else 0,
            "p95": float(np.percentile(toks, 95)) if toks else 0,
        },
        "histogram": _histogram(toks),
        "over_limit_pct": _pct(sum(t > EMBED_MAX_TOKENS for t in toks), n),
        "tiny_pct": _pct(sum(t < 32 for t in toks), n),
        "size_cv": round(statistics.pstdev(toks) / statistics.fmean(toks), 3) if len(toks) > 1 and statistics.fmean(toks) else 0.0,
        "coverage_pct": _pct(covered, total_chars),
        "duplication": round(sum(toks) / doc_tokens, 3) if doc_tokens else 0.0,
        "avg_overlap_chars": round(statistics.fmean(overlaps), 1) if overlaps else 0.0,
        "clean_end_pct": _pct(sum(bool(_CLEAN_END.search(c.text)) for c in chunks), n),
        "clean_start_pct": _pct(sum(bool(_CLEAN_START.match(c.text)) for c in chunks), n),
        "context_tokens_at_k": round((statistics.fmean(toks) if toks else 0) * final_k),
        "final_k": final_k,
        "vector_bytes": n * EMBED_DIM * 4,
        "embed_limit": EMBED_MAX_TOKENS,
        "chunking_ms": chunking_ms,
    }

    if semantic and n:
        embedder = embedder or _default_embedder()
        idx = list(range(n)) if n <= sample_limit else [int(i) for i in np.linspace(0, n - 1, sample_limit)]
        t0 = time.perf_counter()
        vecs = _normalize(embedder([chunks[i].text for i in idx]))
        embed_ms = (time.perf_counter() - t0) * 1000
        adj = [float(vecs[k] @ vecs[k + 1]) for k in range(len(idx) - 1)
               if idx[k + 1] == idx[k] + 1 and chunks[idx[k]].paper_name == chunks[idx[k + 1]].paper_name]
        # Cohesion: how similar each chunk's halves are (high = one topic per chunk).
        halves_a, halves_b = [], []
        for i in idx[:128]:
            t = chunks[i].text
            mid = len(t) // 2
            if mid > 40:
                halves_a.append(t[:mid])
                halves_b.append(t[mid:])
        cohesion = None
        if halves_a:
            va, vb = _normalize(embedder(halves_a)), _normalize(embedder(halves_b))
            cohesion = round(float(np.mean(np.sum(va * vb, axis=1))), 3)
        m["semantic"] = {
            "adjacent_similarity": round(statistics.fmean(adj), 3) if adj else None,
            "cohesion": cohesion,
            "sampled": len(idx),
            "embed_ms_per_chunk": round(embed_ms / len(idx), 2),
            "estimated_embed_s": round(embed_ms / len(idx) * n / 1000, 1),
        }
    return m


def summarize_for_storage(metrics: dict) -> dict:
    """Small per-document record kept in the database."""
    keys = ["chunks", "pages", "doc_tokens", "over_limit_pct", "tiny_pct", "coverage_pct", "duplication",
            "clean_start_pct", "clean_end_pct", "context_tokens_at_k"]
    out = {k: metrics.get(k) for k in keys}
    out["tokens"] = {k: metrics["tokens"][k] for k in ("mean", "median", "p95", "min", "max")}
    return out
