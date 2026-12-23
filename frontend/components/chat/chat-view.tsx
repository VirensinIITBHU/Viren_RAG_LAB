"use client";

import { ArrowDown } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { collectionTitle, plural } from "@/lib/format";
import { ask, loadHistory, useStore } from "@/lib/store";
import { Empty } from "../ui/bits";
import { FADE } from "../ui/motion";
import { openUpload } from "../upload/upload-dialog";
import { Composer } from "./composer";
import { MessageView } from "./message";

/** How far below the top the newest question rests, in pixels. */
const PEEK = 190;
const STARTERS = ["Summarise the main ideas", "How do these documents differ?", "What limitations do the authors mention?"];
const STAGE: Record<string, string> = { routing: "Reading the question", retrieving: "Searching the documents", generating: "Writing" };

export function ChatView() {
  const collection = useStore((s) => s.collection);
  const sessionId = useStore((s) => s.sessionId);
  const messages = useStore((s) => s.messages);
  const history = useStore((s) => s.history);
  const pending = useStore((s) => s.pending);
  const stats = useStore((s) => s.stats);
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const toBottom = useRef(false); // asked for with the arrow button
  const lastTop = useRef(0);
  const [away, setAway] = useState(false);

  /**
   * Keeps the newest question near the top with the end of the previous answer
   * above it, so earlier messages are visibly there. Never scrolls back up.
   */
  const follow = useCallback((behavior: ScrollBehavior = "instant", fresh = false) => {
    const el = scroller.current;
    if (!el) return;
    const end = el.scrollHeight - el.clientHeight;
    const question = [...el.querySelectorAll(".question")].at(-1)?.parentElement;
    const pinned = question ? question.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - PEEK : end;
    const target = toBottom.current ? end : Math.max(0, Math.min(end, pinned));
    if (following.current && (fresh || target > el.scrollTop)) el.scrollTo({ top: target, behavior });
    setAway(end - Math.max(target, el.scrollTop) > 80);
  }, []);
  const onScroll = () => {
    const el = scroller.current!;
    const left = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (el.scrollTop < lastTop.current - 2) following.current = toBottom.current = false; // the reader went back up
    else if (left < 80) following.current = true;
    lastTop.current = el.scrollTop;
    setAway(left > 80);
  };
  const toEnd = () => {
    following.current = toBottom.current = true;
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });
  };
  const count = messages.length;
  const lastRole = messages.at(-1)?.role;
  // A new question, or another chat: start following again.
  useEffect(() => {
    following.current = true;
    toBottom.current = false;
    follow(lastRole === "user" && count > 1 ? "smooth" : "instant", true);
  }, [count, lastRole, sessionId, follow]);
  useEffect(() => follow(), [messages, pending, follow]);

  const empty = stats?.documents === 0;
  const welcome = !count && history === "idle";
  return (
    <div className="chat" data-welcome={welcome || undefined}>
      <div className="scroller" ref={scroller} onScroll={onScroll}>
        {history === "loading" && <p className="muted column" role="status">Loading chat…</p>}
        {history === "error" && <Empty title="Couldn’t load this chat" action={<button className="button" onClick={() => sessionId && void loadHistory(sessionId)}>Try again</button>} />}
        {count > 0 && (
          <ol className="messages column">
            {messages.map((m, i) => <li key={m.id}><MessageView message={m} last={i === count - 1} /></li>)}
            {pending && !pending.streaming && <li><Working stage={pending.stage} startedAt={pending.startedAt} /></li>}
          </ol>
        )}
      </div>
      {/* One question box for both states: it glides between the middle and the bottom. */}
      <motion.div layout="position" className="composer-area column">
        <AnimatePresence initial={false} mode="popLayout">
          {welcome && (
            <motion.div key="hello" className="hello" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, transition: FADE }}>
              <h1>{collectionTitle(collection)}</h1>
              {empty ? <p>Add a PDF to start asking questions.</p>
                : stats ? <p><button className="link" onClick={() => useStore.setState({ tab: "documents", panelOpen: true })}>{plural(stats.documents, "document")}</button>, ready to ask.</p> : <p>&nbsp;</p>}
            </motion.div>
          )}
        </AnimatePresence>
        <AnimatePresence>
          {away && count > 0 && (
            <motion.button key="end" className="to-end" aria-label="Scroll to the latest message" initial={{ opacity: 0, y: 8, x: "-50%" }} animate={{ opacity: 1, y: 0, x: "-50%" }} exit={{ opacity: 0, y: 8, x: "-50%" }} onClick={toEnd}><ArrowDown /></motion.button>
          )}
        </AnimatePresence>
        <Composer disabled={empty} />
        {welcome && (
          <motion.div className="starters" initial="off" animate="on" variants={{ on: { transition: { staggerChildren: 0.05, delayChildren: 0.1 } } }}>
            {empty ? <motion.button variants={RISE} className="button button-primary" onClick={openUpload}>Upload PDFs</motion.button>
              : stats && STARTERS.map((q) => <motion.button key={q} variants={RISE} className="chip chip-outline" onClick={() => void ask(q)}>{q}</motion.button>)}
          </motion.div>
        )}
      </motion.div>
    </div>
  );
}
const RISE = { off: { opacity: 0, y: 8 }, on: { opacity: 1, y: 0 } };

function Working({ stage, startedAt }: { stage: string | null; startedAt: number }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setSeconds(Math.floor((performance.now() - startedAt) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  const text = STAGE[stage ?? "routing"] ?? "Working";
  return (
    <p className="working" role="status">
      <AnimatePresence mode="wait" initial={false}>
        <motion.span key={text} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={FADE}>{text}</motion.span>
      </AnimatePresence>
      {seconds > 2 && <span className="mono" aria-hidden="true">{seconds}s</span>}
    </p>
  );
}
