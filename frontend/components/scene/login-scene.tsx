"use client";

import { useEffect, useRef } from "react";
import { followTheme } from "./colors";
import type { ScenePoint } from "./embedding-scene";

/** Clusters of points, like documents in an embedding space. Seeded, so it always looks the same. */
function clusters(): ScenePoint[] {
  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const normal = () => Math.sqrt(-2 * Math.log(random() || 1e-9)) * Math.cos(2 * Math.PI * random());
  const points = Array.from({ length: 11 }, () => ({
    centre: [normal() * 0.5, normal() * 0.42, normal() * 0.5],
    spread: 0.07 + random() * 0.12,
    size: 60 + Math.floor(random() * 130),
  })).flatMap(({ centre, spread, size }) => Array.from({ length: size }, () => centre.map((c) => c + normal() * spread)));
  // Centre the cloud and pull outliers in, so it stays in view as it turns.
  const mean = [0, 1, 2].map((axis) => points.reduce((sum, p) => sum + p[axis], 0) / points.length);
  return points.map((p) => {
    const v = p.map((c, axis) => c - mean[axis]);
    const pull = 0.95 / (0.45 + Math.hypot(...v));
    return { xyz: v.map((c) => c * pull) as [number, number, number] };
  });
}

const nearest = (points: ScenePoint[], from: number, k: number) => {
  const d = (p: ScenePoint) => p.xyz.reduce((sum, v, i) => sum + (v - points[from].xyz[i]) ** 2, 0);
  return points.map((p, i) => [d(p), i]).sort((a, b) => a[0] - b[0]).slice(0, k).map(([, i]) => i);
};

export function LoginScene() {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let stopped = false;
    let stop = () => {};
    void import("./embedding-scene").then(({ EmbeddingScene }) => {
      if (stopped || !canvas.current) return;
      const scene = new EmbeddingScene(canvas.current); // throws without WebGL: the page stays plain
      scene.setMode("login");
      const points = clusters();
      const unfollow = followTheme(scene);
      scene.setPoints(points);
      // Every few seconds, "retrieve" the passages nearest to a new query.
      let query = 40;
      const search = () => {
        scene.setEvidence(nearest(points, query, 6));
        query = (query + 397) % points.length;
      };
      search();
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const timer = still ? undefined : setInterval(search, 3500);
      stop = () => {
        clearInterval(timer);
        unfollow();
        scene.dispose();
      };
    }).catch(() => {});
    return () => {
      stopped = true;
      stop();
    };
  }, []);
  return <canvas ref={canvas} className="backdrop" aria-hidden="true" />;
}
