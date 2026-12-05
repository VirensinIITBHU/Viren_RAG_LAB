/**
 * Model settings dialog: choose a provider (shared server key, Groq or
 * OpenRouter), paste your own API key, pick any model, see its price.
 */
import { api } from "../api.js";
import { store } from "../store.js";
import { h, icon, render, debounce } from "../ui/dom.js";
import { openDialog, confirmDialog } from "../ui/dialog.js";
import { toast } from "../ui/toast.js";
import {
    getLLMSettings, saveLLMSettings, getStoredKey, storeKey, forgetAllKeys, llmLabel,
} from "../llm-store.js";

const PROVIDERS = [
    { id: "server", label: "Shared", hint: "Free, limited models" },
    { id: "groq", label: "Groq", hint: "Your key · very fast" },
    { id: "openrouter", label: "OpenRouter", hint: "Your key · 300+ models" },
];

export function formatPrice(p) {
    if (!p || p.input == null || p.output == null) return "price unknown";
    const f = (v) => (v === 0 ? "free" : `$${v < 0.1 ? v.toFixed(3) : v.toFixed(2)}`);
    if (p.input === 0 && p.output === 0) return "free";
    return `${f(p.input)} in · ${f(p.output)} out /1M`;
}

function formatContext(n) {
    if (!n) return "";
    return n >= 1000 ? `${Math.round(n / 1000)}k ctx` : `${n} ctx`;
}

/** Short summary for buttons, e.g. "OpenRouter · claude-x". */
export function currentModelLabel() {
    const s = getLLMSettings();
    if (s.provider === "server") return s.model ? `${s.model.split("/").pop()} (shared)` : "Shared model";
    return llmLabel({ provider: s.provider, provider_label: PROVIDERS.find((p) => p.id === s.provider)?.label, model: s.model || "choose a model" });
}

export async function openModelSettings() {
    const saved = getLLMSettings();
    const state = {
        provider: saved.provider,
        model: saved.model,
        priceOverride: saved.priceOverride,
        keys: {
            groq: getStoredKey("groq"),
            openrouter: getStoredKey("openrouter"),
        },
        providers: null,
        models: {},       // provider -> [{id, name, context_length, pricing, server_allowed}]
        modelsError: {},
        filter: "",
    };

    const providerRow = h("div", { class: "seg", role: "radiogroup", "aria-label": "Provider" });
    const keySection = h("div");
    const modelSection = h("div");
    const priceSection = h("div");
    const status = h("p", { class: "field__hint", role: "status" });

    const keyFor = (p) => state.keys[p]?.key || "";
    const keyHeaders = (p) => (keyFor(p) ? { "X-LLM-Api-Key": keyFor(p) } : {});

    async function loadProviders() {
        try {
            state.providers = (await api.llmProviders()).providers;
        } catch {
            state.providers = [];
        }
        renderAll();
    }

    async function loadModels(force = false) {
        const p = state.provider === "server" ? "groq" : state.provider;
        if (state.models[p] && !force) return;
        state.modelsError[p] = null;
        state.models[p] = null;
        renderModels();
        try {
            const headers = state.provider === "server" ? {} : keyHeaders(p);
            state.models[p] = (await api.llmModels(p, headers)).models;
        } catch (err) {
            state.models[p] = [];
            state.modelsError[p] = err.message;
        }
        renderModels();
    }

    function renderProviders() {
        render(
            providerRow,
            PROVIDERS.map((p) =>
                h(
                    "button",
                    {
                        type: "button",
                        role: "radio",
                        class: "seg__item",
                        "aria-checked": String(state.provider === p.id),
                        onClick: () => {
                            if (state.provider === p.id) return;
                            state.provider = p.id;
                            state.model = "";
                            state.filter = "";
                            renderAll();
                            loadModels();
                        },
                    },
                    h("span", { class: "seg__label", text: p.label }),
                    h("span", { class: "seg__hint", text: p.hint })
                )
            )
        );
    }

    function renderKey() {
        if (state.provider === "server") {
            const groq = state.providers?.find((p) => p.id === "groq");
            const allowed = groq?.server_models || [];
            render(
                keySection,
                h(
                    "div",
                    { class: "callout callout--info" },
                    icon("alert"),
                    h(
                        "div",
                        {},
                        h("strong", { text: "Shared server key. " }),
                        allowed.length
                            ? `Uses the app's Groq key, limited to ${allowed.join(", ")}. Add your own Groq or OpenRouter key to use any model.`
                            : "The server has no shared key configured. Add your own Groq or OpenRouter key."
                    )
                )
            );
            return;
        }
        const p = state.provider;
        const info = state.providers?.find((x) => x.id === p);
        const input = h("input", {
            id: "llm-key",
            class: "input input--mono",
            type: "password",
            autocomplete: "off",
            spellcheck: "false",
            placeholder: p === "groq" ? "gsk_…" : "sk-or-…",
            value: keyFor(p),
            "aria-describedby": "llm-key-hint",
            onInput: (e) => {
                state.keys[p] = { ...state.keys[p], key: e.target.value.trim() };
            },
            // Groq lists the models your key can use; OpenRouter's catalog is
            // public, so only Groq needs a reload when the key changes.
            onChange: () => {
                if (p === "groq") loadModels(true);
            },
        });
        const reveal = h("button", {
            type: "button",
            class: "icon-btn icon-btn--sm",
            "aria-label": "Show key",
            onClick: () => {
                input.type = input.type === "password" ? "text" : "password";
                reveal.setAttribute("aria-label", input.type === "password" ? "Show key" : "Hide key");
            },
        }, icon("eye"));
        const remember = h("input", {
            type: "checkbox",
            id: "llm-remember",
            checked: Boolean(state.keys[p]?.remembered),
            onChange: (e) => (state.keys[p] = { ...state.keys[p], remembered: e.target.checked }),
        });
        const testBtn = h("button", { type: "button", class: "btn btn--secondary btn--sm" }, icon("check"), "Test key");
        testBtn.addEventListener("click", async () => {
            if (!keyFor(p)) {
                status.textContent = "Paste a key first.";
                return;
            }
            if (!state.model) {
                status.textContent = "Choose a model first, then test.";
                return;
            }
            testBtn.setAttribute("aria-busy", "true");
            testBtn.disabled = true;
            status.textContent = "Testing…";
            try {
                const r = await api.llmTest({ provider: p, model: state.model }, keyHeaders(p));
                status.textContent = `✓ Works: ${r.llm.model} replied in ${Math.round(r.ms)} ms.`;
            } catch (err) {
                status.textContent = `✗ ${err.message}`;
            } finally {
                testBtn.removeAttribute("aria-busy");
                testBtn.disabled = false;
            }
        });
        render(
            keySection,
            h(
                "div",
                { class: "field" },
                h("div", { class: "field__row" },
                    h("label", { class: "field__label", for: "llm-key", text: `${info?.label || p} API key` }),
                    info?.keys_url ? h("a", { href: info.keys_url, target: "_blank", rel: "noopener noreferrer", class: "field__link", text: "Get a key ↗" }) : null
                ),
                h("div", { class: "input-group" }, input, reveal),
                h("div", { class: "field__row" },
                    h("label", { class: "check" }, remember, h("span", { text: "Remember on this device" })),
                    testBtn
                ),
                h("p", { class: "field__hint", id: "llm-key-hint", text: "Stays in this browser and is sent only to the VirenRAGLab backend with your requests. The server never stores it." })
            )
        );
    }

    function renderModels() {
        const p = state.provider === "server" ? "groq" : state.provider;
        const all = state.models[p];
        const head = h("div", { class: "field__row" },
            h("span", { class: "field__label", text: "Model" }),
            state.provider !== "server"
                ? h("button", { type: "button", class: "btn btn--ghost btn--sm", onClick: () => loadModels(true) }, icon("refresh"), "Reload")
                : null
        );

        if (all === null) {
            render(modelSection, head, h("div", { class: "model-list" }, h("div", { class: "model-list__empty", text: "Loading models…" })));
            return;
        }
        if (all === undefined) {
            render(modelSection, head, h("div", { class: "model-list" }, h("div", { class: "model-list__empty", text: state.provider === "groq" ? "Paste your Groq key to list its models." : "Loading…" })));
            return;
        }

        let models = all;
        if (state.provider === "server") models = all.filter((m) => m.server_allowed);
        const q = state.filter.toLowerCase();
        const shown = q ? models.filter((m) => m.id.toLowerCase().includes(q) || String(m.name || "").toLowerCase().includes(q)) : models;
        const custom = state.provider !== "server" && q && !models.some((m) => m.id === state.filter.trim());

        const search = state.provider !== "server" ? h("input", {
            class: "input",
            type: "search",
            placeholder: `Search ${models.length} models…`,
            "aria-label": "Search models",
            value: state.filter,
            onInput: debounce((e) => {
                state.filter = e.target.value;
                renderModels();
                modelSection.querySelector('input[type="search"]')?.focus();
            }, 120),
        }) : null;

        const row = (m) => h(
            "button",
            {
                type: "button",
                role: "radio",
                class: "model-row",
                "aria-checked": String(state.model === m.id),
                onClick: () => {
                    state.model = m.id;
                    renderModels();
                    renderPrice();
                },
            },
            h("span", { class: "model-row__id", text: m.id }),
            h("span", { class: "model-row__meta" },
                m.context_length ? h("span", { text: formatContext(m.context_length) }) : null,
                h("span", { class: m.pricing ? "" : "muted", text: formatPrice(m.pricing) })
            )
        );

        const list = h(
            "div",
            { class: "model-list", role: "radiogroup", "aria-label": "Models" },
            shown.slice(0, 200).map(row),
            custom ? h("button", {
                type: "button",
                class: "model-row model-row--custom",
                onClick: () => {
                    state.model = state.filter.trim();
                    renderModels();
                    renderPrice();
                },
            }, icon("plus"), `Use “${state.filter.trim()}”`) : null,
            !shown.length && !custom ? h("div", { class: "model-list__empty", text: state.modelsError[p] || "No models match." }) : null
        );
        render(modelSection, head, search, list, state.modelsError[p] ? h("p", { class: "field__error", text: state.modelsError[p] }) : null);
    }

    function renderPrice() {
        if (state.provider === "server") {
            render(priceSection);
            return;
        }
        const p = state.provider === "server" ? "groq" : state.provider;
        const model = (state.models[p] || []).find((m) => m.id === state.model);
        const enabled = Boolean(state.priceOverride);
        const inp = h("input", { class: "input input--sm", type: "number", min: 0, step: "0.01", "aria-label": "Input price per 1M tokens", value: state.priceOverride?.input ?? model?.pricing?.input ?? "", disabled: !enabled });
        const out = h("input", { class: "input input--sm", type: "number", min: 0, step: "0.01", "aria-label": "Output price per 1M tokens", value: state.priceOverride?.output ?? model?.pricing?.output ?? "", disabled: !enabled });
        const sync = () => {
            if (state.priceOverride) state.priceOverride = { input: Number(inp.value) || 0, output: Number(out.value) || 0 };
        };
        inp.addEventListener("input", sync);
        out.addEventListener("input", sync);
        const toggle = h("input", {
            type: "checkbox",
            checked: enabled,
            onChange: (e) => {
                state.priceOverride = e.target.checked ? { input: Number(inp.value) || 0, output: Number(out.value) || 0 } : null;
                inp.disabled = out.disabled = !e.target.checked;
            },
        });
        render(
            priceSection,
            h("div", { class: "field" },
                h("div", { class: "field__row" },
                    h("span", { class: "field__label", text: "Pricing" }),
                    h("span", { class: "field__hint", text: model ? `List price: ${formatPrice(model.pricing)}` : "" })
                ),
                h("label", { class: "check" }, toggle, h("span", { text: "Use my own prices (USD per 1M tokens)" })),
                h("div", { class: "price-row" }, h("span", { text: "In $" }), inp, h("span", { text: "Out $" }), out),
                h("p", { class: "field__hint", text: "Costs are estimates from list prices; your provider's bill may differ." })
            )
        );
    }

    function renderAll() {
        renderProviders();
        renderKey();
        renderModels();
        renderPrice();
    }

    const result = await openDialog({
        title: "Model & API key",
        description: "Bring your own Groq or OpenRouter key to use any model. Costs are estimated per answer.",
        wide: true,
        body: h("div", { class: "llm-settings" }, providerRow, keySection, modelSection, priceSection, status),
        onOpen: () => {
            renderAll();
            loadProviders();
            loadModels();
        },
        actions: ({ close, form }) => {
            form.addEventListener("submit", (e) => {
                e.preventDefault();
                if (state.provider !== "server" && !keyFor(state.provider)) {
                    status.textContent = "Paste your API key, or choose Shared.";
                    return;
                }
                if (state.provider !== "server" && !state.model) {
                    status.textContent = "Choose a model.";
                    return;
                }
                close("save");
            });
            return [
                h("button", {
                    type: "button",
                    class: "btn btn--ghost btn--danger-text",
                    text: "Forget keys",
                    onClick: async () => {
                        const ok = await confirmDialog({ title: "Forget saved API keys?", description: "Removes your Groq and OpenRouter keys from this browser.", confirmLabel: "Forget keys", danger: true });
                        if (!ok) return;
                        forgetAllKeys();
                        state.keys = { groq: { key: "", remembered: false }, openrouter: { key: "", remembered: false } };
                        if (state.provider !== "server") state.provider = "server";
                        renderAll();
                        loadModels(true);
                    },
                }),
                h("span", { class: "dialog__spacer" }),
                h("button", { type: "button", class: "btn btn--ghost", text: "Cancel", onClick: () => close() }),
                h("button", { type: "submit", class: "btn btn--primary", text: "Save" }),
            ];
        },
    });

    if (result !== "save") return;
    for (const p of ["groq", "openrouter"]) {
        storeKey(p, state.keys[p]?.key || "", Boolean(state.keys[p]?.remembered));
    }
    saveLLMSettings({ provider: state.provider, model: state.model, priceOverride: state.priceOverride });
    store.set((s) => ({ llmVersion: s.llmVersion + 1 }));
    toast.success("Model saved", currentModelLabel());
}
