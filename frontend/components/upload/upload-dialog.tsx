"use client";

import { X } from "lucide-react";
import { useRef, useState } from "react";
import { api, errorText, isAbort, type UploadResult } from "@/lib/api";
import { chunkingLabel, loadChunking, saveChunking } from "@/lib/chunking";
import { LIMITS } from "@/lib/config";
import { collectionTitle, formatBytes, plural } from "@/lib/format";
import { loadStats, useStore } from "@/lib/store";
import { Progress } from "../ui/bits";
import { Dialog, openModal, toast } from "../ui/overlays";
import { ChunkingLab } from "./chunking-lab";

export function openUpload() {
  const { collection } = useStore.getState();
  if (collection) void openModal((close) => <UploadDialog collection={collection} close={() => close()} />);
}

const stem = (name: string) => name.replace(/\.pdf$/i, "").toLowerCase();

function UploadDialog({ collection, close }: { collection: string; close: () => void }) {
  const guest = useStore((s) => Boolean(s.user?.is_anonymous));
  const existing = useStore((s) => s.stats?.document_list);
  const [files, setFiles] = useState<File[]>([]);
  const [chunking, setChunking] = useState(loadChunking);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const maxMb = guest ? LIMITS.guestFileMb : LIMITS.fileMb;
  const known = new Set((existing ?? []).map(stem));
  const problem = (f: File) => {
    if (!/\.pdf$/i.test(f.name)) return "Not a PDF";
    if (known.has(stem(f.name))) return "Already in this collection";
    if (f.size > maxMb * 1024 * 1024) return `Larger than ${maxMb} MB`;
    return f.size ? null : "Empty file";
  };
  const good = files.filter((f) => !problem(f));
  const busy = progress !== null;

  const add = (list: FileList | null) => {
    if (busy || !list) return;
    const next = [...files, ...Array.from(list).filter((f) => !files.some((x) => stem(x.name) === stem(f.name)))];
    setError(next.length > LIMITS.files ? `You can upload ${LIMITS.files} files at a time; the rest were left out.` : "");
    setFiles(next.slice(0, LIMITS.files));
  };
  const send = async () => {
    if (!good.length || busy) return;
    controller.current = new AbortController();
    setError("");
    setProgress(0);
    let result: UploadResult;
    try {
      result = await api.upload(collection, good, chunking, { signal: controller.current.signal, onProgress: setProgress });
    } catch (e) {
      setProgress(null);
      if (!isAbort(e)) setError(errorText(e));
      void loadStats();
      return;
    }
    const chunks = result.embedding?.embedded;
    if (result.new_files.length) toast(`${plural(result.new_files.length, "document")} added${chunks ? `, split into ${plural(chunks, "chunk")}` : ""}.`);
    if (result.skipped?.length) toast(`Skipped ${result.skipped.map((s) => `${s.file} (${s.reason})`).join(", ")}.`, "error");
    void loadStats();
    close();
  };
  return (
    <Dialog
      title="Upload PDFs" wide description={`Into ${collectionTitle(collection)}.`} onClose={close} onSubmit={send} locked={busy}
      footer={<>
        <button type="button" className="button" disabled={busy && progress === 1} onClick={() => (busy ? controller.current?.abort() : close())}>{busy ? "Cancel upload" : "Cancel"}</button>
        <button type="submit" className="button button-primary" disabled={!good.length || busy}>{good.length ? `Upload ${plural(good.length, "file")}` : "Upload"}</button>
      </>}
    >
      {busy ? (
        <>
          <Progress label={progress === 1 ? "Indexing on the server" : "Uploading"} value={progress === 1 ? null : progress} />
          {progress === 1 && <p className="hint">Large PDFs can take a few minutes. Keep this tab open.</p>}
        </>
      ) : (
        <button
          type="button" className="dropzone" data-dragging={dragging || undefined} data-autofocus onClick={() => input.current?.click()}
          onDragOver={(e) => { e.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}
          onDrop={(e) => { e.preventDefault(); setDragging(false); add(e.dataTransfer.files); }}
        >
          Choose PDFs or drop them here
          <span className="hint">{guest ? `Guests can add ${LIMITS.guestDocuments} PDFs of up to ${maxMb} MB each` : `Up to ${LIMITS.files} files, ${maxMb} MB each`}</span>
        </button>
      )}
      <input ref={input} type="file" accept="application/pdf,.pdf" multiple hidden onChange={(e) => { add(e.target.files); e.target.value = ""; }} />
      {error && <p className="error" role="alert">{error}</p>}
      <ul className="files">
        {files.map((f) => (
          <li key={f.name}>
            <span className="truncate" title={f.name}>{f.name}</span>
            <span className={problem(f) ? "error" : "muted"}>{problem(f) ?? formatBytes(f.size)}</span>
            {!busy && <button type="button" className="icon-button" aria-label={`Remove ${f.name}`} onClick={() => setFiles(files.filter((x) => x !== f))}><X /></button>}
          </li>
        ))}
      </ul>
      {!busy && (
        <details className="chunking">
          <summary>Chunking <span className="muted">{chunkingLabel(chunking)}</span></summary>
          <ChunkingLab config={chunking} files={files.filter((f) => /\.pdf$/i.test(f.name))} onChange={(c) => { saveChunking(c); setChunking(c); }} />
        </details>
      )}
    </Dialog>
  );
}
