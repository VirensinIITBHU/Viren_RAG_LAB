/**
 * Chunk browser and Usage & cost dialogs.
 */
import { api } from "../api.js";
import { store } from "../store.js";
import { h, icon, render } from "../ui/dom.js";
import { openDialog } from "../ui/dialog.js";
import { formatCost, formatTokens } from "./trace.js";
import { chunkingLabel } from "./chunking.js";

/* ----------------------------- Chunk browser ----------------------------- */

export async function openChunkBrowser(filename, detail = null) {
    const collection = store.get().currentCollection;
    if (!collection) return;
    const list = h("ol", { class: "chunk-list" });
    const footer = h("div", { class: "chunk-list__footer" });
    let next = null;
    let total = 0;

    async function load(offset) {
        render(footer, h("span", { class: "muted", text: "Loading chunks…" }));
        try {
            const data = await api.documentChunks(collection, filename, offset);
            for (const c of data.chunks) {
                total += 1;
                list.append(h("li", { class: "chunk" },
                    h("div", { class: "chunk__head" },
                        h("span", { class: "chunk__num", text: `#${total}` }),
                        c.page != null ? h("span", { class: "badge", text: `p. ${c.page}` }) : null,
                        h("span", { class: "muted mono", text: c.tokens != null ? `${c.tokens} tok · ${c.chars} chars` : `${c.chars} chars` }),
                        c.chunk_id != null ? h("span", { class: "chunk__id mono", title: "chunk_id (used in traces)", text: String(c.chunk_id) }) : null
                    ),
                    h("p", { class: "chunk__text", text: c.text })
                ));
            }
            next = data.next_offset;
            render(
                footer,
                next ? h("button", { type: "button", class: "btn btn--secondary btn--sm", onClick: () => load(next) }, "Load more") : null,
                h("span", { class: "muted", text: total ? `${total} chunk${total === 1 ? "" : "s"} shown` : "No chunks indexed for this document." })
            );
        } catch (err) {
            render(footer, h("span", { class: "field__error", text: err.message }));
        }
    }

    await openDialog({
        title: filename,
        description: "The chunks this document was split into, exactly as retrieval sees them.",
        wide: true,
        body: h("div", { class: "chunk-browser" },
            detail ? h("div", { class: "chunk-list__strategy" },
                h("span", { class: "badge", text: chunkingLabel(detail.chunking) }),
                detail.chunk_metrics ? h("span", { text: `${detail.chunk_metrics.chunks} chunks · avg ${Math.round(detail.chunk_metrics.tokens.mean)} tok · p95 ${Math.round(detail.chunk_metrics.tokens.p95)} · ${detail.chunk_metrics.clean_start_pct}% clean starts · ${detail.chunk_metrics.over_limit_pct}% over 512` }) : null) : null,
            list, footer),
        onOpen: () => load(null),
        actions: ({ close }) => [h("button", { type: "button", class: "btn btn--primary", text: "Close", onClick: () => close() })],
    });
}

/* ------------------------------ Usage & cost ----------------------------- */

const KIND_LABEL = { chat: "Chat", eval: "Eval answers", judge: "Eval judge", synth: "Question generation" };

export async function openUsageDialog() {
    const body = h("div", { class: "usage" });
    const rangeSel = h("select", { class: "input input--sm", "aria-label": "Time range" },
        [7, 30, 90].map((d) => h("option", { value: String(d), selected: d === 30 }, `Last ${d} days`)));

    async function load() {
        render(body, h("p", { class: "muted", text: "Loading usage…" }));
        try {
            const u = await api.usage(Number(rangeSel.value));
            const t = u.total;
            const maxDayCost = Math.max(0.000001, ...u.by_day.map((d) => d.cost));
            const maxDayTokens = Math.max(1, ...u.by_day.map((d) => d.prompt_tokens + d.completion_tokens));
            const useCost = u.by_day.some((d) => d.cost > 0);
            render(
                body,
                h("div", { class: "kpis kpis--3" },
                    h("div", { class: "kpi" }, h("div", { class: "kpi__label", text: "Est. cost" }), h("div", { class: "kpi__value", text: formatCost(t.cost) }), t.unpriced_calls ? h("div", { class: "kpi__sub", text: `${t.unpriced_calls} calls without a price` }) : null),
                    h("div", { class: "kpi" }, h("div", { class: "kpi__label", text: "Tokens" }), h("div", { class: "kpi__value", text: formatTokens(t.prompt_tokens + t.completion_tokens) }), h("div", { class: "kpi__sub", text: `${formatTokens(t.prompt_tokens)} in · ${formatTokens(t.completion_tokens)} out` })),
                    h("div", { class: "kpi" }, h("div", { class: "kpi__label", text: "Model calls" }), h("div", { class: "kpi__value", text: String(t.calls) }))
                ),
                u.by_day.length ? h("section", { class: "panel-section" },
                    h("h3", { class: "panel-section__title", text: useCost ? "Cost per day" : "Tokens per day" }),
                    h("div", { class: "bars", role: "img", "aria-label": "Usage per day" }, u.by_day.map((d) => {
                        const v = useCost ? d.cost / maxDayCost : (d.prompt_tokens + d.completion_tokens) / maxDayTokens;
                        return h("span", { class: "bars__bar", style: { height: `${Math.max(4, v * 100)}%` }, title: `${d.date}: ${formatCost(d.cost)} · ${formatTokens(d.prompt_tokens + d.completion_tokens)} tokens` });
                    }))
                ) : null,
                h("section", { class: "panel-section" },
                    h("h3", { class: "panel-section__title", text: "By model" }),
                    u.by_model.length ? h("div", { class: "table-wrap" }, h("table", { class: "table" },
                        h("thead", {}, h("tr", {}, ["Provider", "Model", "Calls", "Tokens", "Est. cost"].map((x) => h("th", { text: x })))),
                        h("tbody", {}, u.by_model.map((m) => h("tr", {},
                            h("td", { text: m.provider }),
                            h("td", { class: "mono", title: m.model, text: m.model }),
                            h("td", { class: "mono", text: String(m.calls) }),
                            h("td", { class: "mono", text: formatTokens(m.prompt_tokens + m.completion_tokens) }),
                            h("td", { class: "mono", text: formatCost(m.cost) })
                        )))
                    )) : h("p", { class: "muted", text: "No model calls in this period." })
                ),
                Object.keys(u.by_kind).length ? h("section", { class: "panel-section" },
                    h("h3", { class: "panel-section__title", text: "By activity" }),
                    h("dl", { class: "kv" }, Object.entries(u.by_kind).flatMap(([k, v]) => [
                        h("dt", { text: KIND_LABEL[k] || k }),
                        h("dd", { text: `${formatCost(v.cost)} · ${formatTokens(v.prompt_tokens + v.completion_tokens)} tokens` }),
                    ]))
                ) : null,
                h("p", { class: "panel-note", text: "Costs are estimates from list prices (OpenRouter catalog, Groq price table or your override). Your provider's invoice is authoritative." })
            );
        } catch (err) {
            render(body, h("p", { class: "field__error", text: err.message }));
        }
    }
    rangeSel.addEventListener("change", load);

    await openDialog({
        title: "Usage & cost",
        description: "Tokens and estimated spend across chat and evaluations.",
        wide: true,
        body: h("div", {}, h("div", { class: "field__row", style: { marginBottom: "12px" } }, h("span"), rangeSel), body),
        onOpen: load,
        actions: ({ close }) => [h("button", { type: "button", class: "btn btn--primary", text: "Close", onClick: () => close() })],
    });
}


