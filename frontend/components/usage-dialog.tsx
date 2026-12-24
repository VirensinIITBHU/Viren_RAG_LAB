"use client";

import { useEffect, useState } from "react";
import { api, errorText } from "@/lib/api";
import { formatCost, formatTokens } from "@/lib/format";
import type { UsageBucket, UsageReport } from "@/lib/types";
import { Figures, Section } from "./ui/bits";
import { Dialog, openModal } from "./ui/overlays";

const KINDS: Record<string, string> = { chat: "Chat", eval: "Evaluation answers", judge: "Evaluation judge", synth: "Question writing" };
const tokens = (b: UsageBucket) => b.prompt_tokens + b.completion_tokens;

export const openUsageDialog = () => void openModal((close) => <UsageDialog close={() => close()} />);

function UsageDialog({ close }: { close: () => void }) {
  const [days, setDays] = useState(30);
  const [state, setState] = useState<{ days: number; data?: UsageReport; error?: string } | null>(null);
  useEffect(() => {
    let current = true;
    api.usage(days).then((data) => current && setState({ days, data }), (e) => current && setState({ days, error: errorText(e) }));
    return () => {
      current = false;
    };
  }, [days]);
  const loaded = state?.days === days ? state : null;
  const u = loaded?.data;
  return (
    <Dialog title="Usage and cost" wide onClose={close} description="Costs are estimates from list prices. Your provider’s bill is what counts.">
      <div className="choices" role="radiogroup" aria-label="Period">
        {[7, 30, 90].map((d) => <button key={d} type="button" role="radio" aria-checked={d === days} onClick={() => setDays(d)}>{d} days</button>)}
      </div>
      {!loaded && <p className="muted">Loading…</p>}
      {loaded?.error && <p className="error">{loaded.error}</p>}
      {u && (
        <>
          <Figures items={[
            { label: "Cost", value: formatCost(u.total.cost), note: u.total.unpriced_calls ? `${u.total.unpriced_calls} calls had no price` : undefined },
            { label: "Tokens", value: formatTokens(tokens(u.total)), note: `${formatTokens(u.total.prompt_tokens)} in, ${formatTokens(u.total.completion_tokens)} out` },
            { label: "Model calls", value: u.total.calls.toLocaleString() },
          ]} />
          {u.by_day.length > 0 && <Days days={u.by_day} />}
          {u.by_model.length > 0 ? (
            <Section title="By model">
              <Table rows={u.by_model.map((m) => ({ name: `${m.model} (${m.provider})`, ...m }))} />
            </Section>
          ) : <p className="muted">No model calls in this period.</p>}
          {Object.keys(u.by_kind).length > 0 && <Section title="By activity"><Table rows={Object.entries(u.by_kind).map(([k, b]) => ({ name: KINDS[k] ?? k, ...b }))} /></Section>}
        </>
      )}
    </Dialog>
  );
}

const Table = ({ rows }: { rows: (UsageBucket & { name: string })[] }) => (
  <div className="table-wrap"><table>
    <thead><tr><th>Name</th><th className="number">Calls</th><th className="number">Tokens</th><th className="number">Cost</th></tr></thead>
    <tbody>{rows.map((r) => <tr key={r.name}><td>{r.name}</td><td className="number">{r.calls}</td><td className="number">{formatTokens(tokens(r))}</td><td className="number">{formatCost(r.cost)}</td></tr>)}</tbody>
  </table></div>
);

function Days({ days }: { days: UsageReport["by_day"] }) {
  const [active, setActive] = useState<number | null>(null);
  const byCost = days.some((d) => d.cost > 0);
  const value = (d: UsageReport["by_day"][number]) => (byCost ? d.cost : tokens(d));
  const max = Math.max(...days.map(value)) || 1;
  const d = active === null ? null : days[active];
  return (
    <Section title={byCost ? "Cost per day" : "Tokens per day"} aside={<span className="hint">{d ? `${d.date}: ${formatCost(d.cost)}, ${formatTokens(tokens(d))} tokens` : `Highest: ${byCost ? formatCost(max) : formatTokens(max)}`}</span>}>
      <div className="days" onMouseLeave={() => setActive(null)}>
        {days.map((x, i) => (
          <button key={x.date} type="button" aria-label={`${x.date}: ${formatCost(x.cost)}, ${tokens(x)} tokens`} onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onBlur={() => setActive(null)}>
            <span style={{ height: `${Math.max(2, (value(x) / max) * 100)}%` }} />
          </button>
        ))}
      </div>
      <p className="hint days-axis"><span>{days[0].date}</span><span>{days.length > 1 && days[days.length - 1].date}</span></p>
    </Section>
  );
}
