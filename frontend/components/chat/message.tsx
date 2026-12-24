"use client";

import { Check, Copy, ThumbsDown, ThumbsUp } from "lucide-react";
import { motion } from "motion/react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type MouseEvent } from "react";
import { copyText, documentTitle, formatCost, formatDuration, formatTokens, shortModel, sourceTitle } from "@/lib/format";
import { loadKatex, needsKatex, renderMarkdown, toPlainText } from "@/lib/markdown";
import { ask, rate, showInPanel, useStore } from "@/lib/store";
import type { Message, Source } from "@/lib/types";
import { promptDialog, toast } from "../ui/overlays";

export const MessageView = memo(function MessageView({ message: m, last }: { message: Message; last: boolean }) {
  if (m.role === "user") return <motion.h2 className="question" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }}>{m.content}</motion.h2>;
  if (m.status === "error")
    return (
      <div className="failed" role={m.aborted ? undefined : "alert"}>
        <p>{m.error}</p>
        {m.query && <button className="button button-small" onClick={() => void ask(m.query!, m.id)}>Ask again</button>}
      </div>
    );
  return (
    <article className="answer" data-last={last || undefined} aria-busy={m.status === "streaming"}>
      <Markdown text={m.content} sources={m.sources ?? []} messageId={m.id} streaming={m.status === "streaming"} />
      {m.interrupted && <p className="notice notice-info">{m.interrupted}</p>}
      {m.status === "done" && <AnswerFooter message={m} />}
    </article>
  );
});

const FRESH_MS = 320;

/**
 * Fades in text as it arrives. Each repaint replaces the HTML, so the newest
 * stretches are wrapped again with a negative delay that resumes their fade.
 */
function useFadeIn(html: string, streaming: boolean) {
  const root = useRef<HTMLDivElement>(null);
  const arrivals = useRef<{ from: number; at: number }[]>([]);
  const seen = useRef(streaming ? 0 : Infinity);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el || seen.current === Infinity) return;
    const now = performance.now();
    const length = el.textContent!.length;
    if (length > seen.current) arrivals.current.push({ from: seen.current, at: now });
    seen.current = length;
    arrivals.current = arrivals.current.filter((a) => now - a.at < FRESH_MS);
    const first = arrivals.current[0];
    if (!first) return;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes: { node: Text; start: number }[] = [];
    for (let at = 0; walker.nextNode(); at += (walker.currentNode as Text).length) {
      const node = walker.currentNode as Text;
      if (at + node.length > first.from) nodes.push({ node, start: at });
    }
    for (const { node, start } of nodes) {
      const delay = (from: number) => `${Math.round((arrivals.current.findLast((a) => a.from <= from) ?? first).at - now)}ms`;
      const whole = node.parentElement!.closest<HTMLElement>(".cite, .katex");
      if (whole) {
        whole.classList.add(whole.matches(".cite") ? "pop-in" : "fade-in");
        whole.style.animationDelay = delay(start);
        continue;
      }
      // Split where a stretch begins, so each keeps its own timing.
      const cuts = arrivals.current.map((a) => a.from - start).filter((c) => c > 0 && c < node.length);
      const from = first.from > start ? cuts[0] : 0;
      const parts = [from, ...cuts.filter((c) => c > from), node.length];
      const fragment = document.createDocumentFragment();
      fragment.append(node.data.slice(0, from));
      for (let i = 0; i < parts.length - 1; i++) {
        const span = document.createElement("span");
        span.className = "fade-in";
        span.style.animationDelay = delay(start + parts[i]);
        span.textContent = node.data.slice(parts[i], parts[i + 1]);
        fragment.append(span);
      }
      node.replaceWith(fragment);
    }
  }, [html]);
  return root;
}

function Markdown({ text, sources, messageId, streaming }: { text: string; sources: Source[]; messageId: string; streaming: boolean }) {
  const [katexReady, setKatexReady] = useState(0);
  const [card, setCard] = useState<{ n: number; x: number; y: number } | null>(null);
  const highlight = useStore((s) => (s.selectedId === messageId ? s.highlight : null));
  useEffect(() => {
    if (needsKatex(text)) void loadKatex().then(() => setKatexReady((n) => n + 1));
  }, [text]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- katexReady: draw again once math can be rendered
  const html = useMemo(() => renderMarkdown(text, sources.length), [text, sources.length, katexReady]);
  const root = useFadeIn(html, streaming);

  const cited = (target: EventTarget) => (target as HTMLElement).closest<HTMLElement>("[data-cite]");
  const onClick = (e: MouseEvent) => {
    const n = Number(cited(e.target)?.dataset.cite);
    if (n && sources[n - 1]) showInPanel(messageId, "sources", n);
  };
  const hide = () => {
    if (card) useStore.setState({ hoveredChunk: null });
    setCard(null);
  };
  const show = (e: MouseEvent | FocusEvent) => {
    const el = cited(e.target);
    if (!el) return hide();
    useStore.setState({ hoveredChunk: String(sources[Number(el.dataset.cite) - 1]?.chunk_id ?? "") || null });
    const r = el.getBoundingClientRect();
    setCard({ n: Number(el.dataset.cite), x: Math.min(r.left, window.innerWidth - 330), y: r.bottom + 6 });
  };
  const source = card && sources[card.n - 1];
  return (
    <>
      <div
        ref={root} className="prose" data-highlight={highlight ?? undefined} dangerouslySetInnerHTML={{ __html: html }}
        onClick={onClick} onMouseOver={show} onMouseLeave={hide} onFocus={show} onBlur={hide}
      />
      {card && source && (
        <div className="hover-card" role="tooltip" style={{ left: card.x, top: Math.min(card.y, window.innerHeight - 150) }}>
          <strong><span className="evidence">{card.n}</span>{documentTitle(sourceTitle(source))}{source.page != null ? `, p. ${source.page}` : ""}</strong>
          <p>{source.content || "No preview for this passage."}</p>
        </div>
      )}
    </>
  );
}

function AnswerFooter({ message: m }: { message: Message }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!(await copyText(toPlainText(m.content)))) return toast("Couldn’t copy the answer.", "error");
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const down = async () => {
    if (m.feedback === -1) return rate(m, 0);
    await rate(m, -1);
    const note = await promptDialog({ title: "What was wrong with this answer?", label: "Note (optional)", action: "Save note", maxLength: 1000 });
    if (note) await rate(m, -1, note);
  };
  const tokens = m.usage?.total_tokens;
  const facts = [
    m.route?.toUpperCase() === "CHAT" && "No search needed",
    m.clientMs && formatDuration(m.clientMs),
    tokens && `${m.usage?.estimated ? "about " : ""}${formatTokens(tokens)} tokens`,
    m.cost != null && formatCost(m.cost, m.usage?.cost_partial),
    m.llm && shortModel(m.llm.model),
  ].filter(Boolean);
  return (
    <footer className="answer-foot">
      <button className="icon-button" aria-label="Copy answer" title="Copy" onClick={copy}><motion.span key={copied ? "done" : "copy"} initial={{ scale: 0.5 }} animate={{ scale: 1 }}>{copied ? <Check /> : <Copy />}</motion.span></button>
      {m.serverId && (
        <>
          <button className="icon-button" aria-label="Good answer" title="Good answer" aria-pressed={m.feedback === 1} onClick={() => void rate(m, m.feedback === 1 ? 0 : 1)}><ThumbsUp /></button>
          <button className="icon-button" aria-label="Bad answer" title="Bad answer" aria-pressed={m.feedback === -1} onClick={() => void down()}><ThumbsDown /></button>
        </>
      )}
      {Boolean(m.sources?.length) && <button className="link" onClick={() => showInPanel(m.id, "sources")}>{m.sources!.length} sources</button>}
      {m.hasTrace && <button className="link" onClick={() => showInPanel(m.id, "trace")}>Trace</button>}
      <span className="muted">{facts.join(", ")}</span>
    </footer>
  );
}
