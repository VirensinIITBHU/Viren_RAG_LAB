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

/** Retrieval tuning bounds. Mirrors the backend PipelineConfig. */
export const RETRIEVAL_LIMITS = Object.freeze({
    bm25_k: { min: 1, max: 100, label: "BM25 top-k", hint: "Candidates from sparse keyword search", stage: "use_bm25" },
    dense_k: { min: 1, max: 100, label: "Dense top-k", hint: "Candidates from vector search (Qdrant)", stage: "use_dense" },
    rrf_k: { min: 1, max: 200, label: "RRF k", hint: "Rank-fusion constant: higher flattens the score curve", stage: "use_fusion" },
    rerank_candidates: { min: 1, max: 100, label: "Rerank candidates", hint: "Top fused results sent to the cross-encoder", stage: "use_rerank" },
    final_k: { min: 1, max: 20, label: "Final top-k", hint: "Chunks passed to the LLM as context", stage: null },
});

/** Pipeline stages that can be switched on and off. */
export const PIPELINE_STAGES = Object.freeze([
    { key: "router", label: "Query router", hint: "Skip retrieval for greetings and small talk" },
    { key: "rewrite", label: "Follow-up rewrite", hint: "Turn \"what about it?\" into a standalone question" },
    { key: "use_bm25", label: "BM25 sparse search", hint: "Keyword matching over all chunks" },
    { key: "use_dense", label: "Dense vector search", hint: "Semantic similarity with bge-small embeddings" },
    { key: "use_fusion", label: "RRF fusion", hint: "Merge both result lists by rank (off: interleave them)", needs: ["use_bm25", "use_dense"] },
    { key: "use_rerank", label: "Cross-encoder rerank", hint: "Re-score candidates with bge-reranker (slower, more precise)" },
]);

const ALL_ON = { router: true, rewrite: true, use_bm25: true, use_dense: true, use_fusion: true, use_rerank: true, rrf_k: 60 };

export const RETRIEVAL_PRESETS = Object.freeze({
    fast: { name: "Fast", desc: "Low latency", values: { ...ALL_ON, dense_k: 10, bm25_k: 10, rerank_candidates: 10, final_k: 3 } },
    balanced: { name: "Balanced", desc: "Default", values: { ...ALL_ON, dense_k: 20, bm25_k: 20, rerank_candidates: 20, final_k: 5 } },
    deep: { name: "Deep", desc: "Max recall", values: { ...ALL_ON, dense_k: 50, bm25_k: 50, rerank_candidates: 40, final_k: 8 } },
    bm25: { name: "BM25 only", desc: "Keyword baseline", values: { ...ALL_ON, use_dense: false, use_rerank: false, dense_k: 20, bm25_k: 20, rerank_candidates: 20, final_k: 5 } },
    dense: { name: "Dense only", desc: "Semantic baseline", values: { ...ALL_ON, use_bm25: false, use_rerank: false, dense_k: 20, bm25_k: 20, rerank_candidates: 20, final_k: 5 } },
    norerank: { name: "No rerank", desc: "Hybrid, fast", values: { ...ALL_ON, use_rerank: false, dense_k: 20, bm25_k: 20, rerank_candidates: 20, final_k: 5 } },
});

export const DEFAULT_RETRIEVAL = RETRIEVAL_PRESETS.balanced.values;

/** True when a stage switch can't apply with the current settings. */
export function stageUnavailable(stage, values) {
    return (stage.needs || []).some((dep) => !values[dep]);
}

/** Converts UI retrieval settings to the backend PipelineConfig shape. */
export function toPipeline(v) {
    return {
        bm25: { enabled: Boolean(v.use_bm25), k: v.bm25_k },
        dense: { enabled: Boolean(v.use_dense), k: v.dense_k },
        fusion: { enabled: Boolean(v.use_fusion), rrf_k: v.rrf_k },
        rerank: { enabled: Boolean(v.use_rerank), candidates: v.rerank_candidates },
        final_k: v.final_k,
        rewrite: Boolean(v.rewrite),
        router: Boolean(v.router),
    };
}

/** Human-readable pipeline, e.g. "BM25 + Dense → RRF → Rerank". */
export function describePipeline(v) {
    const retrievers = [v.use_bm25 && "BM25", v.use_dense && "Dense"].filter(Boolean);
    const parts = [retrievers.join(" + ") || "No retriever"];
    if (retrievers.length === 2) parts.push(v.use_fusion ? "RRF" : "Interleave");
    if (v.use_rerank) parts.push("Rerank");
    return parts.join(" → ");
}
