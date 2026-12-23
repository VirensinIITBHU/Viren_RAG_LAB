"use client";

import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "@/lib/api";
import { chunkingLabel } from "@/lib/chunking";
import { documentTitle } from "@/lib/format";
import type { Chunk, DocumentDetail } from "@/lib/types";
import { Dialog, openModal } from "../ui/overlays";

export const openChunks = (collection: string, filename: string, detail?: DocumentDetail) =>
  void openModal((close) => <ChunkBrowser collection={collection} filename={filename} detail={detail} close={() => close()} />);

function ChunkBrowser({ collection, filename, detail, close }: { collection: string; filename: string; detail?: DocumentDetail; close: () => void }) {
  const [chunks, setChunks] = useState<Chunk[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [state, setState] = useState<"loading" | "ready" | string>("loading");
  const load = useCallback((offset: string | null) =>
    api.chunks(collection, filename, offset).then((page) => {
      setChunks((old) => (offset ? [...old, ...page.chunks] : page.chunks));
      setNext(page.next_offset);
      setState("ready");
    }, (e) => setState(errorText(e))), [collection, filename]);
  useEffect(() => void load(null), [load]);
  const m = detail?.chunk_metrics;
  return (
    <Dialog
      title={documentTitle(filename)} wide onClose={close}
      description={detail ? `${chunkingLabel(detail.chunking)}.${m ? ` ${m.chunks} chunks averaging ${Math.round(m.tokens.mean)} tokens; ${m.clean_start_pct}% start at a sentence.` : ""}` : "The passages this document was split into."}
    >
      <ol className="chunks">
        {chunks.map((c, i) => (
          <li key={c.id}>
            <p className="hint">{i + 1}{c.page != null && `, page ${c.page}`}, {c.tokens != null ? `${c.tokens} tokens` : `${c.chars} characters`}</p>
            <p>{c.text}</p>
          </li>
        ))}
      </ol>
      {state === "loading" ? <p className="muted">Loading…</p> : state !== "ready" ? <p className="error">{state}</p> : !chunks.length && <p className="muted">No passages are stored for this document.</p>}
      {next && state === "ready" && <button type="button" className="button" onClick={() => { setState("loading"); void load(next); }}>Load more</button>}
    </Dialog>
  );
}
