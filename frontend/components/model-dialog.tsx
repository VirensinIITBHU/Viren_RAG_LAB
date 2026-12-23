"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import { api, errorText } from "@/lib/api";
import { keyHeader, loadKey, saveKey, type LlmSettings, type ProviderId, type StoredKey } from "@/lib/llm-settings";
import { setLlm, useStore } from "@/lib/store";
import type { Model, Provider } from "@/lib/types";
import { confirmDialog, Dialog, openModal, toast } from "./ui/overlays";

const PROVIDERS: { id: ProviderId; label: string; placeholder?: string }[] = [
  { id: "server", label: "Shared" }, { id: "groq", label: "Groq", placeholder: "gsk_…" }, { id: "openrouter", label: "OpenRouter", placeholder: "sk-or-…" },
];
const NO_KEY: StoredKey = { key: "", remembered: false };

function price(p: Model["pricing"]) {
  if (p?.input == null || p.output == null) return "no price listed";
  if (!p.input && !p.output) return "free";
  const f = (v: number) => `$${v.toFixed(v < 0.1 ? 3 : 2)}`;
  return `${f(p.input)} in, ${f(p.output)} out per 1M`;
}

export const openModelDialog = () => void openModal((done) => {
  const close = () => done();
  return (
    <ModelForm close={close}>
      {(body, footer, save) => (
        <Dialog title="Model" wide description="Use the shared model, or your own key for any model from Groq or OpenRouter." onClose={close} onSubmit={save} footer={footer}>{body}</Dialog>
      )}
    </ModelForm>
  );
});

/** Picking a model, framed by whoever shows it: a dialog or a popover. */
export function ModelForm({ close, children }: { close: () => void; children: (body: ReactNode, footer: ReactNode, save: () => void) => ReactNode }) {
  const [draft, setDraft] = useState<LlmSettings>(useStore.getState().llm);
  const [keys, setKeys] = useState({ server: NO_KEY, groq: loadKey("groq"), openrouter: loadKey("openrouter") });
  const [providers, setProviders] = useState<Provider[]>([]);
  // Reloads when the provider changes, or when a key is entered (Groq lists models per key).
  const [listKey, setListKey] = useState(0);
  const [list, setList] = useState<{ for: string; models?: Model[]; error?: string } | null>(null);
  const [filter, setFilter] = useState("");
  const [message, setMessage] = useState<{ text: string; bad?: boolean } | null>(null);
  const [testing, setTesting] = useState(false);
  const id = useId();

  const { provider, model } = draft;
  const shared = provider === "server";
  const { key, remembered } = keys[provider];
  const info = PROVIDERS.find((p) => p.id === provider)!;
  const request = `${provider}/${listKey}`;

  useEffect(() => {
    api.providers().then((r) => setProviders(r.providers), () => {});
  }, []);
  useEffect(() => {
    let current = true;
    const headers = provider === "server" ? {} : keyHeader(keys[provider].key);
    api.models(provider === "server" ? "groq" : provider, headers).then(
      (r) => current && setList({ for: request, models: r.models }),
      (e) => current && setList({ for: request, error: errorText(e) }),
    );
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- not on every typed character of the key
  }, [request]);

  const loaded = list?.for === request ? list : null;
  const available = (loaded?.models ?? []).filter((m) => !shared || m.server_allowed);
  const q = filter.trim().toLowerCase();
  const shown = available.filter((m) => m.id.toLowerCase().includes(q) || m.name?.toLowerCase().includes(q)).slice(0, 200);
  const chosen = available.find((m) => m.id === model);
  const sharedModels = providers.find((p) => p.id === "groq")?.server_models ?? [];
  const change = (patch: Partial<LlmSettings>) => {
    setDraft({ ...draft, ...patch });
    setMessage(null);
  };
  const setKey = (patch: Partial<StoredKey>) => setKeys({ ...keys, [provider]: { ...keys[provider], ...patch } });

  const problem = () => (shared ? null : !key ? "Paste your API key, or use the shared model." : !model ? "Choose a model." : null);
  const test = async () => {
    const text = problem();
    if (text) return setMessage({ text, bad: true });
    setTesting(true);
    setMessage(null);
    try {
      setMessage({ text: `The key works. ${model} replied in ${Math.round((await api.testModel(provider, model, keyHeader(key))).ms)} ms.` });
    } catch (e) {
      setMessage({ text: errorText(e), bad: true });
    }
    setTesting(false);
  };
  const save = () => {
    const text = problem();
    if (text) return setMessage({ text, bad: true });
    saveKey("groq", keys.groq);
    saveKey("openrouter", keys.openrouter);
    setLlm(draft);
    toast("Model saved.");
    close();
  };
  const forget = async () => {
    if (!(await confirmDialog({ title: "Forget your API keys?", description: "Removes your Groq and OpenRouter keys from this browser.", action: "Forget keys" }))) return;
    saveKey("groq", NO_KEY);
    saveKey("openrouter", NO_KEY);
    const settings: LlmSettings = { provider: "server", model: "", priceOverride: null };
    setKeys({ server: NO_KEY, groq: NO_KEY, openrouter: NO_KEY });
    setDraft(settings);
    setLlm(settings);
  };
  const own = draft.priceOverride;
  return children(
    <>
      <div className="choices" role="radiogroup" aria-label="Provider">
        {PROVIDERS.map((p) => (
          <button key={p.id} type="button" role="radio" aria-checked={p.id === provider} onClick={() => { if (p.id !== provider) { change({ provider: p.id, model: "", priceOverride: null }); setFilter(""); } }}>{p.label}</button>
        ))}
      </div>
      {shared ? (
        <p className="hint">{sharedModels.length ? "Runs on this site’s Groq key, with a limited choice of models." : "This server has no shared key. Use your own Groq or OpenRouter key."}</p>
      ) : (
        <div className="field">
          <div className="field-head">
            <label htmlFor={`${id}k`}>{info.label} API key</label>
            {providers.find((p) => p.id === provider)?.keys_url && <a className="link" target="_blank" rel="noopener noreferrer" href={providers.find((p) => p.id === provider)!.keys_url}>Get a key</a>}
          </div>
          <input id={`${id}k`} type="password" autoComplete="off" spellCheck={false} placeholder={info.placeholder} value={key}
            onChange={(e) => setKey({ key: e.target.value.trim() })} onBlur={() => provider === "groq" && key && setListKey(listKey + 1)} />
          <p className="hint">Kept in this browser and sent with your questions. The server doesn’t store it.</p>
          <div className="row">
            <label className="check"><input type="checkbox" checked={remembered} onChange={(e) => setKey({ remembered: e.target.checked })} />Remember on this device</label>
            <button type="button" className="button button-small" disabled={testing} onClick={() => void test()}>{testing ? "Testing…" : "Test key"}</button>
          </div>
        </div>
      )}
      {message && <p className={message.bad ? "error" : "success"} role="status">{message.text}</p>}
      <div className="field">
        <label htmlFor={`${id}m`}>Model{model && <span className="muted"> {model}</span>}</label>
        {!shared && <input id={`${id}m`} type="search" placeholder="Search models" value={filter} onChange={(e) => setFilter(e.target.value)} />}
        <div className="models" role="radiogroup" aria-label="Model">
          {shared && <button type="button" role="radio" aria-checked={!model} onClick={() => change({ model: "" })}><span>Default</span></button>}
          {shown.map((m) => (
            <button key={m.id} type="button" role="radio" aria-checked={m.id === model} onClick={() => change({ model: m.id })}>
              <span className="truncate">{m.id}</span>
              <span className="muted">{[m.context_length && `${Math.round(m.context_length / 1000)}k context`, price(m.pricing)].filter(Boolean).join(", ")}</span>
            </button>
          ))}
          {!shared && q && !available.some((m) => m.id === filter.trim()) && <button type="button" role="radio" aria-checked={model === filter.trim()} onClick={() => change({ model: filter.trim() })}>Use “{filter.trim()}”</button>}
          {!loaded && <p className="muted">Loading models…</p>}
          {loaded?.error && <p className="muted">{!shared && !key ? "Paste your key to list its models." : loaded.error}</p>}
        </div>
      </div>
      {!shared && (
        <details>
          <summary>Pricing <span className="muted">{own ? "your prices" : chosen ? price(chosen.pricing) : ""}</span></summary>
          <label className="check"><input type="checkbox" checked={Boolean(own)} onChange={(e) => change({ priceOverride: e.target.checked ? { input: chosen?.pricing?.input ?? 0, output: chosen?.pricing?.output ?? 0 } : null })} />Use my own prices (USD per 1M tokens)</label>
          {own && (
            <div className="row">
              {(["input", "output"] as const).map((side) => (
                <label key={side} className="check">{side === "input" ? "In" : "Out"}<input type="number" min={0} step="0.01" value={own[side]} onChange={(e) => change({ priceOverride: { ...own, [side]: Math.max(0, Number(e.target.value) || 0) } })} /></label>
              ))}
            </div>
          )}
        </details>
      )}
    </>,
    <>
        {(keys.groq.key || keys.openrouter.key) && <button type="button" className="button button-quiet push" onClick={() => void forget()}>Forget keys</button>}
        <button type="button" className="button" onClick={close}>Cancel</button>
        <button type="submit" className="button button-primary">Save</button>
      </>,
    save,
  );
}
