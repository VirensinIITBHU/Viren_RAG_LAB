import type { Session, Source } from "./types";

export const storage = {
  get(key: string): unknown {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? null : JSON.parse(raw);
    } catch {
      return null;
    }
  },
  set(key: string, value: unknown) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* private mode or full */
    }
  },
};

export const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** The backend sends naive UTC timestamps, so assume UTC when no zone is given. */
export function parseServerDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(/([zZ]|[+-]\d{2}:?\d{2})$/.test(value) ? value : `${value}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatBytes(bytes: number) {
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) {
    bytes /= 1024;
    i += 1;
  }
  return `${bytes.toFixed(bytes >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

export function formatDuration(ms: number | null | undefined) {
  if (ms == null || !Number.isFinite(ms)) return "–";
  if (ms >= 10_000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms >= 10) return `${Math.round(ms)} ms`;
  return `${ms.toFixed(1)} ms`;
}

export function formatCost(cost: number | null | undefined, partial = false) {
  if (cost == null) return "–";
  if (cost === 0) return "$0";
  const s = cost < 0.0001 ? "<$0.0001" : cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(3)}`;
  return partial ? `≥ ${s}` : s;
}

export const formatTokens = (n: number | null | undefined) =>
  n == null || !Number.isFinite(n) ? "–" : n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString();

/** Mirrors sanitize_collection_name in the backend. */
export const collectionSlug = (name: string) =>
  name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_").replace(/_+/g, "_");

export function collectionTitle(name: string | null | undefined) {
  const s = (name ?? "").replace(/[_-]+/g, " ").trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export const shortModel = (model: string | undefined) => (model ?? "").split("/").pop() ?? "";

/** "2005.11401v4" → "arXiv 2005.11401v4"; "my_paper.pdf" → "my paper" */
export function documentTitle(name: string | undefined) {
  const stem = (name ?? "").trim().replace(/\.pdf$/i, "");
  if (/^\d{4}\.\d{4,5}(v\d+)?$/i.test(stem)) return `arXiv ${stem}`;
  return stem.replace(/_+/g, " ").replace(/\s{2,}/g, " ").trim() || "Untitled document";
}

export function groupSessions(sessions: Session[], now = new Date()) {
  const groups = ["Today", "Yesterday", "Last 7 days", "Last 30 days", "Older"].map((label) => ({ label, items: [] as Session[] }));
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  for (const s of sessions) {
    const d = parseServerDate(s.updated_at) ?? parseServerDate(s.created_at) ?? now;
    const days = Math.round((midnight(now) - midnight(d)) / 86_400_000);
    groups[days <= 0 ? 0 : days === 1 ? 1 : days <= 7 ? 2 : days <= 30 ? 3 : 4].items.push(s);
  }
  return groups.filter((g) => g.items.length);
}

export const SCORE_TYPES: Record<string, { label: string; hint: string }> = {
  rerank: { label: "rerank", hint: "Cross-encoder relevance. Higher is more relevant." },
  rrf: { label: "RRF", hint: "Combined BM25 and dense rank. Higher is better." },
  bm25: { label: "BM25", hint: "Keyword match score. Higher is more relevant." },
  cosine: { label: "cosine", hint: "Embedding similarity, from −1 to 1." },
};

export const sourceTitle = (s: Source) => s.paper_name || "Unknown document";

/** Source numbers an answer cites, in any form the renderer accepts. */
export const citedSources = (markdown: string) =>
  new Set(Array.from(markdown.matchAll(/SOURCE[_ ]?(\d+)/gi), (m) => Number(m[1])));

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // No clipboard API on plain-http origins.
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

export function downloadJson(data: unknown, filename: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
