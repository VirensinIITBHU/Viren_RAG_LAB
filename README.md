# VirenRAGLab

<img src="./assets/VirenRAGLabLOGO.png" alt="" width="120" align="right"/>

Ask questions about your PDFs, get answers that cite the exact passages they come from, and see how each answer was found: what every search step returned, how long it took, what it cost, and the prompt the model received.

![A chat with cited passages](./assets/chat.png)

![The map: every passage as a point, with the ones behind the answer marked](./assets/map.png)

## What it does

- **Hybrid retrieval.** BM25 and dense search, merged with reciprocal rank fusion and re-scored by a cross-encoder. Every step can be switched off or tuned.
- **Traces.** Each answer keeps its candidates and ranks per step, timings, model calls, tokens, cost and prompt. Export as JSON.
- **Map.** A collection's embeddings in 3D (three.js), with the passages behind the selected answer marked.
- **Chunking lab.** Six strategies. Preview and compare them on your own PDFs before indexing.
- **Evaluation.** Write, import or generate test questions, run them against any settings and model, and compare runs on hit rate, MRR, faithfulness, relevance, correctness, time and cost.
- **Your own key.** Any Groq or OpenRouter model. The key stays in the browser; the server never stores or logs it.
- **Accounts.** Supabase login with guest access. People only see their own collections.

![Architecture](./assets/arch.png)

## Run it with Docker

Needs Docker with Compose, about 4 GB of memory and 6 GB of disk. The models are baked into the image.

```bash
cp .env.example .env    # set the two passwords; for local use also AUTH_DISABLED=1
docker compose up -d --build
```

Open http://localhost:3000. Without `GROQ_API_KEY` in `.env`, choose a model and paste your own key in the app.

| Service  | What it is | Reachable from outside |
| -------- | ---------- | ---------------------- |
| `web`    | Next.js app; forwards `/api` to the backend | localhost only, port `WEB_PORT` |
| `api`    | FastAPI, embeddings and reranker on CPU | no |
| `db`     | Postgres: accounts' collections, chats, traces | no |
| `qdrant` | Vectors | no |

### On a server

1. Set `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY`, leave `AUTH_DISABLED` out, and set `APP_URL` to the public address.
2. In Supabase, under Authentication > URL Configuration, allow `https://<your site>/login.html` as a redirect URL.
3. Put a TLS proxy (Caddy, nginx, Traefik) in front of the `web` port. Turn response buffering off, or answers arrive all at once, and allow request bodies of 1 GB.
4. Back up the `db-data` and `qdrant-data` volumes together.

Run one `api` container: rate limits, the BM25 cache and running evaluations live in its memory. `GET /health` says the process is up; `GET /ready` also checks the models, Postgres and Qdrant.

## The hosted version

- **Backend:** a Hugging Face Space with the Gradio SDK, which ZeroGPU hardware requires. The Space installs `requirements.txt` and has its own `app.py`, where `gr.Server` replaces `FastAPI`. When copying backend files there, include the modules `logs.py` and `limits.py`, and keep that entry point.
- **Frontend:** Vercel, with `frontend` as the root directory. It works without variables: it calls the Space directly, because Vercel limits upload size. `PUBLIC_API_URL`, `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` override the defaults in `frontend/lib/server-config.ts`. The Space's `ALLOWED_ORIGINS` must include the site's address.

The Docker image installs `requirements.lock`, generated from `requirements-docker.txt`, and doesn't use `requirements.txt`.

## Develop

```bash
# Backend: http://localhost:8000. Uses SQLite and a local Qdrant folder unless DATABASE_URL and QDRANT_URL are set.
python -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt
AUTH_DISABLED=1 uvicorn app:app --reload

# Frontend: http://localhost:3000
cd frontend && npm install && AUTH_DISABLED=1 npm run dev
```

```bash
pytest tests -m "not integration"      # fast
pytest tests                           # with the real models; TEST_DATABASE_URL=postgresql://… for Postgres
cd frontend && npm run typecheck && npm run lint && npm test

# The whole stack in a browser, with a fake model provider
AUTH_DISABLED=1 docker compose -f compose.yaml -f compose.test.yaml up -d --build --wait
cd frontend && npm run e2e
```

| Path | Contents |
| ---- | -------- |
| `app.py`, `chat_stream.py`, `eval_api.py`, `observability.py` | API routes |
| `pipeline.py`, `retrieve*.py`, `reranker.py`, `router.py` | Retrieval |
| `upload.py`, `ingest.py`, `chunking.py`, `embed.py` | PDFs to vectors |
| `llm.py`, `pricing.py`, `tracing.py`, `evals.py` | Model calls, cost, traces, scoring |
| `frontend/app` | Pages and the `/api` proxy |
| `frontend/components`, `frontend/lib` | Interface and state |

**Stack:** Next.js, React, TypeScript, three.js, FastAPI, Postgres, Qdrant, PyMuPDF, bge-small-en-v1.5, bge-reranker-base.

## Results

| Metric              | Score  |
| ------------------- | ------ |
| Retrieval Recall@10 | 91.78% |
| Answer similarity   | 84.52% |
| Faithfulness        | 82.93% |
| Context precision   | 53.88% |

## Next

Ollama support, comparing embedding models, and RAGAS metrics.
