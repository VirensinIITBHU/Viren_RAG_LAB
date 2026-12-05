/**
 * Model settings (provider, model, price override) and the user's own API key.
 *
 * The key is stored separately from the other settings: in localStorage only
 * when the user ticks "Remember on this device", otherwise in sessionStorage
 * (cleared when the tab closes). It is sent only to our backend, in the
 * X-LLM-Api-Key header, and only on requests that call a model.
 */

const SETTINGS_KEY = "vrl.llm";
const KEY_PREFIX = "vrl.llmKey.";

const DEFAULTS = Object.freeze({ provider: "server", model: "", priceOverride: null });

function readJSON(storage, key) {
    try {
        const raw = storage.getItem(key);
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
}

export function getLLMSettings() {
    const saved = readJSON(localStorage, SETTINGS_KEY) || {};
    const out = { ...DEFAULTS };
    if (["server", "groq", "openrouter"].includes(saved.provider)) out.provider = saved.provider;
    if (typeof saved.model === "string") out.model = saved.model.slice(0, 200);
    const p = saved.priceOverride;
    if (p && Number.isFinite(Number(p.input)) && Number.isFinite(Number(p.output))) {
        out.priceOverride = { input: Number(p.input), output: Number(p.output) };
    }
    return out;
}

export function saveLLMSettings(settings) {
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify({
            provider: settings.provider,
            model: settings.model,
            priceOverride: settings.priceOverride || null,
        }));
    } catch {
        /* storage unavailable */
    }
}

/** @returns {{key: string, remembered: boolean}} */
export function getStoredKey(provider) {
    if (!provider || provider === "server") return { key: "", remembered: false };
    try {
        const local = localStorage.getItem(KEY_PREFIX + provider);
        if (local) return { key: local, remembered: true };
        return { key: sessionStorage.getItem(KEY_PREFIX + provider) || "", remembered: false };
    } catch {
        return { key: "", remembered: false };
    }
}

export function storeKey(provider, key, remember) {
    try {
        localStorage.removeItem(KEY_PREFIX + provider);
        sessionStorage.removeItem(KEY_PREFIX + provider);
        if (key) (remember ? localStorage : sessionStorage).setItem(KEY_PREFIX + provider, key);
    } catch {
        /* storage unavailable */
    }
}

export function forgetAllKeys() {
    for (const p of ["groq", "openrouter"]) storeKey(p, "", false);
}

/** The `llm` object sent to the backend (null = server default). */
export function llmRequest(settings = getLLMSettings()) {
    if (settings.provider === "server") {
        return settings.model ? { provider: null, model: settings.model } : null;
    }
    const out = { provider: settings.provider, model: settings.model || null };
    if (settings.priceOverride) out.price_override = settings.priceOverride;
    return out;
}

/** Headers carrying the user's key, if they set one for the chosen provider. */
export function llmKeyHeaders(settings = getLLMSettings()) {
    const { key } = getStoredKey(settings.provider);
    return key ? { "X-LLM-Api-Key": key } : {};
}

/** Short label like "OpenRouter · claude-x" for chips. */
export function llmLabel(llm) {
    if (!llm) return "";
    const model = String(llm.model || "").split("/").pop();
    return llm.key === "server" ? `${model} (shared)` : `${llm.provider_label || llm.provider} · ${model}`;
}
