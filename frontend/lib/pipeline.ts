/** Retrieval settings: bounds, stages and presets. Mirrors PipelineConfig in pipeline.py. */

export interface Retrieval {
  router: boolean; rewrite: boolean; use_bm25: boolean; use_dense: boolean; use_fusion: boolean; use_rerank: boolean;
  bm25_k: number; dense_k: number; rrf_k: number; rerank_candidates: number; final_k: number;
}
export type StageKey = "router" | "rewrite" | "use_bm25" | "use_dense" | "use_fusion" | "use_rerank";
export type ParamKey = "bm25_k" | "dense_k" | "rrf_k" | "rerank_candidates" | "final_k";

export const PARAMS: { key: ParamKey; min: number; max: number; label: string; hint: string; stage?: StageKey }[] = [
  { key: "bm25_k", min: 1, max: 100, label: "BM25 results", hint: "Candidates from keyword search", stage: "use_bm25" },
  { key: "dense_k", min: 1, max: 100, label: "Dense results", hint: "Candidates from vector search", stage: "use_dense" },
  { key: "rrf_k", min: 1, max: 200, label: "RRF k", hint: "Higher values flatten the rank scores", stage: "use_fusion" },
  { key: "rerank_candidates", min: 1, max: 100, label: "Rerank pool", hint: "Fused results the cross-encoder reads", stage: "use_rerank" },
  { key: "final_k", min: 1, max: 20, label: "Passages to the model", hint: "What the answer is written from" },
];

export const STAGES: { key: StageKey; label: string; hint: string }[] = [
  { key: "router", label: "Query router", hint: "Skips retrieval for greetings and small talk" },
  { key: "rewrite", label: "Follow-up rewrite", hint: "Turns “what about it?” into a full question" },
  { key: "use_bm25", label: "BM25", hint: "Keyword search over every chunk" },
  { key: "use_dense", label: "Dense search", hint: "Meaning-based search with bge-small embeddings" },
  { key: "use_fusion", label: "RRF fusion", hint: "Merges both lists by rank. Off: alternates between them" },
  { key: "use_rerank", label: "Reranker", hint: "Re-scores candidates with bge-reranker. Slower, more precise" },
];

const ON = { router: true, rewrite: true, use_bm25: true, use_dense: true, use_fusion: true, use_rerank: true, rrf_k: 60 };
const K20 = { dense_k: 20, bm25_k: 20, rerank_candidates: 20, final_k: 5 };

export const PRESETS: { id: string; name: string; values: Retrieval }[] = [
  { id: "balanced", name: "Balanced", values: { ...ON, ...K20 } },
  { id: "fast", name: "Fast", values: { ...ON, dense_k: 10, bm25_k: 10, rerank_candidates: 10, final_k: 3 } },
  { id: "deep", name: "Deep", values: { ...ON, dense_k: 50, bm25_k: 50, rerank_candidates: 40, final_k: 8 } },
  { id: "norerank", name: "No rerank", values: { ...ON, ...K20, use_rerank: false } },
  { id: "bm25", name: "BM25 only", values: { ...ON, ...K20, use_dense: false, use_rerank: false } },
  { id: "dense", name: "Dense only", values: { ...ON, ...K20, use_bm25: false, use_rerank: false } },
];
export const DEFAULT_RETRIEVAL = PRESETS[0].values;

export const sameRetrieval = (a: Retrieval, b: Retrieval) => (Object.keys(b) as (keyof Retrieval)[]).every((k) => a[k] === b[k]);

export const fusionAvailable = (v: Retrieval) => v.use_bm25 && v.use_dense;

/** Whether a stage actually runs with these settings. */
export const stageOn = (v: Retrieval, key: StageKey) => v[key] && (key !== "use_fusion" || fusionAvailable(v));

/** Applies a change and keeps the pipeline valid; null if the change isn't allowed. */
export function changeRetrieval(current: Retrieval, patch: Partial<Retrieval>): Retrieval | null {
  const next = { ...current, ...patch };
  if (!next.use_bm25 && !next.use_dense) return null;
  if (next.use_rerank && next.final_k > next.rerank_candidates) next.final_k = next.rerank_candidates;
  return next;
}

/** Validates settings read from localStorage. */
export function parseRetrieval(saved: unknown): Retrieval {
  const out = { ...DEFAULT_RETRIEVAL };
  if (!saved || typeof saved !== "object") return out;
  const values = saved as Record<string, unknown>;
  for (const { key, min, max } of PARAMS) {
    const v = Number(values[key]);
    if (Number.isInteger(v) && v >= min && v <= max) out[key] = v;
  }
  for (const { key } of STAGES) if (typeof values[key] === "boolean") out[key] = values[key];
  if (!out.use_bm25 && !out.use_dense) out.use_bm25 = true;
  return out;
}

export const toPipeline = (v: Retrieval) => ({
  bm25: { enabled: v.use_bm25, k: v.bm25_k },
  dense: { enabled: v.use_dense, k: v.dense_k },
  fusion: { enabled: v.use_fusion, rrf_k: v.rrf_k },
  rerank: { enabled: v.use_rerank, candidates: v.rerank_candidates },
  final_k: v.final_k,
  rewrite: v.rewrite,
  router: v.router,
});

/** "BM25 + Dense → RRF → Rerank" */
export function describePipeline(v: Retrieval) {
  const parts = [[v.use_bm25 && "BM25", v.use_dense && "Dense"].filter(Boolean).join(" + ")];
  if (fusionAvailable(v)) parts.push(v.use_fusion ? "RRF" : "Interleave");
  if (v.use_rerank) parts.push("Rerank");
  return parts.join(" → ");
}
