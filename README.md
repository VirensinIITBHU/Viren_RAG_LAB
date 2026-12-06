#  VirenRAGLab — The Observable Hybrid RAG Simulator

<div align="center">

<img src="./assets/VirenRAGLabLOGO.png" alt="VirenRAGLab Logo" width="220"/>

### Experiment • Evaluate • Enrich

**An end-to-end Hybrid RAG platform for document intelligence, retrieval experimentation, and observability.**

[Features](#-features) •
[Architecture](#-architecture) •
[Tech Stack](#-tech-stack) •
[Quick Start](#-quick-start) •
[Roadmap](#-roadmap)

</div>

---

## Overview

VirenRAGLab is a production-inspired Retrieval-Augmented Generation (RAG) platform designed with two goals:

### For End Users

* Chat with large PDF collections using grounded answers.
* Every response is backed by source citations.
* Collection-based document management.
* Fast retrieval over thousands of chunks.

### For AI Engineers

* Compare Dense, Sparse, and Hybrid Retrieval pipelines.
* Observe routing decisions and retrieval latency.
* Experiment with chunking, reranking, and fusion strategies.
* Understand how retrieval quality impacts generation quality.

---

## Key Features

### Intelligent Query Routing

* Two-tier routing architecture.
* Rule-based O(1) router for greetings and simple intents.
* LLM-based classifier for complex retrieval decisions.
* Query rewriting for follow-up conversations.

### Hybrid Retrieval Pipeline

* Dense Retrieval using Qdrant Vector Search.
* Sparse Retrieval using BM25.
* Reciprocal Rank Fusion (RRF).
* Cross-Encoder reranking for precision.

### Observable RAG System

* Dense retrieval latency tracking.
* Sparse retrieval latency tracking.
* Fusion and reranking metrics.
* End-to-end pipeline observability.

### Scalable Ingestion

* Streaming PDF ingestion.
* Six chunking strategies (recursive, fixed tokens, sentence, paragraph, semantic, page), sized in embedding-model tokens.
* Metadata-aware storage.
* Optimized memory usage for large corpora.

---

## Built for AI Engineers

### Plug-and-play models

* Pick **Groq** or **OpenRouter** and any model, and bring your own API key.
* Your key stays in your browser and is sent only with model requests (`X-LLM-Api-Key`). It is never stored, logged or written into traces.
* Without a key, the server's shared Groq key is used, limited to `SERVER_MODELS`.
* **Estimated cost per answer**:
  * OpenRouter: live catalog prices;
  * Groq: a price table;
  * or your own price override.
* A **Usage & cost** dashboard groups spend by model, day and activity.

### Modular pipeline

* Switch each stage on or off: query router, follow-up rewrite, **BM25**, **dense search**, **RRF fusion** (off means the two lists are interleaved) and the **cross-encoder reranker**.
* Presets: Fast, Balanced, Deep, BM25 only, Dense only, No rerank.

### Full pipeline traces

Every answer saves a trace. It records:
* the router decision and the rewritten query;
* the candidates at every stage, with scores and ranks (the BM25/dense ranks behind each RRF score, and the rank movement after reranking);
* which chunks reached the LLM;
* the exact prompt;
* every model call, with tokens, cost, latency and time to first token.

You can inspect it in the **Trace** tab, reload it later, or export it as JSON.

### Evaluation lab

* **Build test sets:** write questions by hand, import CSV/JSON, or **generate questions from your documents**. Generated questions record their source chunk as ground truth.
* **Run them** against any pipeline and model in the background.
* **Retrieval metrics:** Hit@k, MRR and Recall@k, at chunk and document level.
* **LLM-judge metrics:** faithfulness, relevance and correctness.
* **Other metrics:** citation validity, p50/p95 latency, tokens and cost.
* **Compare two runs** side by side.

### Quality of life

* 👍/👎 feedback on answers, with an optional note.
* A chunk browser for every document.
* A model chip on every answer.

### Chunking lab (upload → Advanced options)

* Choose a **chunking strategy**: recursive, fixed tokens, sentence, paragraph, semantic (splits where the topic shifts) or page, with chunk size, overlap, minimum chunk size and a semantic breakpoint percentile.
* **Preview before indexing:** chunk count, token-length stats (mean, median, p95, min/max) and a histogram against the 512-token embedding limit, share of chunks over the limit, tiny chunks, clean sentence starts/ends, coverage, duplication from overlap, context tokens per answer, index size and chunking time.
* **Semantic quality metrics** (optional): neighbour similarity, cohesion, and an embedding-time estimate.
* **Compare all six strategies** on the same documents in one table, and pick one with a click.
* Every document records how it was chunked; the Library and chunk browser show it.

---

## Architecture

![Architecture](./assets/arch.png)

### Demo Pics
![Demo Images](./assets/demo_img1.png)
![Demo Images](./assets/demo_img2.png)
![Demo Images](./assets/demo_img3.png)



### Retrieval Flow

PDF Upload
↓
Parsing & Chunking
↓
Embedding Generation
↓
Qdrant Vector Storage
↓
Query Routing
↓
Dense + Sparse Retrieval
↓
RRF Fusion
↓
Cross-Encoder Reranking
↓
Grounded LLM Generation
↓
Answer + Citations + Metrics

---

## Tech Stack

| Layer        | Technologies                        |
| ------------ | ----------------------------------- |
| Frontend     | HTML, CSS, JavaScript               |
| Backend      | FastAPI, Python                     |
| Database     | SQLite                              |
| Vector Store | Qdrant                              |
| Parsing      | PyMuPDF                             |
| Chunking     | LangChain Recursive Splitter        |
| Embeddings   | BAAI/bge-small-en-v1.5              |
| Reranker     | BAAI/bge-reranker-base              |
| Retrieval    | BM25 + Dense Search                 |
| LLM          | Llama 3.3 70B Instruct (OpenRouter) |

---

## Project Structure

```text
virenraglab/
│
├── assets/
├── frontend/
├── user_uploads/
├── local_qdrant_db/
│
├── app.py
├── upload.py
├── ingest.py
├── embed.py
├── retrieve.py
├── retrieve_bm25.py
├── retrieve_reranked_hybrid.py
├── reranker.py
├── router.py
├── generate.py
├── database.py
│
├── requirements.txt
└── .env
```

---

## Quick Start

### Clone Repository

```bash
git clone https://github.com/VirensinIITBHU/virenraglab.git

cd virenraglab
```

### Create Virtual Environment

```bash
python -m venv .venv

source .venv/bin/activate
```

Windows:

```bash
.venv\Scripts\activate
```

### Install Dependencies

```bash
pip install -r requirements.txt
```

### Configure Environment Variables

```env
# Shared LLM key (users can also bring their own Groq/OpenRouter key in the UI)
GROQ_API_KEY=your_groq_key

# Models the shared key may be used with (comma-separated)
SERVER_MODELS=openai/gpt-oss-120b

QDRANT_URL=your_qdrant_url

QDRANT_API_KEY=your_qdrant_api_key

# App database (Supabase Postgres: Connect > Session pooler). Without it, a
# local SQLite file is used, which a Hugging Face Space wipes on restart.
DATABASE_URL=postgresql://...

# Login (Supabase Auth). Every API call except /health needs a logged-in user.
SUPABASE_URL=https://<project-ref>.supabase.co

# Only for local development: skip login and act as one "local-dev" user.
# AUTH_DISABLED=1
```

Each user only sees their own collections and chats. Vectors for a user's
collection are stored in a Qdrant collection named `u_<user id>__<name>`.

### Run Backend

```bash
uvicorn app:app --reload
```

### Run Tests

```bash
pip install -r requirements-dev.txt
pytest tests -m "not integration"                                  # fast unit tests
TEST_DATABASE_URL=postgresql://localhost/vrl_test pytest tests     # everything, on Postgres
```

The integration tests use the real embedding and reranker models on CPU, a local Qdrant and a fake OpenAI-compatible provider. One of them scans every table to check that no API key was ever stored.

### Launch Frontend

Open:

```text
frontend/index.html
```

Upload PDFs, create a collection, and start experimenting.

---

## Performance Highlights
### RAG Evaluation

| Metric              | Score  |
| ------------------- | ------ |
| Retrieval Recall@10 | 91.78% |
| Answer Similarity   | 84.52% |
| Faithfulness        | 82.93% |
| Context Precision   | 53.88% |

---

## Future Roadmap

### Phase 1 — Retrieval Playground

* ~~Configurable chunk sizes and overlap.~~ Done (Chunking lab).
* ~~Multiple chunking strategies.~~ Done (Chunking lab).
* Cache controls and benchmarking.

### Phase 2 — Model Agnostic RAG

* ✅ Groq and OpenRouter, bring your own key.
* ✅ A/B retrieval testing (pipeline switches plus eval run comparison).
* Ollama integration.
* Embedding model comparison.

### Phase 3 — Automated Evaluation

* ✅ Evaluation lab with an LLM judge (faithfulness, relevance, correctness).
* ✅ Cost-per-query tracking.
* ✅ Retrieval analytics (Hit@k, MRR, Recall@k, per-stage traces).
* RAGAS integration.

---

## Why This Project?

Most RAG systems operate as black boxes.

VirenRAGLab exposes the entire retrieval pipeline, allowing developers to understand, benchmark, and improve retrieval quality while delivering grounded document-based answers.

Built to explore the question:

> "What actually happens inside a production-grade RAG system?"
