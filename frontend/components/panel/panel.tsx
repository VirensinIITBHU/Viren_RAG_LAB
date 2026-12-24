"use client";

import { X } from "lucide-react";
import { motion } from "motion/react";
import { useEffect, useRef } from "react";
import { citedSources, documentTitle, SCORE_TYPES, sourceTitle } from "@/lib/format";
import { loadTrace, selectAnswer, useStore, type Tab } from "@/lib/store";
import type { Message } from "@/lib/types";
import { Tabs } from "../ui/bits";
import { DocumentsTab } from "./documents";
import { TraceView } from "./trace";

const TABS: { id: Tab; label: string }[] = [
  { id: "sources", label: "Sources" }, { id: "trace", label: "Trace" }, { id: "documents", label: "Documents" },
];

export function Panel() {
  const tab = useStore((s) => s.tab);
  const answer = useStore(selectAnswer);
  return (
    <motion.aside className="panel" aria-label="Details" initial={{ opacity: 0, x: 48 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 48, transition: { duration: 0.15 } }}>
      <div className="panel-head">
        <Tabs label="Details" value={tab} tabs={TABS} panelId="panel-body" onChange={(id) => useStore.setState({ tab: id })} />
        <button className="icon-button" aria-label="Close panel" onClick={() => useStore.setState({ panelOpen: false })}><X /></button>
      </div>
      <div id="panel-body" className="panel-body" role="tabpanel" aria-label={TABS.find((t) => t.id === tab)!.label}>
        {tab === "sources" && <SourcesTab answer={answer} />}
        {tab === "trace" && <TraceTab answer={answer} />}
        {tab === "documents" && <DocumentsTab />}
      </div>
    </motion.aside>
  );
}

function SourcesTab({ answer }: { answer: Message | null }) {
  const highlight = useStore((s) => s.highlight);
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    if (highlight) list.current?.children[highlight - 1]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [highlight, answer?.id]);
  if (!answer) return <p className="muted">Ask a question and the passages behind the answer show up here.</p>;
  if (!answer.sources?.length) return <p className="muted">This answer didn’t use any documents.</p>;
  const cited = citedSources(answer.content);
  return (
    <>
      <p className="hint">{answer.status === "done" ? `${cited.size} of ${answer.sources.length} passages are cited in the answer.` : `${answer.sources.length} passages found.`}</p>
      <ol className="sources" ref={list}>
        {answer.sources.map((s, i) => {
          const kind = SCORE_TYPES[s.score_type ?? ""];
          return (
            <li key={i} onMouseEnter={() => useStore.setState({ hoveredChunk: String(s.chunk_id ?? "") || null })} onMouseLeave={() => useStore.setState({ hoveredChunk: null })} data-cited={cited.has(i + 1) || undefined} aria-current={highlight === i + 1 || undefined}>
              <button onClick={() => useStore.setState({ highlight: highlight === i + 1 ? null : i + 1 })} aria-expanded={highlight === i + 1}>
                <span className="source-number">{i + 1}</span>
                <span className="source-title">{documentTitle(sourceTitle(s))}</span>
                <span className="muted" title={kind?.hint}>{[s.page != null && `p. ${s.page}`, s.score != null && `${kind?.label ?? "score"} ${s.score.toFixed(2)}`].filter(Boolean).join(", ")}</span>
              </button>
              <p>{s.content || "No preview for this passage."}</p>
            </li>
          );
        })}
      </ol>
    </>
  );
}

function TraceTab({ answer }: { answer: Message | null }) {
  const wanted = Boolean(answer?.hasTrace && !answer.trace && !answer.traceError);
  const id = answer?.id;
  useEffect(() => {
    const message = useStore.getState().messages.find((m) => m.id === id);
    if (wanted && message) void loadTrace(message);
  }, [wanted, id]);
  if (!answer) return <p className="muted">Ask a question to see how its answer was found: each search step, its timing, and the exact prompt.</p>;
  if (answer.trace) return <TraceView trace={answer.trace} clientMs={answer.clientMs} filename={`trace-${answer.serverId}.json`} />;
  if (answer.traceError) return <><p className="error">{answer.traceError}</p><button className="button button-small" onClick={() => void loadTrace(answer)}>Try again</button></>;
  if (answer.status === "streaming") return <p className="muted">The trace is ready when the answer is.</p>;
  return <p className="muted">{answer.hasTrace ? "Loading trace…" : "No trace was saved for this answer."}</p>;
}
