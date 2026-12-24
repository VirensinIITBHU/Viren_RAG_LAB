"use client";

import { Trash2 } from "lucide-react";
import { useId, useRef, useState } from "react";
import { api, errorText } from "@/lib/api";
import { clamp, documentTitle, formatCost, plural } from "@/lib/format";
import { parseQuestions } from "@/lib/import-questions";
import { llmKeyHeaders, llmRequest } from "@/lib/llm-settings";
import { useStore } from "@/lib/store";
import type { EvalItem, EvalSet } from "@/lib/types";
import { Dialog, openModal, toast } from "../ui/overlays";
import { attempt } from "./attempt";

const SOURCE: Record<string, string> = { synthetic: "Generated", manual: "Added by hand", import: "Imported", imported: "Imported" };
const scores = (q: EvalItem) => [q.expected_chunk_ids?.length && "passage", q.expected_doc && "document", q.expected_answer && "answer"].filter(Boolean).join(", ");

export function Questions({ set, reload }: { set: EvalSet; reload: () => Promise<void> }) {
  const [count, setCount] = useState("5");
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);

  const generate = async () => {
    const { llm } = useStore.getState();
    setBusy(true);
    await attempt(async () => {
      const r = await api.generateQuestions(set.id, clamp(Math.round(Number(count)) || 5, 1, 20), llmRequest(llm), llmKeyHeaders(llm));
      toast(`${plural(r.items.length, "question")} written${r.cost != null ? ` for ${formatCost(r.cost)}` : ""}.`);
      if (r.errors?.length) toast(`Some questions failed: ${r.errors[0]}`, "error");
      await reload();
    });
    setBusy(false);
  };
  const importFile = (f: File) => attempt(async () => {
    const items = parseQuestions(f.name, await f.text());
    await api.addQuestions(set.id, items, "import");
    toast(`${plural(items.length, "question")} imported.`);
    await reload();
  });
  const add = async () => {
    if (await openModal<boolean>((close) => <QuestionDialog setId={set.id} close={close} />)) await reload();
  };
  return (
    <>
      <div className="row toolbar">
        <button className="button" disabled={busy} onClick={() => void generate()}>{busy ? "Writing questions…" : "Generate from documents"}</button>
        <input type="number" min={1} max={20} value={count} aria-label="How many questions to generate" onChange={(e) => setCount(e.target.value)} />
        <button className="button" onClick={() => void add()}>Add a question</button>
        <button className="button" title="CSV with a question column (expected_answer and expected_doc are optional), or a JSON list" onClick={() => file.current?.click()}>Import CSV or JSON</button>
        <input ref={file} type="file" hidden accept=".csv,.json" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void importFile(f); }} />
      </div>
      {!set.items.length ? (
        <p className="muted">No questions yet. Generated questions remember the passage they came from, so retrieval can be scored too.</p>
      ) : (
        <div className="table-wrap"><table>
          <thead><tr><th>Question</th><th title="What the answer can be checked against">Checked against</th><th>Origin</th><th><span className="sr-only">Delete</span></th></tr></thead>
          <tbody>{set.items.map((q) => (
            <tr key={q.id}>
              <td className="wide-cell" title={q.expected_answer ?? undefined}>{q.question}</td><td>{scores(q) || "–"}</td><td>{SOURCE[q.source] ?? q.source}</td>
              <td><button className="icon-button" aria-label={`Delete question: ${q.question}`} onClick={() => void attempt(async () => { await api.deleteQuestion(q.id); await reload(); })}><Trash2 /></button></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </>
  );
}

function QuestionDialog({ setId, close }: { setId: number; close: (added?: boolean) => void }) {
  const documents = useStore((s) => s.stats?.document_list) ?? [];
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  const [doc, setDoc] = useState("");
  const [error, setError] = useState("");
  const id = useId();
  const submit = async () => {
    if (!question.trim()) return setError("Write a question.");
    try {
      await api.addQuestions(setId, [{ question: question.trim(), expected_answer: answer.trim() || null, expected_doc: doc || null }], "manual");
      close(true);
    } catch (e) {
      setError(errorText(e));
    }
  };
  return (
    <Dialog title="Add a question" onClose={() => close()} onSubmit={submit} footer={<><button type="button" className="button" onClick={() => close()}>Cancel</button><button type="submit" className="button button-primary">Add question</button></>}>
      <div className="field"><label htmlFor={`${id}q`}>Question</label><textarea id={`${id}q`} data-autofocus rows={2} maxLength={2000} value={question} onChange={(e) => setQuestion(e.target.value)} /></div>
      <div className="field"><label htmlFor={`${id}a`}>Expected answer <span className="muted">(optional, scores correctness)</span></label><textarea id={`${id}a`} rows={3} maxLength={4000} value={answer} onChange={(e) => setAnswer(e.target.value)} /></div>
      <div className="field"><label htmlFor={`${id}d`}>Expected document <span className="muted">(optional, scores retrieval)</span></label>
        <select id={`${id}d`} value={doc} onChange={(e) => setDoc(e.target.value)}><option value="">Any</option>{documents.map((d) => <option key={d} value={d}>{documentTitle(d)}</option>)}</select></div>
      {error && <p className="error" role="alert">{error}</p>}
    </Dialog>
  );
}
