export interface Collection { id: number; name: string; description: string | null; created_at: string }
export interface Session { id: number; title: string; collection_name: string | null; updated_at: string; created_at: string }
export interface Stats {
  documents: number; sessions: number; messages: number; document_list: string[]; created_at?: string; description?: string | null;
}
export interface Source {
  source_id?: string; paper_name?: string; chunk_id?: string | null; page?: string | number | null;
  score?: number; score_type?: string; content?: string;
}
export interface Usage {
  prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; estimated?: boolean; cost_partial?: boolean;
}
export interface LlmInfo { provider: string; provider_label?: string; model: string; key?: "server" | "user" }

export interface Candidate {
  rank: number; chunk_id: string | null; paper?: string; page?: number | null; score: number | null; score_type: string;
  snippet?: string; prev_rank?: number; bm25_rank?: number; dense_rank?: number;
}
export interface TraceStage {
  name: string; enabled: boolean; ms: number | null; count: number; items: Candidate[];
  method?: string; rrf_k?: number; model?: string; device?: string;
}
export interface LlmCall {
  kind: string; provider?: string; model?: string; usage?: Usage; cost: number | null; ms: number | null; ttft_ms?: number | null;
}
export interface Trace {
  query: string; route: string | null; llm?: LlmInfo; usage?: Usage; cost: number | null; prompt?: string; prompt_truncated?: number | boolean;
  router?: { source?: string; confidence?: number; latency_ms?: number; route?: string } | null;
  rewrite?: { rewritten: string; changed: boolean; ms: number | null; skipped: string | null } | null;
  stages: TraceStage[]; final: Candidate[]; llm_calls: LlmCall[]; timings?: { total_ms?: number }; error?: string | null;
  second_look?: { reason: string; first_answer: string };
}

export interface Message {
  id: string;
  serverId?: number | null;
  role: "user" | "assistant";
  content: string;
  status: "streaming" | "done" | "error";
  sources?: Source[];
  route?: string | null;
  clientMs?: number;
  usage?: Usage | null;
  cost?: number | null;
  llm?: LlmInfo | null;
  hasTrace?: boolean;
  trace?: Trace | null;
  traceError?: string | null;
  feedback?: number | null;
  /** Why the answer ended early, if it did. */
  interrupted?: string;
  /** The question to send again when a request failed. */
  query?: string;
  error?: string;
  aborted?: boolean;
}

export interface ChunkingConfig {
  strategy: string; chunk_size: number; chunk_overlap: number; min_chunk_tokens: number; breakpoint_percentile: number;
}
export interface DocumentDetail {
  filename: string; chunk_count: number; created_at: string; chunking: ChunkingConfig | null;
  chunk_metrics: { chunks: number; tokens: { mean: number; p95: number }; clean_start_pct: number; over_limit_pct: number } | null;
}
export interface Chunk { id: string; chunk_id: string | null; page: number | null; chars: number; tokens: number | null; text: string }
export interface MapPoint { chunk_id: string | null; document: string; page: number | null; text: string; xyz: [number, number, number] }
export interface EmbeddingMap { total: number; variance: number | null; points: MapPoint[] }

export interface ChunkMetrics {
  chunks: number; pages: number; doc_tokens: number;
  tokens: { mean: number; median: number; std: number; min: number; max: number; p95: number };
  histogram: { edges: number[]; counts: number[]; bin_width: number };
  over_limit_pct: number; tiny_pct: number; clean_start_pct: number; clean_end_pct: number; coverage_pct: number; duplication: number;
  size_cv: number; context_tokens_at_k: number; vector_bytes: number; chunking_ms: number | null;
  semantic?: { adjacent_similarity: number | null; cohesion: number | null; estimated_embed_s: number };
}
export interface ChunkPreview {
  documents: { paper_name: string; pages: number }[]; truncated: boolean; max_pages: number;
  results: {
    config: ChunkingConfig; metrics: ChunkMetrics;
    samples: { index: number; paper_name: string; page: number | null; tokens: number; overlap_chars: number; text: string; truncated: boolean }[];
  }[];
}

export interface Provider { id: string; label: string; keys_url: string; server_key: boolean; server_models: string[] }
export interface Model {
  id: string; name?: string; context_length?: number | null; pricing?: { input: number | null; output: number | null } | null; server_allowed?: boolean;
}
export interface UsageBucket { calls: number; prompt_tokens: number; completion_tokens: number; cost: number; unpriced_calls: number }
export interface UsageReport {
  total: UsageBucket; by_model: (UsageBucket & { provider: string; model: string })[]; by_day: (UsageBucket & { date: string })[];
  by_kind: Record<string, UsageBucket>;
}

export interface EvalSetSummary { id: number; name: string; items: number }
export interface EvalItem {
  id: number; question: string; expected_answer: string | null; expected_chunk_ids: string[] | null; expected_doc: string | null; source: string;
}
export type EvalSummary = Record<string, number | null | undefined>;
export interface EvalRun {
  id: number; name: string; status: string; summary: EvalSummary | null; progress: number; total: number; error: string | null; created_at: string;
  config: { pipeline_label?: string; llm?: LlmInfo; judge?: LlmInfo | null };
}
export interface EvalSet { id: number; name: string; collection_name: string; items: EvalItem[]; runs: EvalRun[] }
export interface EvalResult {
  id: number; question: string; expected_answer: string | null; answer: string | null; error?: string; latency_ms?: number; cost?: number | null;
  metrics?: Record<string, number | null | undefined>; judge?: { reason?: string; error?: string } | null;
}
export interface EvalComparison {
  a: EvalRun; b: EvalRun;
  items: { item_id: number; question: string; a: { metrics?: Record<string, number | null> } | null; b: { metrics?: Record<string, number | null> } | null }[];
}
