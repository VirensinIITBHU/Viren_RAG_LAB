/**
 * Frozen application config, derived from the runtime `window.VRL_CONFIG`
 * (see /config.js) with safe defaults.
 */
const raw = window.VRL_CONFIG || {};

function num(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const config = Object.freeze({
    apiBase: String(raw.API_BASE || window.location.origin).replace(/\/+$/, ""),
    requestTimeoutMs: num(raw.REQUEST_TIMEOUT_MS, 30000),
    chatTimeoutMs: num(raw.CHAT_TIMEOUT_MS, 180000),
    uploadTimeoutMs: num(raw.UPLOAD_TIMEOUT_MS, 900000),
    maxUploadFileMb: num(raw.MAX_UPLOAD_FILE_MB, 50),
    maxUploadFiles: num(raw.MAX_UPLOAD_FILES, 20),
    healthIntervalMs: num(raw.HEALTH_INTERVAL_MS, 60000),
    supabaseUrl: String(raw.SUPABASE_URL || "").trim().replace(/\/+$/, ""),
    supabaseKey: String(raw.SUPABASE_PUBLISHABLE_KEY || raw.SUPABASE_ANON_KEY || "").trim(),
});

/** Retrieval tuning bounds. Mirrors the backend ChatRequest model. */
export const RETRIEVAL_LIMITS = Object.freeze({
    dense_k: { min: 1, max: 100, label: "Dense top-k", hint: "Candidates from vector search (Qdrant)" },
    bm25_k: { min: 1, max: 100, label: "BM25 top-k", hint: "Candidates from sparse keyword search" },
    rerank_candidates: { min: 1, max: 100, label: "Rerank candidates", hint: "Fused (RRF) results sent to the cross-encoder" },
    final_k: { min: 1, max: 20, label: "Final top-k", hint: "Chunks passed to the LLM as context" },
});

export const RETRIEVAL_PRESETS = Object.freeze({
    fast: { name: "Fast", desc: "Low latency", values: { dense_k: 10, bm25_k: 10, rerank_candidates: 10, final_k: 3 } },
    balanced: { name: "Balanced", desc: "Default", values: { dense_k: 20, bm25_k: 20, rerank_candidates: 20, final_k: 5 } },
    deep: { name: "Deep", desc: "Max recall", values: { dense_k: 50, bm25_k: 50, rerank_candidates: 40, final_k: 8 } },
});

export const DEFAULT_RETRIEVAL = RETRIEVAL_PRESETS.balanced.values;
