"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { api, ApiError, errorText } from "@/lib/api";
import type { SceneMode } from "@/lib/scene-state";
import { selectAnswer, useStore } from "@/lib/store";
import { followTheme } from "./colors";
import type { EmbeddingScene } from "./embedding-scene";

let current: EmbeddingScene | null = null;
/** The running scene, for the map's own controls. */
export const getScene = () => current;

/** The one canvas behind the workspace. Everything on it follows the store. */
export function Stage() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [scene, setScene] = useState<EmbeddingScene | null>(null);
  const view = useStore((s) => s.view);
  const collection = useStore((s) => s.collection);
  const documents = useStore((s) => s.stats?.documents ?? null);
  const map = useStore((s) => s.map);
  const pending = useStore((s) => s.pending);
  const answer = useStore(selectAnswer);
  const talking = useStore((s) => s.messages.length > 0 || s.history === "loading");
  const hovered = useStore((s) => s.hoveredChunk);
  const mapDocument = useStore((s) => s.mapDocument);

  useEffect(() => {
    let stop = () => {};
    let stopped = false;
    // After the first paint: the app must not wait for three.js.
    void import("./embedding-scene").then(({ EmbeddingScene }) => {
      if (stopped || !canvas.current) return;
      const created = new EmbeddingScene(canvas.current);
      const unfollow = followTheme(created);
      current = created;
      setScene(created);
      useStore.setState({ sceneState: "ready" });
      stop = () => {
        unfollow();
        created.dispose();
        current = null;
      };
    }).catch(() => useStore.setState({ sceneState: "failed" })); // no WebGL: a plain background
    return () => {
      stopped = true;
      stop();
    };
  }, []);

  const searching = Boolean(pending && !pending.streaming && !pending.sources);
  const sources = pending ? pending.sources : answer?.sources;
  const hitKey = (sources ?? []).flatMap((s) => (s.chunk_id ? [String(s.chunk_id)] : [])).join();

  // The passages, once per collection; again when documents are added.
  useEffect(() => {
    if (!collection || !documents) return;
    let live = true;
    const done = (part: Partial<NonNullable<typeof map>>) => live && useStore.setState({ map: { collection, documents, ...part } });
    api.map(collection, []).then((data) => done({ data }), (e) =>
      done({ error: e instanceof ApiError && e.status === 404 ? "The connected backend doesn’t have the map yet. Update it to use this view." : errorText(e) }));
    return () => {
      live = false;
    };
  }, [collection, documents]);

  const data = map && map.collection === collection && documents ? map.data : undefined;
  const points = data?.points;
  const indexOf = useMemo(() => new Map((points ?? []).map((p, i) => [String(p.chunk_id), i])), [points]);

  // A large collection is sampled: load again if an answer used passages outside the sample.
  useEffect(() => {
    const hits = hitKey ? hitKey.split(",") : [];
    if (!data || data.points.length >= data.total || !collection || !documents || hits.every((id) => indexOf.has(id))) return;
    let live = true;
    api.map(collection, hits).then((next) => live && useStore.setState({ map: { collection, documents, data: next } }), () => {});
    return () => {
      live = false;
    };
  }, [data, collection, documents, hitKey, indexOf]);

  const shown = useRef("");
  useEffect(() => {
    if (!scene) return;
    scene.setPoints(points ?? [], shown.current !== collection);
    if (points) shown.current = collection ?? "";
  }, [scene, points, collection]);

  const rail = useStore((s) => s.sidebarCollapsed);
  const panel = useStore((s) => s.panelOpen);
  useEffect(() => {
    const place = () => {
      const w = window.innerWidth; // the same breakpoints as globals.css
      const left = w < 900 ? 0 : rail ? 76 : 276;
      const right = w < 1200 || !panel || view === "eval" ? 0 : 412;
      scene?.setInset(left, right);
      canvas.current?.style.setProperty("--middle", `${(w + left - right) / 2}px`);
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [scene, rail, panel, view]);

  const mode: SceneMode = view === "map" ? "map" : view === "eval" ? "quiet" : talking ? "reading" : "welcome";
  useEffect(() => scene?.setMode(mode), [scene, mode]);
  useEffect(() => scene?.setSearching(searching), [scene, searching]);
  useEffect(() => scene?.setEvidence(hitKey ? hitKey.split(",").flatMap((id) => indexOf.get(id) ?? []) : []), [scene, hitKey, indexOf]);
  useEffect(() => scene?.highlight(hovered === null ? null : (indexOf.get(hovered) ?? null)), [scene, hovered, indexOf]);
  useEffect(() => scene?.focus(view === "map" && mapDocument ? (points ?? []).flatMap((p, i) => (p.document === mapDocument ? [i] : [])) : []), [scene, view, mapDocument, points]);

  const onKeyDown = (e: KeyboardEvent) => {
    const turn: Record<string, [number, number]> = { ArrowLeft: [0, -0.15], ArrowRight: [0, 0.15], ArrowUp: [-0.15, 0], ArrowDown: [0.15, 0] };
    if (turn[e.key]) scene?.rotate(...turn[e.key]);
    else if (e.key === "+" || e.key === "=") scene?.zoom(0.85);
    else if (e.key === "-") scene?.zoom(1.18);
    else return;
    e.preventDefault();
  };
  const active = view === "map" && points;
  return (
    <canvas
      ref={canvas} className="backdrop" data-mode={mode} onKeyDown={active ? onKeyDown : undefined}
      {...(active
        ? { role: "img", tabIndex: 0, "aria-label": `${points.length} passages as points in space. Arrow keys turn the map, plus and minus zoom.` }
        : { "aria-hidden": true })}
    />
  );
}
