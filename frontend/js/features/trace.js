/**
 * Trace view: the full pipeline trace of one answer. Shared by the inspector
 * (chat answers) and the Evaluation lab (per-question results).
 */
import { h, icon } from "../ui/dom.js";
import { clamp, copyToClipboard, formatDuration, splitDuration } from "../ui/format.js";
import { toast } from "../ui/toast.js";

const STAGE_META = {
    bm25: { label: "BM25 sparse search", color: "var(--stage-bm25)" },
    dense: { label: "Dense vector search", color: "var(--stage-dense)" },
    fusion: { label: "Fusion", color: "var(--stage-fusion)" },
    rerank: { label: "Cross-encoder rerank", color: "var(--stage-rerank)" },
};

const SCORE_LABEL = { bm25: "BM25", cosine: "cosine", rrf: "RRF", rerank: "rerank" };

export function formatCost(cost, { partial = false } = {}) {
    if (cost === null || cost === undefined) return "—";
    if (cost === 0) return "$0";
    const s = cost < 0.0001 ? `<$0.0001` : cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(3)}`;
    return partial ? `≥ ${s}` : s;
}

export function formatTokens(n) {
    if (!Number.isFinite(n)) return "—";
    return n >= 10000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function kpi(label, value, unit, sub) {
    return h(
        "div",
        { class: "kpi" },
        h("div", { class: "kpi__label", text: label }),
        h("div", { class: "kpi__value" }, value, unit ? h("span", { class: "kpi__unit", text: unit }) : null),
        sub ? h("div", { class: "kpi__sub", text: sub, title: sub }) : null
    );
}

function durationKpi(label, ms, sub) {
    const { value, unit } = splitDuration(ms);
    return kpi(label, value, unit, sub);
}

function section(title, aside, ...children) {
    return h(
        "section",
        { class: "panel-section" },
        h("div", { class: "panel-section__head" }, h("h3", { class: "panel-section__title", text: title }), aside || null),
        ...children
    );
}

/* ------------------------------ Funnel ---------------------------------- */

function movement(item) {
    if (item.prev_rank) {
        const d = item.prev_rank - item.rank;
        if (d > 0) return h("span", { class: "rank-move rank-move--up", title: `Up from #${item.prev_rank}`, text: `▲${d}` });
        if (d < 0) return h("span", { class: "rank-move rank-move--down", title: `Down from #${item.prev_rank}`, text: `▼${-d}` });
        return h("span", { class: "rank-move", title: "Same rank", text: "＝" });
    }
    const parts = [];
    if (item.bm25_rank) parts.push(`B#${item.bm25_rank}`);
    if (item.dense_rank) parts.push(`D#${item.dense_rank}`);
    return parts.length ? h("span", { class: "rank-move rank-move--src", title: "Rank in BM25 (B) / dense (D) lists", text: parts.join(" ") }) : null;
}

function candidateRow(item, finalIds) {
    const inFinal = finalIds.has(String(item.chunk_id));
    return h(
        "li",
        { class: ["cand", inFinal ? "cand--final" : ""], title: item.snippet || "" },
        h("span", { class: "cand__rank", text: `#${item.rank}` }),
        h(
            "span",
            { class: "cand__body" },
            h("span", { class: "cand__title", text: `${item.paper || "Unknown"}${item.page != null ? ` · p.${item.page}` : ""}` }),
            item.snippet ? h("span", { class: "cand__snippet", text: item.snippet }) : null
        ),
        h(
            "span",
            { class: "cand__side" },
            h("span", { class: "cand__score mono", text: item.score == null ? "—" : Number(item.score).toFixed(3) }),
            movement(item),
            inFinal ? h("span", { class: "cand__badge", text: "in context" }) : null
        )
    );
}

function stageCard(stage, finalIds) {
    const meta = STAGE_META[stage.name] || { label: stage.name, color: "var(--text-muted)" };
    let label = meta.label;
    if (stage.name === "fusion" && stage.method === "rrf") label = `RRF fusion (k=${stage.rrf_k})`;
    if (stage.name === "fusion" && stage.method === "interleave") label = "Interleave (fusion off)";

    if (!stage.enabled) {
        const why = stage.name === "fusion" && stage.method === "single-retriever" ? "only one retriever on" : "switched off";
        return h(
            "div",
            { class: "stage-card stage-card--off" },
            h("div", { class: "stage-card__head" },
                h("span", { class: "stage-card__swatch", style: { background: meta.color } }),
                h("span", { class: "stage-card__title", text: label }),
                h("span", { class: "badge", text: why })
            )
        );
    }

    const items = stage.items || [];
    const scoreType = items[0]?.score_type;
    const first = items.slice(0, 6);
    const rest = items.slice(6);
    return h(
        "div",
        { class: "stage-card" },
        h("div", { class: "stage-card__head" },
            h("span", { class: "stage-card__swatch", style: { background: meta.color } }),
            h("span", { class: "stage-card__title", text: label }),
            h("span", { class: "stage-card__stat mono", text: `${stage.count} → ${stage.ms != null ? formatDuration(stage.ms) : ""}` })
        ),
        stage.model ? h("div", { class: "stage-card__sub", text: `${stage.model} on ${stage.device}` }) : null,
        scoreType ? h("div", { class: "stage-card__sub", text: `Scores: ${SCORE_LABEL[scoreType] || scoreType}` }) : null,
        items.length
            ? h("ol", { class: "cand-list" }, first.map((it) => candidateRow(it, finalIds)))
            : h("p", { class: "panel-note", text: "No candidates." }),
        rest.length
            ? h("details", { class: "cand-more" },
                h("summary", { text: `Show ${rest.length} more` }),
                h("ol", { class: "cand-list", start: 7 }, rest.map((it) => candidateRow(it, finalIds))))
            : null
    );
}

/* ------------------------------ Export ---------------------------------- */

function exportButtons(trace, filename) {
    const json = () => JSON.stringify(trace, null, 2);
    return h(
        "div",
        { class: "btn-row" },
        h("button", {
            type: "button",
            class: "btn btn--secondary btn--sm",
            onClick: async () => {
                const ok = await copyToClipboard(json());
                ok ? toast.success("Trace copied", "JSON is on your clipboard.") : toast.error("Couldn't copy");
            },
        }, icon("copy", "icon--sm"), "Copy JSON"),
        h("button", {
            type: "button",
            class: "btn btn--secondary btn--sm",
            onClick: () => {
                const url = URL.createObjectURL(new Blob([json()], { type: "application/json" }));
                const a = h("a", { href: url, download: filename });
                document.body.append(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
            },
        }, icon("download", "icon--sm"), "Download")
    );
}

/* ------------------------------ Main ------------------------------------ */

/**
 * @param {object} trace       trace JSON from the backend
 * @param {{clientMs?: number, filename?: string}} [opts]
 * @returns {Node[]}
 */
export function renderTrace(trace, { clientMs, filename = "trace.json" } = {}) {
    const nodes = [];
    const usage = trace.usage || {};
    const calls = trace.llm_calls || [];
    const finalIds = new Set((trace.final || []).map((f) => String(f.chunk_id)));
    const llm = trace.llm || {};

    // ---- KPIs
    nodes.push(
        h(
            "div",
            { class: "kpis kpis--3" },
            durationKpi("End-to-end", clientMs ?? trace.timings?.total_ms, clientMs ? "Measured in your browser" : "Server time"),
            kpi("Tokens", formatTokens(usage.total_tokens), null, usage.total_tokens ? `${formatTokens(usage.prompt_tokens)} in · ${formatTokens(usage.completion_tokens)} out${usage.estimated ? " (est.)" : ""}` : ""),
            kpi("Est. cost", formatCost(trace.cost, { partial: usage.cost_partial }), null, trace.cost == null ? "No price for this model" : "Based on list prices")
        )
    );

    // ---- Latency waterfall
    const timings = [];
    const router = trace.router || {};
    if (Number.isFinite(router.latency_ms) && router.source !== "DISABLED") timings.push({ label: `Routing (${String(router.source || "").toLowerCase()})`, ms: router.latency_ms, color: "var(--stage-route)" });
    for (const c of calls.filter((c) => c.kind === "rewrite")) timings.push({ label: "Query rewrite", ms: c.ms, color: "var(--stage-route)" });
    for (const s of trace.stages || []) {
        if (s.enabled && Number.isFinite(s.ms)) timings.push({ label: (STAGE_META[s.name] || {}).label || s.name, ms: s.ms, color: (STAGE_META[s.name] || {}).color });
    }
    for (const c of calls.filter((c) => c.kind === "generate")) timings.push({ label: "LLM generation", ms: c.ms, color: "var(--stage-llm)", sub: c.ttft_ms ? `first token ${formatDuration(c.ttft_ms)}` : null });
    if (timings.length) {
        const max = Math.max(1, ...timings.map((t) => t.ms || 0));
        nodes.push(section(
            "Stage latency",
            null,
            h("div", { class: "waterfall" }, timings.map((t) =>
                h("div", { class: "wf-row" },
                    h("div", { class: "wf-row__head" },
                        h("span", { class: "wf-row__label" }, h("span", { class: "wf-row__swatch", style: { background: t.color } }), t.label),
                        h("span", { class: "wf-row__value", text: `${formatDuration(t.ms)}${t.sub ? ` · ${t.sub}` : ""}` })
                    ),
                    h("div", { class: "wf-row__track" }, h("span", { class: "wf-row__bar", style: { width: `${clamp(((t.ms || 0) / max) * 100, 0.5, 100)}%`, background: t.color } }))
                )
            ))
        ));
    }

    // ---- Query
    const rw = trace.rewrite;
    const route = trace.route || router.route;
    nodes.push(section(
        "Query",
        route ? h("span", { class: `badge ${String(route).toUpperCase() === "CHAT" ? "badge--chat" : "badge--rag"}`, text: route }) : null,
        h("dl", { class: "kv kv--wrap" },
            h("dt", { text: "Asked" }), h("dd", { text: trace.query || "—" }),
            rw?.changed ? [h("dt", { text: "Rewritten" }), h("dd", { text: rw.rewritten })] : null,
            rw && !rw.changed ? [h("dt", { text: "Rewrite" }), h("dd", { class: "muted", text: rw.skipped || "unchanged" })] : null,
            h("dt", { text: "Router" }), h("dd", { text: router.source ? `${router.source} · ${Math.round((router.confidence ?? 0) * 100)}%` : "—" })
        )
    ));

    // ---- Retrieval funnel
    if (String(route || "").toUpperCase() !== "CHAT" && (trace.stages || []).length) {
        nodes.push(section(
            "Retrieval funnel",
            h("span", { class: "panel-note", text: `${(trace.final || []).length} chunks to the LLM` }),
            h("div", { class: "funnel" }, (trace.stages || []).map((s) => stageCard(s, finalIds)))
        ));
    }

    // ---- LLM calls
    if (calls.length) {
        nodes.push(section(
            "Model calls",
            h("span", { class: "panel-note", text: llm.model ? `${llm.provider_label || llm.provider} · ${llm.key === "server" ? "shared key" : "your key"}` : "" }),
            h("div", { class: "table-wrap" },
                h("table", { class: "table" },
                    h("thead", {}, h("tr", {}, ["Call", "Model", "In", "Out", "Cost", "Time"].map((t) => h("th", { text: t })))),
                    h("tbody", {}, calls.map((c) => h("tr", {},
                        h("td", { text: c.kind }),
                        h("td", { class: "mono", title: c.model, text: String(c.model || "").split("/").pop() }),
                        h("td", { class: "mono", text: formatTokens(c.usage?.prompt_tokens) }),
                        h("td", { class: "mono", text: formatTokens(c.usage?.completion_tokens) }),
                        h("td", { class: "mono", text: formatCost(c.cost) }),
                        h("td", { class: "mono", text: formatDuration(c.ms) })
                    )))
                )
            )
        ));
    }

    // ---- Prompt
    if (trace.prompt) {
        nodes.push(section(
            "Prompt",
            h("span", { class: "panel-note", text: `${trace.prompt.length.toLocaleString()} chars${trace.prompt_truncated ? " (truncated)" : ""}` }),
            h("details", { class: "prompt-view" }, h("summary", { text: "Show the exact prompt sent to the model" }), h("pre", { class: "prompt-view__pre", text: trace.prompt }))
        ));
    }

    if (trace.error) nodes.push(h("div", { class: "callout callout--danger" }, icon("alert"), h("span", { text: trace.error })));

    nodes.push(section("Export", null, exportButtons(trace, filename)));
    return nodes;
}
