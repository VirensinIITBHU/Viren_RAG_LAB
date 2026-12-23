"use client";

import { useId } from "react";
import { clamp } from "@/lib/format";
import { fusionAvailable, PARAMS, PRESETS, sameRetrieval, STAGES, stageOn } from "@/lib/pipeline";
import { setRetrieval, useStore } from "@/lib/store";
import { Section } from "../ui/bits";

export function RetrievalSettings() {
  const values = useStore((s) => s.retrieval);
  const preset = PRESETS.find((p) => sameRetrieval(values, p.values));
  const id = useId();
  return (
    <>
      <p className="hint">Applies to your next question and to new evaluation runs.</p>
      <Section title="Preset">
        <div className="choices" role="radiogroup" aria-label="Preset">
          {PRESETS.map((p) => <button key={p.id} type="button" role="radio" aria-checked={preset === p} onClick={() => setRetrieval(p.values)}>{p.name}</button>)}
        </div>
      </Section>
      <Section title="Steps">
        {STAGES.map((s) => {
          const only = (s.key === "use_bm25" && !values.use_dense) || (s.key === "use_dense" && !values.use_bm25);
          const unavailable = s.key === "use_fusion" && !fusionAvailable(values);
          return (
            <label key={s.key} className="switch-row">
              <span>{s.label}<span className="hint">{unavailable ? "Needs both BM25 and dense search" : only ? "At least one search must stay on" : s.hint}</span></span>
              <input type="checkbox" role="switch" checked={stageOn(values, s.key)} disabled={unavailable || only} onChange={(e) => setRetrieval({ [s.key]: e.target.checked })} />
            </label>
          );
        })}
      </Section>
      <Section title="Amounts">
        {PARAMS.map((p) => (
          <div key={p.key} className="number-row">
            <label htmlFor={id + p.key}>{p.label}<span className="hint">{p.hint}</span></label>
            <input
              key={values[p.key]} id={id + p.key} type="number" min={p.min} max={p.max} defaultValue={values[p.key]} disabled={p.stage && !stageOn(values, p.stage)}
              onBlur={(e) => {
                const v = clamp(Math.round(Number(e.target.value)) || p.min, p.min, p.max);
                e.target.value = String(v);
                setRetrieval({ [p.key]: v });
              }}
              onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            />
          </div>
        ))}
      </Section>
    </>
  );
}
