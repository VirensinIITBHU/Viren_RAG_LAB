"use client";

import { useEffect, useId, useRef, useState } from "react";
import { api, errorText, isAbort } from "@/lib/api";
import { chunkingLabel, DEFAULT_CHUNKING, EMBED_LIMIT, fixChunking, STRATEGIES, strategyOf } from "@/lib/chunking";
import { documentTitle, formatBytes, formatDuration, plural } from "@/lib/format";
import type { ChunkingConfig, ChunkMetrics, ChunkPreview } from "@/lib/types";
import { Figures } from "../ui/bits";
import { Histogram } from "./histogram";

const num = (v: number | null | undefined, digits = 0) => (v == null ? "–" : v.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits }));
const pct = (v: number) => `${num(v, v % 1 && v < 10 ? 1 : 0)}%`;

interface Metric { label: string; hint: string; value: (m: ChunkMetrics) => number | null | undefined; show: (m: ChunkMetrics) => string; best?: "low" | "high" }
const METRICS: Metric[] = [
  { label: "Chunks", hint: "Passages stored in the index", value: (m) => m.chunks, show: (m) => num(m.chunks) },
  { label: "Average size", hint: "Mean tokens per chunk", value: (m) => m.tokens.mean, show: (m) => `${num(m.tokens.mean)} tok` },
  { label: "Largest 5%", hint: "95% of chunks are at most this long", value: (m) => m.tokens.p95, show: (m) => `${num(m.tokens.p95)} tok` },
  { label: "Over 512", hint: "Longer than the embedding model reads; the rest of the text is cut off", value: (m) => m.over_limit_pct, show: (m) => pct(m.over_limit_pct), best: "low" },
  { label: "Tiny", hint: "Under 32 tokens: little context, more noise", value: (m) => m.tiny_pct, show: (m) => pct(m.tiny_pct), best: "low" },
  { label: "Size variation", hint: "Standard deviation ÷ mean. Lower is more even", value: (m) => m.size_cv, show: (m) => num(m.size_cv, 2), best: "low" },
  { label: "Clean starts", hint: "Chunks that begin at the start of a sentence", value: (m) => m.clean_start_pct, show: (m) => pct(m.clean_start_pct), best: "high" },
  { label: "Clean ends", hint: "Chunks that end at the end of a sentence", value: (m) => m.clean_end_pct, show: (m) => pct(m.clean_end_pct), best: "high" },
  { label: "Coverage", hint: "Share of the text that lands in at least one chunk", value: (m) => m.coverage_pct, show: (m) => pct(m.coverage_pct), best: "high" },
  { label: "Duplication", hint: "Chunk tokens ÷ document tokens. Above 1 is overlap", value: (m) => m.duplication, show: (m) => `${num(m.duplication, 2)}×`, best: "low" },
  { label: "Read per answer", hint: "Tokens the model reads with 5 passages", value: (m) => m.context_tokens_at_k, show: (m) => `${num(m.context_tokens_at_k)} tok` },
  { label: "Index size", hint: "Vector storage only", value: (m) => m.vector_bytes, show: (m) => formatBytes(m.vector_bytes) },
  { label: "Split time", hint: "Without embedding", value: (m) => m.chunking_ms, show: (m) => formatDuration(m.chunking_ms) },
];
const SEMANTIC: Metric[] = [
  { label: "Neighbour similarity", hint: "Similarity of consecutive chunks. Lower means more distinct", value: (m) => m.semantic?.adjacent_similarity, show: (m) => num(m.semantic?.adjacent_similarity, 2), best: "low" },
  { label: "Cohesion", hint: "Similarity of each chunk’s two halves. Higher means one topic per chunk", value: (m) => m.semantic?.cohesion, show: (m) => num(m.semantic?.cohesion, 2), best: "high" },
  { label: "Embedding time", hint: "Estimated from a timed sample", value: (m) => m.semantic?.estimated_embed_s, show: (m) => (m.semantic ? `${num(m.semantic.estimated_embed_s, 1)} s` : "–") },
];
const metricsFor = (r: ChunkPreview["results"][number]) => (r.metrics.semantic ? [...METRICS, ...SEMANTIC] : METRICS);

function warnings(m: ChunkMetrics) {
  return [
    m.over_limit_pct > 0 && `${pct(m.over_limit_pct)} of chunks are longer than the embedding model reads. Lower the chunk size.`,
    m.tiny_pct >= 15 && `${pct(m.tiny_pct)} of chunks are under 32 tokens. Raise the minimum size.`,
    m.clean_start_pct < 50 && `Only ${pct(m.clean_start_pct)} of chunks start at a sentence. Sentence, paragraph or semantic chunking does better.`,
    m.duplication > 1.35 && `Overlap repeats ${Math.round((m.duplication - 1) * 100)}% of the text. Try a smaller overlap.`,
    m.coverage_pct < 98 && `${pct(100 - m.coverage_pct)} of the text isn’t in any chunk.`,
  ].filter(Boolean) as string[];
}

export function ChunkingLab({ config, files, onChange }: { config: ChunkingConfig; files: File[]; onChange: (c: ChunkingConfig) => void }) {
  const [semantic, setSemantic] = useState(false);
  const [state, setState] = useState<{ busy?: "preview" | "compare"; error?: string; compare?: boolean; data?: ChunkPreview }>({});
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const strategy = strategyOf(config.strategy);
  const set = (patch: Partial<ChunkingConfig>) => onChange(fixChunking({ ...config, ...patch }));

  const run = async (compare: boolean) => {
    controller.current?.abort();
    const mine = (controller.current = new AbortController());
    setState({ busy: compare ? "compare" : "preview" });
    try {
      const configs = compare ? STRATEGIES.map((s) => ({ ...config, strategy: s.id })) : [config];
      setState({ compare, data: await api.previewChunks(files, configs, semantic, mine.signal) });
    } catch (e) {
      if (!isAbort(e)) setState({ error: errorText(e) });
    }
  };
  return (
    <div className="lab">
      <div className="choices" role="radiogroup" aria-label="Chunking strategy">
        {STRATEGIES.map((s) => <button key={s.id} type="button" role="radio" aria-checked={s.id === config.strategy} onClick={() => set({ strategy: s.id })}>{s.label}</button>)}
      </div>
      <p className="hint">{strategy.hint}</p>
      <div className="sliders">
        <Slider label="Chunk size" min={32} max={1024} step={16} value={config.chunk_size} onChange={(v) => set({ chunk_size: v })}
          hint={`About ${Math.round(config.chunk_size * 0.75)} words.${config.chunk_size > EMBED_LIMIT ? " Text past 512 tokens isn’t embedded." : ""}`} />
        {strategy.overlap && <Slider label="Overlap" min={0} max={Math.floor(config.chunk_size / 2)} step={4} value={config.chunk_overlap} onChange={(v) => set({ chunk_overlap: v })} hint="Tokens repeated from the previous chunk." />}
        {config.strategy === "semantic" && <Slider label="Breakpoint percentile" min={50} max={99} step={1} value={config.breakpoint_percentile} onChange={(v) => set({ breakpoint_percentile: v })} hint="Lower makes more, smaller chunks." />}
        {config.strategy !== "fixed" && <Slider label="Minimum size" min={0} max={Math.min(256, config.chunk_size - 16)} step={4} value={config.min_chunk_tokens} onChange={(v) => set({ min_chunk_tokens: v })} hint="Smaller pieces join the previous chunk." />}
      </div>
      <div className="row">
        <button type="button" className="button button-small" disabled={!files.length || Boolean(state.busy)} onClick={() => void run(false)}>Preview chunks</button>
        <button type="button" className="button button-small" disabled={!files.length || Boolean(state.busy)} onClick={() => void run(true)}>Compare strategies</button>
        <label className="check"><input type="checkbox" checked={semantic} onChange={(e) => setSemantic(e.target.checked)} />Topic metrics (slower)</label>
        {chunkingLabel(config) !== chunkingLabel(DEFAULT_CHUNKING) && <button type="button" className="link" onClick={() => onChange(DEFAULT_CHUNKING)}>Reset</button>}
      </div>
      {!files.length && <p className="hint">Choose PDFs above to preview how they’ll be split.</p>}
      <div aria-live="polite">
        {state.busy && <p className="muted">{state.busy === "compare" ? "Trying all six strategies…" : "Splitting…"}</p>}
        {state.error && <p className="error">{state.error}</p>}
      </div>
      {state.data && (state.compare ? <Comparison data={state.data} current={config.strategy} onUse={(s) => set({ strategy: s })} /> : <Preview data={state.data} />)}
    </div>
  );
}

function Slider({ label, hint, value, onChange, ...range }: { label: string; hint: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void }) {
  const id = useId();
  return (
    <div className="slider">
      <label htmlFor={id}>{label}</label><output htmlFor={id}>{value}</output>
      <input id={id} type="range" {...range} value={value} onChange={(e) => onChange(Number(e.target.value))} aria-describedby={`${id}h`} />
      <p className="hint" id={`${id}h`}>{hint}</p>
    </div>
  );
}

function Preview({ data }: { data: ChunkPreview }) {
  const r = data.results[0];
  const issues = warnings(r.metrics);
  return (
    <section>
      <h3>{chunkingLabel(r.config)}</h3>
      <p className="hint">{plural(data.documents.length, "document")}, {plural(r.metrics.pages, "page")}{data.truncated && `. Only the first ${data.max_pages} pages were used`}</p>
      {issues.length ? <ul className="issues">{issues.map((t) => <li key={t}>{t}</li>)}</ul> : <p>Chunk sizes fit the embedding model and boundaries look clean.</p>}
      <Figures items={metricsFor(r).map((d) => ({ label: d.label, value: d.show(r.metrics), title: d.hint }))} />
      <h4>Chunk length</h4>
      <Histogram data={r.metrics.histogram} />
      <h4>First {r.samples.length} chunks</h4>
      <p className="hint">Marked text repeats the end of the previous chunk.</p>
      <ol className="chunks">
        {r.samples.map((s) => {
          const overlap = Math.min(s.overlap_chars || 0, s.text.length);
          return (
            <li key={s.index}>
              <p className="hint">{documentTitle(s.paper_name)}{s.page != null && `, p. ${s.page}`}, {s.tokens} tokens</p>
              <p>{overlap > 0 && <mark>{s.text.slice(0, overlap)}</mark>}{s.text.slice(overlap)}{s.truncated && " …"}</p>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function Comparison({ data, current, onUse }: { data: ChunkPreview; current: string; onUse: (strategy: string) => void }) {
  const metrics = metricsFor(data.results[0]);
  const best = metrics.map((d) => {
    const values = data.results.map((r) => d.value(r.metrics)).filter((v): v is number => v != null);
    return !d.best || !values.length ? null : d.best === "low" ? Math.min(...values) : Math.max(...values);
  });
  return (
    <section>
      <p className="hint">Bold marks the best value in a row.</p>
      <div className="table-wrap"><table>
        <thead><tr><th />{data.results.map((r) => <th key={r.config.strategy} className="number">{strategyOf(r.config.strategy).label}</th>)}</tr></thead>
        <tbody>
          {metrics.map((d, i) => (
            <tr key={d.label}><th scope="row" title={d.hint}>{d.label}</th>{data.results.map((r) => <td key={r.config.strategy} className="number">{best[i] !== null && d.value(r.metrics) === best[i] ? <strong>{d.show(r.metrics)}</strong> : d.show(r.metrics)}</td>)}</tr>
          ))}
          <tr><td />{data.results.map((r) => <td key={r.config.strategy} className="number">{r.config.strategy === current ? "Selected" : <button type="button" className="link" onClick={() => onUse(r.config.strategy)}>Use</button>}</td>)}</tr>
        </tbody>
      </table></div>
    </section>
  );
}
