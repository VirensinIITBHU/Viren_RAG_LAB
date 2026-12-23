"use client";

import { useEffect, useState } from "react";
import { api, errorText } from "@/lib/api";
import { formatCost, formatDuration, parseServerDate } from "@/lib/format";
import { llmKeyHeaders, llmRequest, modelLabel } from "@/lib/llm-settings";
import { describePipeline, toPipeline } from "@/lib/pipeline";
import { useStore } from "@/lib/store";
import type { EvalComparison, EvalResult, EvalRun, EvalSet, Trace } from "@/lib/types";
import { openModelDialog } from "../model-dialog";
import { RetrievalSettings } from "../panel/settings";
import { TraceView } from "../panel/trace";
import { Figures, Progress } from "../ui/bits";
import { confirmDialog, Dialog, openModal } from "../ui/overlays";
import { attempt } from "./attempt";
import { isActive, itemValue, METRICS, runCost, show } from "./metrics";

const STATUS: Record<string, string> = { queued: "Waiting", running: "Running", done: "Finished", failed: "Failed", cancelled: "Cancelled", interrupted: "Interrupted" };
const COLUMNS = METRICS.filter((m) => ["hit", "mrr", "faithfulness"].includes(m.key));

export function Runs({ set, reload }: { set: EvalSet; reload: () => Promise<void> }) {
  const retrieval = useStore((s) => s.retrieval);
  const llm = useStore((s) => s.llm);
  const [judge, setJudge] = useState(true);
  const [busy, setBusy] = useState(false);
  const [chosen, setChosen] = useState<number | null>(null);
  const [compare, setCompare] = useState<number[]>([]);
  const run = set.runs.find((r) => r.id === chosen) ?? set.runs[0];
  const pair = compare.filter((id) => set.runs.some((r) => r.id === id));

  const start = async () => {
    setBusy(true);
    await attempt(async () => {
      const created = await api.startRun({ set_id: set.id, llm: llmRequest(llm), pipeline: toPipeline(retrieval), use_judge: judge }, llmKeyHeaders(llm));
      await reload();
      setChosen(created.id);
    });
    setBusy(false);
  };
  const openComparison = () => attempt(async () => {
    const [a, b] = [...pair].sort((x, y) => x - y);
    const data = await api.compareRuns(a, b);
    void openModal((close) => <Comparison data={data} close={() => close()} />);
  });
  const changeRetrieval = () => void openModal((close) => <Dialog title="Retrieval" onClose={() => close()}><RetrievalSettings /></Dialog>);
  return (
    <>
      <div className="new-run">
        <dl className="facts">
          <dt>Retrieval</dt><dd>{describePipeline(retrieval)}, top {retrieval.final_k} <button className="link" onClick={changeRetrieval}>Change</button></dd>
          <dt>Model</dt><dd>{modelLabel(llm)} <button className="link" onClick={openModelDialog}>Change</button></dd>
        </dl>
        <label className="check" title="One more model call per question, to score faithfulness, relevance and correctness"><input type="checkbox" checked={judge} onChange={(e) => setJudge(e.target.checked)} />Score answers with a model</label>
        <button className="button button-primary" disabled={busy || !set.items.length} onClick={() => void start()}>{set.items.length ? `Run ${set.items.length} ${set.items.length === 1 ? "question" : "questions"}` : "Add questions first"}</button>
      </div>
      {set.runs.length > 0 && (
        <>
          <div className="row toolbar"><button className="button button-small" disabled={pair.length !== 2} onClick={() => void openComparison()}>Compare</button><span className="hint">Tick two runs to compare them.</span></div>
          <div className="table-wrap"><table>
            <thead><tr><th><span className="sr-only">Compare</span></th><th>Run</th><th>Status</th>{COLUMNS.map((m) => <th key={m.key} className="number" title={m.hint}>{m.label}</th>)}<th className="number">Median time</th><th className="number">Cost</th></tr></thead>
            <tbody>{set.runs.map((r) => (
              <tr key={r.id} aria-selected={r === run}>
                <td><input type="checkbox" aria-label={`Compare ${r.name}`} checked={pair.includes(r.id)} onChange={(e) => setCompare(e.target.checked ? [...pair, r.id].slice(-2) : pair.filter((x) => x !== r.id))} /></td>
                <td className="wide-cell"><button className="link" onClick={() => setChosen(r.id)}>{r.name}</button><span className="hint">{parseServerDate(r.created_at)?.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</span></td>
                <td>{isActive(r) ? `${r.progress} of ${r.total}` : (STATUS[r.status] ?? r.status)}</td>
                {COLUMNS.map((m) => <td key={m.key} className="number">{show(m, r.summary?.[m.key])}</td>)}
                <td className="number">{formatDuration(r.summary?.latency_p50_ms)}</td><td className="number">{formatCost(runCost(r.summary))}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </>
      )}
      {run && <RunDetail key={run.id} run={run} reload={reload} />}
    </>
  );
}

function RunDetail({ run, reload }: { run: EvalRun; reload: () => Promise<void> }) {
  const [results, setResults] = useState<EvalResult[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    api.runResults(run.id).then((r) => current && setResults(r.results), (e) => current && setError(errorText(e)));
    return () => {
      current = false;
    };
  }, [run.id, run.progress, run.status]);
  const s = run.summary ?? {};
  const active = isActive(run);
  const remove = async () => {
    if ((await confirmDialog({ title: "Delete this run?", description: "Its results and traces are deleted for good.", action: "Delete run" })) && (await attempt(() => api.deleteRun(run.id)))) await reload();
  };
  const facts = [run.config.pipeline_label, run.config.llm?.model, run.config.judge && `scored by ${run.config.judge.model}`, s.latency_p95_ms && `95% answered within ${formatDuration(s.latency_p95_ms)}`, s.errors && `${s.errors} failed`];
  return (
    <section className="run-detail">
      <div className="section-head"><h3>{run.name}</h3>{active ? <button className="button button-small" onClick={() => void attempt(() => api.cancelRun(run.id))}>Cancel run</button> : <button className="button button-small" onClick={() => void remove()}>Delete run</button>}</div>
      <p className="hint">{facts.filter(Boolean).join(", ")}</p>
      {active && <Progress label={`${run.progress} of ${run.total} questions`} value={run.total ? run.progress / run.total : 0} />}
      {run.error && <p className="notice notice-error">{run.error}</p>}
      {run.summary && <Figures items={METRICS.map((m) => ({ label: m.label, title: m.hint, value: show(m, s[m.key]), note: s[`${m.key}_n`] != null ? `${s[`${m.key}_n`]} scored` : undefined }))} />}
      {error && <p className="error">{error}</p>}
      {results.length > 0 && (
        <div className="table-wrap"><table>
          <thead><tr><th>Question</th><th className="number">Found</th><th className="number">Faithful</th><th className="number">Relevant</th><th className="number">Time</th><th className="number">Cost</th></tr></thead>
          <tbody>{results.map((r) => (
            <tr key={r.id}>
              <td className="wide-cell"><button className="link" onClick={() => void openModal((close) => <Result result={r} close={() => close()} />)}>{r.question}</button>{r.error && <span className="error">{r.error}</span>}</td>
              <td className="number">{r.metrics?.hit == null ? "–" : r.metrics.hit ? `Yes${r.metrics.rr ? `, #${Math.round(1 / r.metrics.rr)}` : ""}` : "No"}</td>
              {(["faithfulness", "relevance"] as const).map((k) => <td key={k} className="number">{r.metrics?.[k] == null ? "–" : `${Math.round(r.metrics[k]! * 100)}%`}</td>)}
              <td className="number">{formatDuration(r.latency_ms)}</td><td className="number">{formatCost(r.cost)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </section>
  );
}

function Result({ result: r, close }: { result: EvalResult; close: () => void }) {
  const [trace, setTrace] = useState<Trace | string | null>(null);
  const measured = METRICS.filter((m) => itemValue(m, r.metrics) != null);
  const load = () => trace === null && void api.resultTrace(r.id).then(setTrace, (e) => setTrace(errorText(e)));
  return (
    <Dialog title={r.question} wide onClose={close}>
      {r.error && <p className="notice notice-error">{r.error}</p>}
      {measured.length > 0 && <Figures items={measured.map((m) => ({ label: m.item === "rr" ? "Reciprocal rank" : m.label, title: m.hint, value: show(m, itemValue(m, r.metrics)) }))} />}
      <h3>Answer</h3><p className="pre-line">{r.answer || "–"}</p>
      {r.expected_answer && <><h3>Expected answer</h3><p className="pre-line">{r.expected_answer}</p></>}
      {(r.judge?.reason || r.judge?.error) && <><h3>Why it scored this way</h3><p>{r.judge.reason ?? r.judge.error}</p></>}
      <details onToggle={(e) => e.currentTarget === e.target && e.currentTarget.open && load()}>
        <summary>Trace</summary>
        {trace === null ? <p className="muted">Loading…</p> : typeof trace === "string" ? <p className="error">{trace}</p> : <TraceView trace={trace} filename={`eval-result-${r.id}.json`} />}
      </details>
    </Dialog>
  );
}

function Comparison({ data: { a, b, items }, close }: { data: EvalComparison; close: () => void }) {
  const sa = a.summary ?? {};
  const sb = b.summary ?? {};
  const changed = items.filter((i) => (i.a?.metrics?.hit ?? null) !== (i.b?.metrics?.hit ?? null));
  const difference = (x?: number | null, y?: number | null, percent = true) => {
    if (x == null || y == null) return "–";
    const d = y - x;
    return Math.abs(d) < 0.005 ? "Same" : `${d > 0 ? "+" : "−"}${percent ? `${Math.round(Math.abs(d) * 100)} pts` : Math.abs(d).toFixed(2)}`;
  };
  return (
    <Dialog title="Compare runs" wide onClose={close}>
      <div className="table-wrap"><table>
        <thead><tr><th /><th className="number">{a.name}</th><th className="number">{b.name}</th><th className="number">Change</th></tr></thead>
        <tbody>
          {METRICS.map((m) => <tr key={m.key}><th scope="row" title={m.hint}>{m.label}</th><td className="number">{show(m, sa[m.key])}</td><td className="number">{show(m, sb[m.key])}</td><td className="number">{difference(sa[m.key], sb[m.key], m.percent)}</td></tr>)}
          <tr><th scope="row">Median time</th><td className="number">{formatDuration(sa.latency_p50_ms)}</td><td className="number">{formatDuration(sb.latency_p50_ms)}</td><td /></tr>
          <tr><th scope="row">Slowest 5%</th><td className="number">{formatDuration(sa.latency_p95_ms)}</td><td className="number">{formatDuration(sb.latency_p95_ms)}</td><td /></tr>
          <tr><th scope="row">Cost</th><td className="number">{formatCost(runCost(a.summary))}</td><td className="number">{formatCost(runCost(b.summary))}</td><td /></tr>
        </tbody>
      </table></div>
      <h3>Questions where retrieval changed</h3>
      {changed.length ? <ul className="plain">{changed.map((i) => <li key={i.item_id}><strong>{i.b?.metrics?.hit ? "Now found" : "No longer found"}</strong> {i.question}</li>)}</ul> : <p className="muted">Both runs found the same passages.</p>}
    </Dialog>
  );
}
