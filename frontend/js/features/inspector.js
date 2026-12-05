/**
 * Inspector panel: Sources, Pipeline (latency waterfall), Library and
 * retrieval Tuning. Uses the WAI-ARIA tabs pattern.
 */
import { store } from "../store.js";
import { RETRIEVAL_LIMITS, RETRIEVAL_PRESETS, DEFAULT_RETRIEVAL, PIPELINE_STAGES, describePipeline, stageUnavailable } from "../config.js";
import * as actions from "../actions.js";
import { renderTrace } from "./trace.js";
import { openChunkBrowser, openUsageDialog } from "./insights.js";
import { openModelSettings, currentModelLabel } from "./llm-settings.js";
import { h, icon, render, debounce } from "../ui/dom.js";
import {
    clamp, formatDate, normalizeSource, pluralize, scoreToFraction, splitDuration, storage, formatDuration,
} from "../ui/format.js";
import { openUploadDialog } from "./upload.js";

const tabs = Array.from(document.querySelectorAll('#inspector [role="tab"]'));
const panels = {
    sources: document.getElementById("panel-sources"),
    pipeline: document.getElementById("panel-pipeline"),
    library: document.getElementById("panel-library"),
    settings: document.getElementById("panel-settings"),
};

function selectedMessage(state) {
    const { messages, selectedMessageId } = state;
    return (
        messages.find((m) => m.id === selectedMessageId) ||
        [...messages].reverse().find((m) => m.role === "assistant" && m.status === "done") ||
        null
    );
}

function panelEmpty(iconName, title, text) {
    return h("div", { class: "panel-empty" }, icon(iconName), h("strong", { text: title }), text ? h("span", { text }) : null);
}

function section(title, aside, ...children) {
    return h(
        "section",
        { class: "panel-section" },
        h("div", { class: "panel-section__head" }, h("h3", { class: "panel-section__title", text: title }), aside || null),
        ...children
    );
}

/* -------------------------------- Tabs ---------------------------------- */

function setTab(name) {
    for (const t of tabs) {
        const on = t.dataset.tab === name;
        t.setAttribute("aria-selected", String(on));
        t.tabIndex = on ? 0 : -1;
    }
    for (const [key, panel] of Object.entries(panels)) panel.hidden = key !== name;
}

function initTabs() {
    tabs.forEach((t, i) => {
        t.addEventListener("click", () => store.set({ activeTab: t.dataset.tab }));
        t.addEventListener("keydown", (e) => {
            let next = null;
            if (e.key === "ArrowRight") next = tabs[(i + 1) % tabs.length];
            else if (e.key === "ArrowLeft") next = tabs[(i - 1 + tabs.length) % tabs.length];
            else if (e.key === "Home") next = tabs[0];
            else if (e.key === "End") next = tabs[tabs.length - 1];
            if (next) {
                e.preventDefault();
                store.set({ activeTab: next.dataset.tab });
                next.focus();
            }
        });
    });
}

/* ------------------------------- Sources -------------------------------- */

function sourceCard(s, allScores, highlighted) {
    const card = h("article", {
        class: "source-card",
        id: `source-${s.n}`,
        dataset: { highlight: String(highlighted), open: String(highlighted) },
    });
    const textId = `source-text-${s.n}`;
    const head = h(
        "button",
        {
            type: "button",
            class: "source-card__head",
            "aria-expanded": String(highlighted),
            "aria-controls": textId,
            onClick: () => {
                const open = card.dataset.open !== "true";
                card.dataset.open = String(open);
                head.setAttribute("aria-expanded", String(open));
            },
        },
        h("span", { class: "source-card__num", text: String(s.n) }),
        h(
            "span",
            { class: "source-card__info" },
            h("span", { class: "source-card__title", title: s.title, text: s.title }),
            h(
                "span",
                { class: "source-card__meta" },
                s.page !== null ? h("span", { text: `p. ${s.page}` }) : null,
                s.score !== null
                    ? h(
                        "span",
                        { class: "score", title: "Cross-encoder relevance score" },
                        h("span", { class: "score__bar" }, h("span", { class: "score__fill", style: { width: `${Math.round(scoreToFraction(s.score, allScores) * 100)}%` } })),
                        h("span", { class: "mono", text: s.score.toFixed(3) })
                    )
                    : null
            )
        ),
        icon("chevron-down", "source-card__chevron icon--sm")
    );
    card.append(head, h("div", { class: "source-card__text", id: textId, text: s.text || "No text preview available." }));
    return card;
}

// What the Sources panel last showed, so streaming updates don't rebuild it.
let shownSources = { msg: undefined, sources: undefined, highlight: undefined };

function renderSources(state) {
    const msg = selectedMessage(state);
    const prev = shownSources;
    if (prev.msg === msg?.id && prev.sources === msg?.sources && prev.highlight === state.highlightSource) return;
    shownSources = { msg: msg?.id, sources: msg?.sources, highlight: state.highlightSource };
    // Cards animate in only when a different answer's sources appear.
    const enter = prev.msg !== msg?.id || prev.sources !== msg?.sources;
    if (!msg) {
        render(panels.sources, panelEmpty("quote", "No sources yet", "Ask a question and the retrieved passages used to ground the answer will appear here."));
        return;
    }
    const sources = (msg.sources || []).map(normalizeSource);
    if (!sources.length) {
        render(
            panels.sources,
            panelEmpty(
                "route",
                "No retrieval for this answer",
                String(msg.route).toUpperCase() === "CHAT"
                    ? "The router classified this as conversational, so no documents were searched."
                    : "This answer was generated without any retrieved sources."
            )
        );
        return;
    }
    const scores = sources.map((s) => s.score);
    const docs = new Set(sources.map((s) => s.title)).size;
    render(
        panels.sources,
        section(
            `${pluralize(sources.length, "passage")}`,
            h("span", { class: "panel-note", text: `from ${pluralize(docs, "document")}` }),
            h("div", { class: ["source-list", enter ? "source-list--enter" : ""] }, sources.map((s) => sourceCard(s, scores, s.n === state.highlightSource)))
        )
    );
    if (state.highlightSource) {
        requestAnimationFrame(() => {
            document.getElementById(`source-${state.highlightSource}`)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
    }
}

/* ------------------------------- Pipeline ------------------------------- */

const STAGES = [
    { key: "routing", label: "Query routing", color: "var(--stage-route)" },
    { key: "bm25_ms", label: "BM25 sparse search", color: "var(--stage-bm25)" },
    { key: "dense_ms", label: "Dense vector search", color: "var(--stage-dense)" },
    { key: "fusion_ms", label: "RRF fusion", color: "var(--stage-fusion)" },
    { key: "rerank_ms", label: "Cross-encoder rerank", color: "var(--stage-rerank)" },
    { key: "llm_ms", label: "LLM generation", color: "var(--stage-llm)" },
];

function kpi(label, ms, sub) {
    const { value, unit } = splitDuration(ms);
    return h(
        "div",
        { class: "kpi" },
        h("div", { class: "kpi__label", text: label }),
        h("div", { class: "kpi__value" }, value, unit ? h("span", { class: "kpi__unit", text: unit }) : null),
        sub ? h("div", { class: "kpi__sub", text: sub, title: sub }) : null
    );
}

function renderPipeline(state) {
    const msg = selectedMessage(state);
    if (msg?.trace) {
        render(panels.pipeline, renderTrace(msg.trace, { clientMs: msg.clientMs, filename: `trace-${msg.serverId || "answer"}.json` }));
        return;
    }
    if (msg?.hasTrace && msg.serverId) {
        if (msg.traceError) {
            render(panels.pipeline, panelEmpty("alert", "Couldn't load the trace", msg.traceError));
        } else {
            render(panels.pipeline, h("div", { class: "skeleton-nav", "aria-busy": "true" }, [90, 70, 80, 60, 75].map((w) => h("span", { class: "skeleton skeleton--line", style: { width: `${w}%` } }))));
            actions.loadTrace(msg.id);
        }
        return;
    }
    renderLegacyPipeline(state, msg);
}

/** Older answers (saved before traces existed): latency only. */
function renderLegacyPipeline(state, msg) {
    if (!msg) {
        render(panels.pipeline, panelEmpty("activity", "No pipeline trace yet", "Send a query to see routing, retrieval, reranking and generation latency."));
        return;
    }
    const m = msg.metrics || {};
    const r = msg.routing || {};
    const hasTrace = Number.isFinite(msg.clientMs) || Object.keys(m).length || Object.keys(r).length;
    if (!hasTrace) {
        render(
            panels.pipeline,
            panelEmpty("activity", "No trace for this message", "Pipeline metrics are captured for answers generated in this browser session. Ask a new question to record a trace.")
        );
        return;
    }

    const values = {
        routing: Number(r.latency_ms),
        bm25_ms: Number(m.bm25_ms),
        dense_ms: Number(m.dense_ms),
        fusion_ms: Number(m.fusion_ms),
        rerank_ms: Number(m.rerank_ms),
        llm_ms: Number(m.llm_ms),
    };
    const stages = STAGES.filter((s) => Number.isFinite(values[s.key]));
    const retrievalTotal = Number(m.total_ms);
    const max = Math.max(1, ...stages.map((s) => values[s.key]));
    const stageSum = stages.reduce((a, s) => a + values[s.key], 0);
    const isRag = String(msg.route || "").toUpperCase() !== "CHAT";

    const nodes = [];
    nodes.push(
        h(
            "div",
            { class: "kpis" },
            kpi("End-to-end", msg.clientMs, "Measured in your browser"),
            Number.isFinite(retrievalTotal)
                ? Number.isFinite(values.llm_ms)
                    ? kpi("Server total", retrievalTotal, "Retrieval + LLM generation")
                    : kpi("Retrieval", retrievalTotal, "Server-side hybrid search")
                : kpi("Routing", values.routing, r.source ? `via ${r.source}` : "")
        )
    );

    if (stages.length) {
        nodes.push(
            section(
                "Stage latency",
                null,
                h(
                    "div",
                    { class: "stacked", role: "img", "aria-label": "Share of time per stage", style: { marginBottom: "16px" } },
                    stages.map((s) => h("span", { title: `${s.label}: ${formatDuration(values[s.key])}`, style: { flexGrow: String(Math.max(values[s.key], stageSum * 0.01)), background: s.color } }))
                ),
                h(
                    "div",
                    { class: "waterfall" },
                    stages.map((s) =>
                        h(
                            "div",
                            { class: "wf-row" },
                            h(
                                "div",
                                { class: "wf-row__head" },
                                h("span", { class: "wf-row__label" }, h("span", { class: "wf-row__swatch", style: { background: s.color } }), s.label),
                                h("span", { class: "wf-row__value", text: formatDuration(values[s.key]) })
                            ),
                            h("div", { class: "wf-row__track" }, h("span", { class: "wf-row__bar", style: { width: `${clamp((values[s.key] / max) * 100, 0.5, 100)}%`, background: s.color } }))
                        )
                    )
                ),
                Number.isFinite(msg.clientMs) && isRag && !Number.isFinite(values.llm_ms)
                    ? h("p", { class: "panel-note", style: { marginTop: "12px" }, text: `≈ ${formatDuration(Math.max(0, msg.clientMs - stageSum))} remaining in query rewriting, LLM generation and network transfer.` })
                    : null
            )
        );
    }

    const details = [
        ["Route", msg.route ? h("span", { class: `badge ${isRag ? "badge--rag" : "badge--chat"}`, text: String(msg.route) }) : "—"],
        ["Router", r.source ?? "—"],
        ["Confidence", Number.isFinite(Number(r.confidence)) ? `${Math.round(Number(r.confidence) * 100)}%` : "—"],
        ["Rerank model", m.model ?? "—"],
        ["Device", m.device ?? "—"],
        ["Rerank pool", m.candidate_count ?? "—"],
    ];
    nodes.push(
        section(
            "Routing & models",
            null,
            h("dl", { class: "kv" }, details.flatMap(([k, v]) => [h("dt", { text: k }), h("dd", { title: typeof v === "string" ? v : "" }, v)]))
        )
    );

    const used = msg.settings || {};
    if (Object.keys(used).length) {
        nodes.push(
            section(
                "Parameters used",
                null,
                h(
                    "dl",
                    { class: "kv" },
                    Object.entries(RETRIEVAL_LIMITS).flatMap(([k, lim]) => [h("dt", { text: lim.label }), h("dd", { text: String(used[k] ?? "—") })])
                )
            )
        );
    }
    render(panels.pipeline, nodes);
}

/* ------------------------------- Library -------------------------------- */

let libraryFilter = "";

function renderLibrary(state) {
    const { currentCollection, stats, collections } = state;
    if (!currentCollection) {
        render(panels.library, panelEmpty("library", "No collection selected", "Create or pick a collection to see its documents."));
        return;
    }
    if (!stats) {
        render(
            panels.library,
            h("div", { class: "skeleton-nav" }, [90, 70, 80, 60].map((w) => h("span", { class: "skeleton skeleton--line", style: { width: `${w}%` } })))
        );
        return;
    }
    const meta = collections?.find((c) => c.name === currentCollection);
    const docs = Array.isArray(stats.document_list) ? [...stats.document_list].sort((a, b) => a.localeCompare(b)) : [];

    const stat = (label, value) => h("div", { class: "kpi" }, h("div", { class: "kpi__label", text: label }), h("div", { class: "kpi__value", text: String(value ?? 0) }));

    const listEl = h("div", { class: "doc-list", role: "list" });
    const renderDocs = () => {
        const q = libraryFilter.toLowerCase();
        const shown = docs.filter((d) => d.toLowerCase().includes(q));
        render(
            listEl,
            shown.length
                ? shown.map((d) => h("div", { role: "listitem" },
                    h("button", { type: "button", class: "doc-item doc-item--btn", title: `Browse the chunks of ${d}`, onClick: () => openChunkBrowser(d) },
                        icon("file"), h("span", { class: "doc-item__name", text: d }), icon("chevron-right", "icon--sm doc-item__go"))))
                : h("div", { class: "doc-item muted", text: docs.length ? "No documents match your filter." : "No documents uploaded yet." })
        );
    };
    renderDocs();

    const search = docs.length > 5
        ? h("input", {
            class: "input search-input",
            type: "search",
            placeholder: "Filter documents…",
            "aria-label": "Filter documents",
            value: libraryFilter,
            onInput: debounce((e) => {
                libraryFilter = e.target.value;
                renderDocs();
            }, 100),
        })
        : null;

    render(
        panels.library,
        h("div", { class: "stat-grid" }, stat("Documents", stats.documents), stat("Chats", stats.sessions), stat("Messages", stats.messages)),
        meta?.description ? h("p", { class: "panel-note", style: { marginTop: "12px" }, text: meta.description }) : null,
        section(
            "Documents",
            h("button", { type: "button", class: "btn btn--secondary btn--sm", onClick: openUploadDialog }, icon("upload", "icon--sm"), "Upload"),
            search,
            listEl
        ),
        stats.created_at || meta?.created_at
            ? h("p", { class: "panel-note", style: { marginTop: "16px" }, text: `Created ${formatDate(stats.created_at || meta.created_at)}` })
            : null
    );
}

/* ------------------------------- Settings ------------------------------- */

function activePreset(values) {
    return Object.entries(RETRIEVAL_PRESETS).find(([, p]) => Object.entries(p.values).every(([k, v]) => values[k] === v))?.[0] ?? null;
}

function setRetrieval(patch) {
    const next = { ...store.get().retrieval, ...patch };
    // Keep the pipeline coherent.
    if (!next.use_bm25 && !next.use_dense) return;
    if (next.use_rerank && next.final_k > next.rerank_candidates) next.final_k = next.rerank_candidates;
    storage.set("vrl.retrieval", next);
    store.set({ retrieval: next });
}

function slider(key, value, disabled = false) {
    const lim = RETRIEVAL_LIMITS[key];
    const id = `rs-${key}`;
    const fill = (v) => `${((v - lim.min) / (lim.max - lim.min)) * 100}%`;
    const range = h("input", {
        type: "range",
        id,
        min: lim.min,
        max: lim.max,
        step: 1,
        value: String(value),
        disabled,
        "aria-describedby": `${id}-hint`,
        style: { "--fill": fill(value) },
    });
    const num = h("input", {
        type: "number",
        class: "input slider__num",
        min: lim.min,
        max: lim.max,
        step: 1,
        value: String(value),
        disabled,
        "aria-label": `${lim.label} value`,
    });
    range.addEventListener("input", () => {
        num.value = range.value;
        range.style.setProperty("--fill", fill(Number(range.value)));
    });
    range.addEventListener("change", () => setRetrieval({ [key]: Number(range.value) }));
    num.addEventListener("change", () => {
        const v = clamp(Math.round(Number(num.value) || lim.min), lim.min, lim.max);
        setRetrieval({ [key]: v });
    });
    return h(
        "div",
        { class: ["slider", disabled ? "slider--off" : ""] },
        h("div", { class: "slider__head" }, h("label", { class: "slider__label", for: id, text: lim.label }), num),
        h("div", { class: "slider__hint", id: `${id}-hint`, text: lim.hint }),
        range
    );
}

function stageSwitch(stage, values) {
    const unavailable = stageUnavailable(stage, values);
    // The last enabled retriever can't be switched off.
    const lastRetriever =
        (stage.key === "use_bm25" && values.use_bm25 && !values.use_dense) ||
        (stage.key === "use_dense" && values.use_dense && !values.use_bm25);
    const on = Boolean(values[stage.key]) && !unavailable;
    const id = `stage-${stage.key}`;
    const hint = unavailable
        ? "Needs both BM25 and dense search"
        : lastRetriever
            ? "At least one retriever must stay on"
            : stage.hint;
    return h(
        "div",
        { class: ["stage-switch", unavailable ? "stage-switch--na" : ""] },
        h("div", { class: "stage-switch__text" },
            h("label", { class: "stage-switch__label", for: id, text: stage.label }),
            h("div", { class: "stage-switch__hint", text: hint })
        ),
        h("button", {
            type: "button",
            id,
            role: "switch",
            class: "switch",
            "aria-checked": String(on),
            disabled: unavailable || lastRetriever,
            onClick: () => setRetrieval({ [stage.key]: !values[stage.key] }),
        }, h("span", { class: "switch__thumb" }))
    );
}

function pipelineDiagram(values) {
    const node = (label, on) => h("span", { class: ["pd__node", on ? "" : "pd__node--off"], text: label });
    const arrow = () => h("span", { class: "pd__arrow", "aria-hidden": "true", text: "→" });
    const both = values.use_bm25 && values.use_dense;
    return h(
        "div",
        { class: "pd", role: "img", "aria-label": `Pipeline: ${describePipeline(values)}` },
        node("Router", values.router), arrow(),
        node("Rewrite", values.rewrite), arrow(),
        h("span", { class: "pd__stack" }, node("BM25", values.use_bm25), node("Dense", values.use_dense)), arrow(),
        node(both ? (values.use_fusion ? "RRF" : "Interleave") : "Fusion", both), arrow(),
        node("Rerank", values.use_rerank), arrow(),
        node(`Top ${values.final_k}`, true)
    );
}

function renderSettings(state) {
    const values = state.retrieval;
    const current = activePreset(values);
    const isDefault = Object.entries(DEFAULT_RETRIEVAL).every(([k, v]) => values[k] === v);
    const sliderFor = (key) => {
        const stageKey = RETRIEVAL_LIMITS[key].stage;
        const stage = PIPELINE_STAGES.find((x) => x.key === stageKey);
        const off = stageKey ? !values[stageKey] || (stage && stageUnavailable(stage, values)) : false;
        return slider(key, values[key], off);
    };
    render(
        panels.settings,
        section(
            "Model",
            h("button", { type: "button", class: "btn btn--ghost btn--sm", onClick: openUsageDialog }, icon("activity", "icon--sm"), "Usage & cost"),
            h("button", { type: "button", class: "model-card", onClick: openModelSettings },
                icon("cpu"),
                h("span", { class: "model-card__text" },
                    h("span", { class: "model-card__name", text: currentModelLabel() }),
                    h("span", { class: "model-card__hint", text: "Change provider, model or API key" })
                ),
                icon("chevron-right", "icon--sm")
            )
        ),
        section(
            "Presets",
            null,
            h(
                "div",
                { class: "preset-group", role: "group", "aria-label": "Retrieval presets" },
                Object.entries(RETRIEVAL_PRESETS).map(([key, p]) =>
                    h(
                        "button",
                        { type: "button", class: "preset", "aria-pressed": String(current === key), onClick: () => setRetrieval(p.values) },
                        h("div", { class: "preset__name", text: p.name }),
                        h("div", { class: "preset__desc", text: p.desc })
                    )
                )
            )
        ),
        section(
            "Pipeline stages",
            isDefault ? null : h("button", { type: "button", class: "btn btn--ghost btn--sm", text: "Reset", onClick: () => setRetrieval(DEFAULT_RETRIEVAL) }),
            pipelineDiagram(values),
            h("div", { class: "stage-switches" }, PIPELINE_STAGES.map((st) => stageSwitch(st, values)))
        ),
        section(
            "Parameters",
            null,
            Object.keys(RETRIEVAL_LIMITS).map(sliderFor)
        ),
        h("p", { class: "panel-note", style: { marginTop: "16px" }, text: "Saved in this browser and applied to every new question and evaluation run. Open the Trace tab to see what each stage did." })
    );
}

/* -------------------------------- Init ---------------------------------- */

export function initInspector() {
    initTabs();
    store.subscribe((s) => s.activeTab, setTab, { immediate: true });
    store.watch([(s) => s.selectedMessageId, (s) => s.messages, (s) => s.highlightSource], renderSources);
    store.watch([(s) => s.selectedMessageId, (s) => s.messages], renderPipeline);
    store.watch([(s) => s.stats, (s) => s.currentCollection, (s) => s.collections], (s) => {
        if (s.currentCollection !== renderLibrary.last) libraryFilter = "";
        renderLibrary.last = s.currentCollection;
        renderLibrary(s);
    });
    store.watch([(s) => s.retrieval, (s) => s.llmVersion], renderSettings);

    const st = store.get();
    renderSources(st);
    renderPipeline(st);
    renderLibrary(st);
    renderSettings(st);
}
