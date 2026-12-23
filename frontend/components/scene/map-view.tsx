"use client";

import { Minus, Plus, RotateCcw } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useMemo, useState } from "react";
import { documentTitle } from "@/lib/format";
import { selectAnswer, showInPanel, useStore } from "@/lib/store";
import type { MapPoint } from "@/lib/types";
import { openChunks } from "../panel/chunk-browser";
import { Empty } from "../ui/bits";
import { FADE } from "../ui/motion";
import { getScene } from "./stage";

/** The map's controls. The cloud itself is the Stage behind them. */
export function MapView() {
  const collection = useStore((s) => s.collection)!;
  const documents = useStore((s) => s.stats?.documents);
  const loaded = useStore((s) => (s.map?.collection === s.collection ? s.map : null));
  const sceneState = useStore((s) => s.sceneState);
  const answer = useStore(selectAnswer);
  const chosen = useStore((s) => s.mapDocument);
  const [hover, setHover] = useState<{ point: MapPoint; rank: number; x: number; y: number } | null>(null);
  const points = loaded?.data?.points;
  const answerId = answer?.id;
  const sources = answer?.sources;

  const counts = useMemo(() => {
    const found = new Map<string, number>();
    for (const p of points ?? []) found.set(p.document, (found.get(p.document) ?? 0) + 1);
    return [...found].sort((a, b) => b[1] - a[1]);
  }, [points]);

  useEffect(() => {
    const scene = getScene();
    if (!scene || !points) return;
    const rankOf = (i: number) => (sources ?? []).findIndex((s) => String(s.chunk_id) === String(points[i].chunk_id)) + 1;
    scene.onHover = (i, x, y) => {
      document.body.style.cursor = i === null ? "" : "pointer";
      setHover(i === null ? null : { point: points[i], rank: rankOf(i), x, y });
    };
    scene.onPick = (i) => {
      setHover(null);
      if (rankOf(i) && answerId) showInPanel(answerId, "sources", rankOf(i));
      else openChunks(collection, `${points[i].document}.pdf`);
    };
    return () => {
      scene.onHover = scene.onPick = null;
      document.body.style.cursor = "";
    };
  }, [points, sources, answerId, collection, sceneState]);

  if (documents === 0) return <Empty title="Nothing to map yet">Upload a PDF and each passage becomes a point here.</Empty>;
  if (sceneState === "failed") return <Empty title="3D isn’t available">This browser has WebGL turned off.</Empty>;
  if (loaded?.error) return <Empty title="Couldn’t load the map">{loaded.error}</Empty>;
  if (!points) return <Empty title="Loading map…" />;
  const { total, variance } = loaded!.data!;
  return (
    <>
      <motion.aside className="map-legend" initial={{ opacity: 0, x: 24 }} animate={{ opacity: 1, x: 0 }}>
        <ul>
          {counts.map(([name, count]) => (
            <li key={name}>
              <button type="button" aria-pressed={chosen === name} onClick={() => useStore.setState({ mapDocument: chosen === name ? null : name })}>
                <span className="truncate" title={name}>{documentTitle(name)}</span><span className="count">{count}</span>
              </button>
            </li>
          ))}
        </ul>
        <p className="hint map-key">{sources?.length ? <><span className="dot" />{sources.length} passages used for the selected answer</> : "Ask a question to light up the passages behind its answer."}</p>
        <details>
          <summary className="hint">How to read this</summary>
          <p className="hint">
            Each point is a passage; close together means similar in meaning.
            {points.length < total && ` Showing a sample of ${points.length.toLocaleString()} of ${total.toLocaleString()}.`}
            {variance !== null && ` 384 dimensions are flattened to 3, keeping ${Math.round(variance * 100)}% of the variance, so distances are approximate.`}
          </p>
        </details>
      </motion.aside>
      <div className="map-tools">
        <button type="button" className="icon-button" aria-label="Zoom in" title="Zoom in" onClick={() => getScene()?.zoom(0.8)}><Plus /></button>
        <button type="button" className="icon-button" aria-label="Zoom out" title="Zoom out" onClick={() => getScene()?.zoom(1.25)}><Minus /></button>
        <button type="button" className="icon-button" aria-label="Reset view" title="Reset view" onClick={() => { useStore.setState({ mapDocument: null }); getScene()?.reset(); }}><RotateCcw /></button>
      </div>
      <AnimatePresence>
        {hover && (
          <motion.div className="hover-card" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={FADE} style={{ left: Math.min(hover.x + 14, window.innerWidth - 330), top: Math.min(hover.y + 14, window.innerHeight - 150) }}>
            <strong>{hover.rank ? <span className="evidence">{hover.rank}</span> : null}{documentTitle(hover.point.document)}{hover.point.page ? `, p. ${hover.point.page}` : ""}</strong>
            <p>{hover.point.text}…</p>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
