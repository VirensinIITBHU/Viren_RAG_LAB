/**
 * The chosen model and the user's own API key. The key is kept apart from the
 * other settings: in localStorage only with "Remember on this device",
 * otherwise in sessionStorage, which the browser clears with the tab. It is
 * sent only on requests that call a model, in the X-LLM-Api-Key header.
 */
import { shortModel, storage } from "./format";

export type ProviderId = "server" | "groq" | "openrouter";
export interface LlmSettings { provider: ProviderId; model: string; priceOverride: { input: number; output: number } | null }
export interface StoredKey { key: string; remembered: boolean }

const SETTINGS = "vrl.llm";
const KEY = "vrl.llmKey.";
export const DEFAULT_LLM: LlmSettings = { provider: "server", model: "", priceOverride: null };

export function loadLlmSettings(): LlmSettings {
  const saved = (storage.get(SETTINGS) ?? {}) as Partial<LlmSettings>;
  const price = saved.priceOverride;
  return {
    provider: saved.provider === "groq" || saved.provider === "openrouter" ? saved.provider : "server",
    model: typeof saved.model === "string" ? saved.model.slice(0, 200) : "",
    priceOverride: price && Number.isFinite(price.input) && Number.isFinite(price.output) ? { input: price.input, output: price.output } : null,
  };
}
export const saveLlmSettings = (s: LlmSettings) => storage.set(SETTINGS, s);

export function loadKey(provider: ProviderId): StoredKey {
  try {
    const kept = localStorage.getItem(KEY + provider);
    return kept ? { key: kept, remembered: true } : { key: sessionStorage.getItem(KEY + provider) ?? "", remembered: false };
  } catch {
    return { key: "", remembered: false };
  }
}
export function saveKey(provider: ProviderId, { key, remembered }: StoredKey) {
  try {
    localStorage.removeItem(KEY + provider);
    sessionStorage.removeItem(KEY + provider);
    if (key) (remembered ? localStorage : sessionStorage).setItem(KEY + provider, key);
  } catch {
    /* storage unavailable */
  }
}

/** The `llm` field of a request; null means the server's default. */
export function llmRequest(s: LlmSettings) {
  if (s.provider === "server") return s.model ? { provider: null, model: s.model } : null;
  return { provider: s.provider, model: s.model || null, ...(s.priceOverride ? { price_override: s.priceOverride } : {}) };
}
export const keyHeader = (key: string): Record<string, string> => (key ? { "X-LLM-Api-Key": key } : {});
export const llmKeyHeaders = (s: LlmSettings) => (s.provider === "server" ? {} : keyHeader(loadKey(s.provider).key));

export const modelLabel = (s: LlmSettings) => (s.model ? shortModel(s.model) : "Shared model");
