"use client";

import { useEffect, useState } from "react";
import { api, errorText } from "@/lib/api";
import { chunkingLabel } from "@/lib/chunking";
import { documentTitle, parseServerDate, plural } from "@/lib/format";
import { useStore } from "@/lib/store";
import type { DocumentDetail } from "@/lib/types";
import { openUpload } from "../upload/upload-dialog";
import { openChunks } from "./chunk-browser";

export function DocumentsTab() {
  const collection = useStore((s) => s.collection)!;
  const count = useStore((s) => s.stats?.documents);
  const [loaded, setLoaded] = useState<{ collection: string; documents?: DocumentDetail[]; error?: string } | null>(null);
  useEffect(() => {
    let current = true;
    api.documents(collection).then(
      ({ documents }) => current && setLoaded({ collection, documents }),
      (e) => current && setLoaded({ collection, error: errorText(e) }),
    );
    return () => {
      current = false;
    };
  }, [collection, count]);
  const data = loaded?.collection === collection ? loaded : null;
  return (
    <>
      <button className="button" onClick={openUpload}>Upload PDFs</button>
      {!data && <p className="muted">Loading documents…</p>}
      {data?.error && <p className="error">{data.error}</p>}
      {data?.documents?.length === 0 && <p className="muted">No documents yet.</p>}
      <ul className="documents">
        {data?.documents?.map((d) => (
          <li key={d.filename}>
            <button onClick={() => openChunks(collection, d.filename, d)}>
              <span className="truncate" title={d.filename}>{documentTitle(d.filename)}</span>
              <span className="hint">{plural(d.chunk_count, "chunk")}, {chunkingLabel(d.chunking).toLowerCase()}, added {parseServerDate(d.created_at)?.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}</span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
