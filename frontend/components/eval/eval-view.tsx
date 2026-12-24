"use client";

import { Plus } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "@/lib/api";
import type { EvalSet, EvalSetSummary } from "@/lib/types";
import { Empty, Menu, Tabs } from "../ui/bits";
import { confirmDialog, promptDialog, toast } from "../ui/overlays";
import { attempt } from "./attempt";
import { isActive } from "./metrics";
import { Questions } from "./questions";
import { Runs } from "./runs";

export function EvalView({ collection }: { collection: string }) {
  const [sets, setSets] = useState<EvalSetSummary[] | null>(null);
  const [error, setError] = useState("");
  const [id, setId] = useState<number | null>(null);
  const [set, setSet] = useState<EvalSet | null>(null);
  const [tab, setTab] = useState<"questions" | "runs">("questions");

  const loadSets = useCallback((select?: number) =>
    api.evalSets(collection).then(({ sets: list }) => {
      setError("");
      setSets(list);
      setId((old) => select ?? (list.some((s) => s.id === old) ? old : (list[0]?.id ?? null)));
    }, (e) => {
      setSets([]);
      setError(errorText(e));
    }), [collection]);
  const loadSet = useCallback((setId: number) =>
    api.evalSet(setId).then((next) => {
      setSet(next);
      setSets((old) => old?.map((s) => (s.id === setId ? { ...s, name: next.name, items: next.items.length } : s)) ?? null);
    }, (e) => toast(errorText(e), "error")), []);
  useEffect(() => void loadSets(), [loadSets]);
  useEffect(() => {
    if (id !== null) void loadSet(id);
  }, [id, loadSet]);

  // While a run is going, fetch its progress every two seconds.
  const active = set?.runs.filter(isActive).map((r) => r.id).join() ?? "";
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(async () => {
      const updates = await Promise.all(active.split(",").map((r) => api.run(Number(r)))).catch(() => null);
      if (!updates) return; // a missed poll: the next one catches up
      setSet((old) => old && { ...old, runs: old.runs.map((r) => updates.find((u) => u.id === r.id) ?? r) });
      for (const r of updates) if (!isActive(r)) toast(r.status === "failed" ? `${r.name} failed. ${r.error ?? ""}` : `${r.name} finished.`, r.status === "failed" ? "error" : "info");
    }, 2000);
    return () => clearInterval(timer);
  }, [active]);

  const create = async () => {
    const name = await promptDialog({ title: "New test set", label: "Name", action: "Create test set" });
    if (name) await attempt(async () => {
      const created = await api.createEvalSet(collection, name);
      setTab("questions");
      await loadSets(created.id);
    });
  };
  const rename = async () => {
    const name = await promptDialog({ title: "Rename test set", label: "Name", value: set!.name, action: "Rename" });
    if (name && (await attempt(() => api.renameEvalSet(set!.id, name)))) await loadSet(set!.id);
  };
  const remove = async () => {
    if (!(await confirmDialog({ title: `Delete ${set!.name}?`, description: "Its questions, runs and results are deleted for good.", action: "Delete test set" }))) return;
    if (await attempt(() => api.deleteEvalSet(set!.id))) await loadSets();
  };

  if (!sets) return <Empty title="Loading test sets…" />;
  if (error) return <Empty title="Couldn’t load test sets" action={<button className="button" onClick={() => void loadSets()}>Try again</button>}>{error}</Empty>;
  if (!sets.length)
    return (
      <Empty title="Measure how good the answers are" action={<button className="button button-primary" onClick={() => void create()}>Create a test set</button>}>
        A test set is a list of questions. Run it with different retrieval settings or models, then compare accuracy, speed and cost.
      </Empty>
    );
  const open = set?.id === id ? set : null;
  return (
    <div className="eval">
      <nav className="eval-sets" aria-label="Test sets">
        <div className="nav-head"><h2>Test sets</h2><button className="icon-button" aria-label="New test set" title="New test set" onClick={() => void create()}><Plus /></button></div>
        <ul>{sets.map((s) => <li key={s.id} className="nav-item"><button aria-current={s.id === id ? "page" : undefined} onClick={() => setId(s.id)}><span className="truncate">{s.name}</span><span className="count">{s.items}</span></button></li>)}</ul>
      </nav>
      <div className="eval-main">
        {!open ? <p className="muted">Loading…</p> : (
          <>
            <div className="eval-head">
              <h2>{open.name}</h2>
              <Menu label="Test set options" items={[{ label: "Rename", onSelect: () => void rename() }, { label: "Delete", danger: true, onSelect: () => void remove() }]} />
              <Tabs label="Test set" value={tab} onChange={setTab} tabs={[{ id: "questions", label: "Questions", count: open.items.length }, { id: "runs", label: "Runs", count: open.runs.length }]} />
            </div>
            {tab === "questions" ? <Questions set={open} reload={() => loadSet(open.id)} /> : <Runs key={open.id} set={open} reload={() => loadSet(open.id)} />}
          </>
        )}
      </div>
    </div>
  );
}
