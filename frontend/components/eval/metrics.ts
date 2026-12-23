import type { EvalRun, EvalSummary } from "@/lib/types";

export interface EvalMetric { key: string; label: string; hint: string; percent: boolean; item?: string }
export const METRICS: EvalMetric[] = [
  { key: "hit", label: "Hit rate", hint: "The passage a question was written from is among those found", percent: true },
  { key: "mrr", label: "MRR", hint: "Mean reciprocal rank: 1 when the right passage is always first", percent: false, item: "rr" },
  { key: "doc_hit", label: "Document hit rate", hint: "The expected document is among those found", percent: true },
  { key: "faithfulness", label: "Faithfulness", hint: "Claims backed by the passages, scored by a model", percent: true },
  { key: "relevance", label: "Relevance", hint: "The answer addresses the question, scored by a model", percent: true },
  { key: "correctness", label: "Correctness", hint: "Agreement with the expected answer, scored by a model", percent: true },
  { key: "citation_validity", label: "Valid citations", hint: "Cited source numbers that exist", percent: true },
];

export const show = (m: EvalMetric, v: number | null | undefined) => (v == null ? "–" : m.percent ? `${Math.round(v * 100)}%` : v.toFixed(2));
export const itemValue = (m: EvalMetric, metrics: Record<string, number | null | undefined> | null | undefined) => metrics?.[m.item ?? m.key];
export const isActive = (r: EvalRun) => r.status === "queued" || r.status === "running";
export const runCost = (s: EvalSummary | null) => (s && (s.cost != null || s.judge_cost != null) ? (s.cost ?? 0) + (s.judge_cost ?? 0) : null);
