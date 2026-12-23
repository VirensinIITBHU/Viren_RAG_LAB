"use client";

import { ArrowUp, Check, Square } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useState } from "react";
import { stop, useStore } from "@/lib/store";

type State = "idle" | "ready" | "busy" | "done";

/** One round button for the whole life of a question: waiting, ready, working (press to stop), done. */
export function SendButton({ ready }: { ready: boolean }) {
  const busy = useStore((s) => Boolean(s.pending));
  const finished = useStore((s) => (s.messages.at(-1)?.status === "done" && !s.messages.at(-1)?.interrupted ? s.messages.at(-1)!.id : null));
  const [wasBusy, setWasBusy] = useState(false);
  const [tick, setTick] = useState(false);
  if (busy !== wasBusy) {
    setWasBusy(busy);
    setTick(!busy && Boolean(finished));
  }
  useEffect(() => {
    if (!tick) return;
    const timer = setTimeout(() => setTick(false), 900);
    return () => clearTimeout(timer);
  }, [tick]);

  const state: State = busy ? "busy" : ready ? "ready" : tick ? "done" : "idle";
  return (
    <motion.button
      type={busy ? "button" : "submit"} className="send" data-state={state} aria-label={busy ? "Stop" : "Send"} title={busy ? "Stop" : "Send"} disabled={!busy && !ready}
      whileTap={{ scale: 0.88 }} animate={{ scale: state === "idle" ? 0.92 : 1 }} onClick={(e) => { if (busy) { e.preventDefault(); stop(); } }}
    >
      <AnimatePresence initial={false}>
        {busy && (
          <motion.svg key="ring" viewBox="0 0 40 40" className="send-ring" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
            <circle cx="20" cy="20" r="18.5" pathLength="100" />
          </motion.svg>
        )}
        <motion.span key={busy ? "stop" : state === "done" ? "done" : "send"} className="send-icon" initial={{ opacity: 0, scale: 0.4, y: busy ? 0 : 8 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: 0.4, y: busy ? -12 : 0 }}>
          {busy ? <Square fill="currentColor" /> : state === "done" ? <Check /> : <ArrowUp />}
        </motion.span>
      </AnimatePresence>
    </motion.button>
  );
}
