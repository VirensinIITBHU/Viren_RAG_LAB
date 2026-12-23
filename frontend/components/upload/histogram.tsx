"use client";

import { useState } from "react";
import { EMBED_LIMIT } from "@/lib/chunking";
import { plural } from "@/lib/format";
import type { ChunkMetrics } from "@/lib/types";

const W = 560, H = 150, LEFT = 34, RIGHT = 8, TOP = 12, BOTTOM = 24;

/** Chunk lengths in tokens, with the embedding model's limit marked. */
export function Histogram({ data: { edges, counts, bin_width } }: { data: ChunkMetrics["histogram"] }) {
  const [active, setActive] = useState<number | null>(null);
  const maxX = Math.max(edges[edges.length - 1], EMBED_LIMIT + bin_width);
  const maxY = Math.max(2, Math.ceil(Math.max(...counts) * 1.15));
  const x = (v: number) => LEFT + ((W - LEFT - RIGHT) * v) / maxX;
  const y = (v: number) => TOP + (H - TOP - BOTTOM) * (1 - v / maxY);
  const bar = (i: number) => {
    const x0 = x(edges[i]) + 1;
    const x1 = Math.max(x0 + 1, x(edges[i + 1]) - 1);
    const top = y(counts[i]);
    const r = Math.min(3, (x1 - x0) / 2, (y(0) - top) / 2);
    return `M${x0},${y(0)}V${top + r}Q${x0},${top} ${x0 + r},${top}H${x1 - r}Q${x1},${top} ${x1},${top + r}V${y(0)}Z`;
  };
  return (
    <figure className="histogram" onMouseLeave={() => setActive(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} role="group" aria-label="Histogram of chunk lengths in tokens">
        {[Math.round(maxY / 2), maxY].map((v) => <g key={v}><line className="grid" x1={LEFT} x2={W - RIGHT} y1={y(v)} y2={y(v)} /><text x={LEFT - 6} y={y(v) + 3} textAnchor="end">{v}</text></g>)}
        {counts.map((c, i) => c > 0 && <path key={i} d={bar(i)} className="column-bar" data-active={active === i || undefined} />)}
        <line className="axis" x1={LEFT} x2={W - RIGHT} y1={y(0)} y2={y(0)} />
        {[0, 0.25, 0.5, 0.75].map((f) => Math.round((maxX * f) / 8) * 8).map((t) => <text key={t} x={x(t)} y={H - 7} textAnchor="middle">{t}</text>)}
        <text x={W - RIGHT} y={H - 7} textAnchor="end">tokens</text>
        <line className="limit" x1={x(EMBED_LIMIT)} x2={x(EMBED_LIMIT)} y1={TOP} y2={y(0)} />
        <text x={x(EMBED_LIMIT) - 4} y={TOP + 8} textAnchor="end">512, embedding limit</text>
        {counts.map((c, i) => (
          <rect key={i} className="hit" x={x(edges[i])} y={TOP} width={x(edges[i + 1]) - x(edges[i])} height={H - TOP - BOTTOM} tabIndex={c > 0 ? 0 : -1}
            role="img" aria-label={`${edges[i]} to ${edges[i + 1]} tokens: ${plural(c, "chunk")}`} onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onBlur={() => setActive(null)} />
        ))}
      </svg>
      <figcaption>{active === null ? "Hover a bar for its count." : `${edges[active]} to ${edges[active + 1]} tokens: ${plural(counts[active], "chunk")}`}</figcaption>
    </figure>
  );
}
