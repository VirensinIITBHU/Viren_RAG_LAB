import { storage } from "./format";
import type { ChunkingConfig } from "./types";

export const EMBED_LIMIT = 512;
export const DEFAULT_CHUNKING: ChunkingConfig = {
  strategy: "recursive", chunk_size: 128, chunk_overlap: 20, min_chunk_tokens: 16, breakpoint_percentile: 90,
};
export const STRATEGIES = [
  { id: "recursive", label: "Recursive", hint: "Splits on paragraphs, then lines, then words until each piece fits. A good default.", overlap: true },
  { id: "fixed", label: "Fixed tokens", hint: "Equal token windows. Predictable, but cuts through sentences.", overlap: true },
  { id: "sentence", label: "Sentence", hint: "Packs whole sentences up to the chunk size.", overlap: true },
  { id: "paragraph", label: "Paragraph", hint: "Keeps paragraphs together and splits long ones by sentence.", overlap: false },
  { id: "semantic", label: "Semantic", hint: "Embeds each sentence and splits where the topic changes. Slower.", overlap: false },
  { id: "page", label: "Page", hint: "One chunk per page. Large chunks that often mix topics.", overlap: true },
];
export const strategyOf = (id: string) => STRATEGIES.find((s) => s.id === id) ?? { id, label: id, hint: "", overlap: false };

export function loadChunking(): ChunkingConfig {
  const saved = storage.get("vrl.chunking") as Partial<ChunkingConfig> | null;
  if (!saved || !STRATEGIES.some((s) => s.id === saved.strategy)) return DEFAULT_CHUNKING;
  return fixChunking({ ...DEFAULT_CHUNKING, ...saved });
}
export const saveChunking = (c: ChunkingConfig) => storage.set("vrl.chunking", c);

/** Keeps overlap and minimum size within what the backend accepts. */
export const fixChunking = (c: ChunkingConfig): ChunkingConfig => ({
  ...c,
  chunk_overlap: Math.min(c.chunk_overlap, Math.floor(c.chunk_size / 2)),
  min_chunk_tokens: c.min_chunk_tokens >= c.chunk_size ? Math.floor(c.chunk_size / 4) : c.min_chunk_tokens,
});

export function chunkingLabel(c: ChunkingConfig | null | undefined) {
  if (!c) return "Recursive, 500 characters";
  const s = strategyOf(c.strategy);
  const parts = [s.label, `${c.chunk_size} tokens`];
  if (s.overlap && c.chunk_overlap) parts.push(`${c.chunk_overlap} overlap`);
  if (c.strategy === "semantic") parts.push(`p${c.breakpoint_percentile}`);
  return parts.join(", ");
}
