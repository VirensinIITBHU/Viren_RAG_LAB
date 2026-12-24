"use client";

import { copyText, documentTitle, downloadJson, formatCost, formatDuration, formatTokens, SCORE_TYPES, shortModel } from "@/lib/format";
import type { Candidate, Trace, TraceStage } from "@/lib/types";
import { Figures, Section } from "../ui/bits";
import { toast } from "../ui/overlays";

const STAGE: Record<string, string> = { bm25: "BM25", dense: "Dense search", fusion: "Fusion", rerank: "Reranker" };

function stageName(s: TraceStage) {
  if (s.name === "fusion" && s.method === "rrf") return `RRF fusion (k = ${s.rrf_k})`;
  if (s.name === "fusion" && s.method === "interleave") return "Interleaved lists";
  return STAGE[s.name] ?? s.name;
}

function timings(trace: Trace) {
  const rows: { label: string; ms: number; note?: string }[] = [];
  const add = (label: string, ms: number | null | undefined, note?: string) => ms != null && Number.isFinite(ms) && rows.push({ label, ms, note });
  if (trace.router?.source !== "DISABLED") add("Routing", trace.router?.latency_ms);
  const calls = trace.llm_calls ?? [];
  calls.filter((c) => c.kind === "rewrite").forEach((c) => add("Question rewrite", c.ms));
  trace.stages?.filter((s) => s.enabled).forEach((s) => add(STAGE[s.name] ?? s.name, s.ms));
  calls.filter((c) => c.kind === "generate").forEach((c) => add("Writing the answer", c.ms, c.ttft_ms ? `first word after ${formatDuration(c.ttft_ms)}` : undefined));
  return rows;
}

export function TraceView({ trace, clientMs, filename }: { trace: Trace; clientMs?: number; filename: string }) {
  const usage = trace.usage ?? {};
  const used = new Set((trace.final ?? []).map((f) => String(f.chunk_id)));
  const rows = timings(trace);
  const longest = Math.max(1, ...rows.map((r) => r.ms));
  const searched = (trace.route ?? "").toUpperCase() !== "CHAT";
  const calls = trace.llm_calls ?? [];
  return (
    <div className="trace">
      <Figures items={[
        { label: "Time", value: formatDuration(clientMs ?? trace.timings?.total_ms), title: clientMs ? "Measured in your browser" : "Measured on the server" },
        { label: "Tokens", value: formatTokens(usage.total_tokens), note: usage.total_tokens ? `${formatTokens(usage.prompt_tokens)} in, ${formatTokens(usage.completion_tokens)} out${usage.estimated ? " (estimate)" : ""}` : undefined },
        { label: "Cost", value: formatCost(trace.cost, usage.cost_partial), note: trace.cost == null ? "No price for this model" : "From list prices" },
      ]} />
      {trace.error && <p className="notice notice-error">{trace.error}</p>}
      {rows.length > 0 && (
        <Section title="Where the time went">
          <ul className="bars">
            {rows.map((r, i) => (
              <li key={i}>
                <span>{r.label}</span><span className="number">{formatDuration(r.ms)}</span>
                <span className="bar"><span style={{ width: `${Math.max(0.5, (r.ms / longest) * 100)}%` }} /></span>
                {r.note && <span className="hint">{r.note}</span>}
              </li>
            ))}
          </ul>
        </Section>
      )}
      <Section title="Question">
        <dl className="facts">
          <dt>Asked</dt><dd>{trace.query}</dd>
          {trace.rewrite && <><dt>Searched as</dt><dd>{trace.rewrite.changed ? trace.rewrite.rewritten : `Unchanged${trace.rewrite.skipped ? ` (${trace.rewrite.skipped})` : ""}`}</dd></>}
          <dt>Router</dt><dd>{searched ? "Search the documents" : "Answer without searching"}{trace.router?.source ? ` (${trace.router.source.toLowerCase()}, ${Math.round((trace.router.confidence ?? 0) * 100)}% sure)` : ""}</dd>
        </dl>
      </Section>
      {trace.second_look && (
        <Section title="Second search">
          <p>{trace.second_look.reason}</p>
          <details><summary>First answer</summary><p>{trace.second_look.first_answer}</p></details>
        </Section>
      )}
      {searched && trace.stages?.length > 0 && (
        <Section title="Search steps" aside={<span className="hint">{trace.final?.length ?? 0} passages reached the model</span>}>
          {trace.stages.map((s) => <Stage key={s.name} stage={s} used={used} />)}
        </Section>
      )}
      {calls.length > 0 && (
        <Section title="Model calls">
          <div className="table-wrap"><table>
            <thead><tr><th>Call</th><th>Model</th><th className="number">In</th><th className="number">Out</th><th className="number">Cost</th></tr></thead>
            <tbody>{calls.map((c, i) => (
              <tr key={i}><td>{c.kind}</td><td title={c.model}>{shortModel(c.model)}</td><td className="number">{formatTokens(c.usage?.prompt_tokens)}</td><td className="number">{formatTokens(c.usage?.completion_tokens)}</td><td className="number">{formatCost(c.cost)}</td></tr>
            ))}</tbody>
          </table></div>
        </Section>
      )}
      {trace.prompt && (
        <Section title="Prompt">
          <details><summary>Show the exact prompt ({trace.prompt.length.toLocaleString()} characters{trace.prompt_truncated ? ", shortened" : ""})</summary><pre>{trace.prompt}</pre></details>
        </Section>
      )}
      <div className="row">
        <button type="button" className="button button-small" onClick={async () => toast((await copyText(JSON.stringify(trace, null, 2))) ? "Trace copied." : "Couldn’t copy the trace.")}>Copy JSON</button>
        <button type="button" className="button button-small" onClick={() => downloadJson(trace, filename)}>Download JSON</button>
      </div>
    </div>
  );
}

function Stage({ stage, used }: { stage: TraceStage; used: Set<string> }) {
  if (!stage.enabled)
    return <div className="stage"><div className="stage-head muted"><span>{stageName(stage)}</span><span>{stage.method === "single-retriever" ? "Not needed" : "Off"}</span></div></div>;
  const items = stage.items ?? [];
  const kind = SCORE_TYPES[items[0]?.score_type ?? ""];
  return (
    <details className="stage">
      <summary className="stage-head"><span>{stageName(stage)}</span><span className="muted">{stage.count} results{stage.ms != null && `, ${formatDuration(stage.ms)}`}</span></summary>
      {stage.model && <p className="hint">{stage.model} on {stage.device}</p>}
      {kind && <p className="hint">{kind.label}: {kind.hint}</p>}
      <ol className="candidates">{items.map((c, i) => <Row key={i} item={c} used={used.has(String(c.chunk_id))} />)}</ol>
    </details>
  );
}

function Row({ item, used }: { item: Candidate; used: boolean }) {
  const moved = item.prev_rank ? item.prev_rank - item.rank : 0;
  const origin = [item.bm25_rank && `BM25 #${item.bm25_rank}`, item.dense_rank && `dense #${item.dense_rank}`].filter(Boolean).join(", ");
  return (
    <li data-used={used || undefined} title={used ? "Sent to the model" : undefined}>
      <span className="number">{item.rank}</span>
      <span>
        {documentTitle(item.paper)}{item.page != null && `, p. ${item.page}`}
        {item.snippet && <span className="hint clamp">{item.snippet}</span>}
        <span className="hint">{moved ? `${moved > 0 ? "Up" : "Down"} ${Math.abs(moved)} from #${item.prev_rank}` : origin}</span>
      </span>
      <span className="number">{item.score == null ? "–" : item.score.toFixed(3)}</span>
    </li>
  );
}
