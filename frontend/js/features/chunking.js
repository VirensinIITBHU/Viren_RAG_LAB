/**
 * Chunking strategy panel (upload dialog → Advanced options).
 *
 * Pick a strategy and its parameters, preview how the selected PDFs would be
 * chunked (with quality metrics, a token-length histogram and sample chunks),
 * or compare every strategy side by side before indexing. Nothing is indexed
 * until the user uploads.
 */
import { api } from "../api.js";
import { h, icon, render } from "../ui/dom.js";
import { formatBytes, formatDuration, prettyDocTitle, storage } from "../ui/format.js";
import { toast } from "../ui/toast.js";

const KEY = "vrl.chunking";
const EMBED_LIMIT = 512;

export const CHUNKING_DEFAULT = Object.freeze({
    strategy: "recursive",
    chunk_size: 128,
    chunk_overlap: 20,
    min_chunk_tokens: 16,
    breakpoint_percentile: 90,
});

export const STRATEGIES = [
    { id: "recursive", label: "Recursive", hint: "Paragraphs → lines → words until it fits. Strong default.", overlap: true },
    { id: "fixed", label: "Fixed tokens", hint: "Equal token windows. Predictable, ignores sentences.", overlap: true },
    { id: "sentence", label: "Sentence", hint: "Whole sentences packed to size. Clean boundaries.", overlap: true },
    { id: "paragraph", label: "Paragraph", hint: "Keeps paragraphs together; long ones split by sentence.", overlap: false },
    { id: "semantic", label: "Semantic", hint: "Embeds sentences, splits where the topic shifts. Slower.", overlap: false },
    { id: "page", label: "Page", hint: "One chunk per PDF page. Big, mixed-topic chunks.", overlap: true },
];
const byId = Object.fromEntries(STRATEGIES.map((s) => [s.id, s]));

export function loadChunking() {
    const saved = storage.get(KEY, null);
    return saved && byId[saved.strategy] ? { ...CHUNKING_DEFAULT, ...saved } : { ...CHUNKING_DEFAULT };
}

export function chunkingLabel(cfg) {
    if (!cfg) return "Recursive · 500 chars (legacy)";
    const s = byId[cfg.strategy] || { label: cfg.strategy, overlap: false };
    const parts = [s.label, `${cfg.chunk_size} tok`];
    if (s.overlap && cfg.chunk_overlap) parts.push(`${cfg.chunk_overlap} overlap`);
    if (cfg.strategy === "semantic") parts.push(`p${cfg.breakpoint_percentile}`);
    return parts.join(" · ");
}

const isDefault = (cfg) => Object.keys(CHUNKING_DEFAULT).every((k) => cfg[k] === CHUNKING_DEFAULT[k]);

/* ------------------------------- Metrics --------------------------------- */

const pct = (v) => (v == null ? "—" : `${Number(v).toFixed(v >= 10 || v === 0 ? 0 : 1)}%`);
const num = (v, d = 0) => (v == null ? "—" : Number(v).toLocaleString(undefined, { maximumFractionDigits: d }));

/** Metric catalog: label, formatter, explanation, and which direction is better. */
const METRICS = [
    { key: "chunks", label: "Chunks", fmt: (m) => num(m.chunks), hint: "Number of chunks (and vectors) these documents produce." },
    { key: "mean", label: "Avg tokens", fmt: (m) => num(m.tokens.mean, 0), sub: (m) => `median ${num(m.tokens.median)} · σ ${num(m.tokens.std)}`, hint: "Average chunk length in embedding-model tokens." },
    { key: "p95", label: "p95 tokens", fmt: (m) => num(m.tokens.p95), sub: (m) => `min ${num(m.tokens.min)} · max ${num(m.tokens.max)}`, hint: "95% of chunks are at most this long." },
    { key: "over_limit_pct", label: "Over 512 limit", fmt: (m) => pct(m.over_limit_pct), better: "low", hint: "Chunks longer than the embedding model's 512-token limit. Text past the limit is silently cut off before embedding." },
    { key: "tiny_pct", label: "Tiny chunks", fmt: (m) => pct(m.tiny_pct), better: "low", hint: "Chunks under 32 tokens. They carry little context and add noise to retrieval." },
    { key: "size_cv", label: "Size variation", fmt: (m) => num(m.size_cv, 2), better: "low", hint: "Coefficient of variation of chunk length (σ / mean). Lower is more uniform." },
    { key: "clean_start_pct", label: "Clean starts", fmt: (m) => pct(m.clean_start_pct), better: "high", hint: "Chunks that start at the beginning of a sentence instead of mid-sentence." },
    { key: "clean_end_pct", label: "Clean ends", fmt: (m) => pct(m.clean_end_pct), better: "high", hint: "Chunks that end at a sentence boundary." },
    { key: "coverage_pct", label: "Coverage", fmt: (m) => pct(m.coverage_pct), better: "high", hint: "Share of the documents' text that lands in at least one chunk." },
    { key: "duplication", label: "Duplication", fmt: (m) => `${num(m.duplication, 2)}×`, better: "low", hint: "Total chunk tokens ÷ document tokens. Above 1× is overlap: more storage and repeated context." },
    { key: "context_tokens_at_k", label: "Context / answer", fmt: (m) => `${num(m.context_tokens_at_k)} tok`, sub: (m) => `at top-${m.final_k}`, hint: "Tokens the LLM reads per answer at top-k 5. Drives latency and cost." },
    { key: "vector_bytes", label: "Index size", fmt: (m) => formatBytes(m.vector_bytes), hint: "Vector storage: chunks × 384 dimensions × 4 bytes (excludes payload text)." },
    { key: "chunking_ms", label: "Chunking time", fmt: (m) => (m.chunking_ms == null ? "—" : formatDuration(m.chunking_ms)), hint: "Time to split these documents (embedding not included)." },
];
const SEMANTIC_METRICS = [
    { key: "adjacent_similarity", label: "Neighbour similarity", fmt: (m) => num(m.semantic?.adjacent_similarity, 2), better: "low", hint: "Mean cosine similarity between consecutive chunks. Lower means chunks are more distinct from their neighbours." },
    { key: "cohesion", label: "Cohesion", fmt: (m) => num(m.semantic?.cohesion, 2), better: "high", hint: "Similarity between the two halves of each chunk. Higher means each chunk stays on one topic." },
    { key: "estimated_embed_s", label: "Embed time (est.)", fmt: (m) => (m.semantic ? `${num(m.semantic.estimated_embed_s, 1)} s` : "—"), hint: "Estimated time to embed all chunks on this server, from a timed sample." },
];

const metricValue = (m, key) => {
    if (key === "mean") return m.tokens.mean;
    if (key === "p95") return m.tokens.p95;
    if (["adjacent_similarity", "cohesion", "estimated_embed_s"].includes(key)) return m.semantic?.[key];
    return m[key];
};

function warnings(m) {
    const out = [];
    if (m.over_limit_pct > 0) out.push(["alert", "serious", `${pct(m.over_limit_pct)} of chunks exceed the 512-token embedding limit and will be truncated. Lower the chunk size.`]);
    if (m.tiny_pct >= 15) out.push(["alert", "warning", `${pct(m.tiny_pct)} of chunks are under 32 tokens. Raise the minimum chunk size or use a packing strategy.`]);
    if (m.clean_start_pct < 50) out.push(["alert", "warning", `Only ${pct(m.clean_start_pct)} of chunks start at a sentence. Sentence, paragraph or semantic chunking keeps thoughts intact.`]);
    if (m.duplication > 1.35) out.push(["alert", "warning", `Overlap duplicates ${Math.round((m.duplication - 1) * 100)}% of the text. Consider a smaller overlap.`]);
    if (m.coverage_pct < 98) out.push(["alert", "warning", `${pct(100 - m.coverage_pct)} of the text isn't in any chunk.`]);
    if (!out.length) out.push(["check", "good", "No issues found: sizes fit the embedding model and boundaries look clean."]);
    return out;
}

/* ------------------------------- Histogram ------------------------------- */

const SVG_NS = "http://www.w3.org/2000/svg";
function s(tag, attrs = {}, ...children) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, String(v));
    children.flat().forEach((c) => c && el.appendChild(c instanceof Node ? c : document.createTextNode(String(c))));
    return el;
}

/** Token-length histogram: one hue, thin bars, a dashed 512-token reference line, hover tooltips. */
function histogram(hist) {
    const W = 560, H = 150, padL = 34, padB = 26, padT = 10, padR = 8;
    const { edges, counts, bin_width: bw } = hist;
    const maxX = Math.max(edges[edges.length - 1], EMBED_LIMIT + bw);
    const maxY = Math.max(2, Math.ceil(Math.max(...counts) * 1.15));
    const x = (v) => padL + ((W - padL - padR) * v) / maxX;
    const y = (v) => padT + (H - padT - padB) * (1 - v / maxY);
    const wrap = h("div", { class: "chist" });
    const tip = h("div", { class: "chist__tip", hidden: true });
    const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, class: "chist__svg", role: "img", "aria-label": "Histogram of chunk lengths in tokens" });

    // recessive grid: 3 horizontal lines
    [0.5, 1].forEach((f) => {
        const v = Math.round(maxY * f);
        svg.appendChild(s("line", { x1: padL, x2: W - padR, y1: y(v), y2: y(v), class: "chist__grid" }));
        svg.appendChild(s("text", { x: padL - 6, y: y(v) + 3, class: "chist__axis", "text-anchor": "end" }, v));
    });
    svg.appendChild(s("line", { x1: padL, x2: W - padR, y1: y(0), y2: y(0), class: "chist__base" }));

    counts.forEach((c, i) => {
        const x0 = x(edges[i]) + 1, x1 = x(edges[i + 1]) - 1; // 2px gap between bars
        const bwPx = Math.max(1, x1 - x0);
        if (c > 0) {
            const top = y(c), r = Math.min(4, bwPx / 2, (y(0) - top) / 2);
            // rounded data-end, square at the baseline
            const d = `M${x0},${y(0)} V${top + r} Q${x0},${top} ${x0 + r},${top} H${x1 - r} Q${x1},${top} ${x1},${top + r} V${y(0)} Z`;
            svg.appendChild(s("path", { d, class: "chist__bar" }));
        }
        const hit = s("rect", { x: x(edges[i]), y: padT, width: x(edges[i + 1]) - x(edges[i]), height: H - padT - padB, class: "chist__hit", tabindex: 0 });
        const show = () => {
            tip.hidden = false;
            tip.textContent = `${edges[i]}–${edges[i + 1]} tokens: ${c} chunk${c === 1 ? "" : "s"}`;
            tip.style.left = `${(x((edges[i] + edges[i + 1]) / 2) / W) * 100}%`;
            hit.classList.add("is-hover");
        };
        const hide = () => { tip.hidden = true; hit.classList.remove("is-hover"); };
        hit.addEventListener("mouseenter", show);
        hit.addEventListener("focus", show);
        hit.addEventListener("mouseleave", hide);
        hit.addEventListener("blur", hide);
        svg.appendChild(hit);
    });

    // x labels: 0, ~midpoints, max
    const ticks = [0, Math.round(maxX / 4 / 8) * 8, Math.round(maxX / 2 / 8) * 8, Math.round((3 * maxX) / 4 / 8) * 8];
    ticks.forEach((t) => svg.appendChild(s("text", { x: x(t), y: H - 8, class: "chist__axis", "text-anchor": "middle" }, t)));
    svg.appendChild(s("text", { x: W - padR, y: H - 8, class: "chist__axis", "text-anchor": "end" }, "tokens"));

    // reference line at the embedding limit
    if (EMBED_LIMIT <= maxX) {
        svg.appendChild(s("line", { x1: x(EMBED_LIMIT), x2: x(EMBED_LIMIT), y1: padT, y2: y(0), class: "chist__limit" }));
        svg.appendChild(s("text", { x: x(EMBED_LIMIT) - 4, y: padT + 9, class: "chist__limit-label", "text-anchor": "end" }, "512 embed limit"));
    }
    wrap.append(svg, tip);
    return wrap;
}

/* ------------------------------- Rendering ------------------------------- */

function metricGrid(m) {
    const all = [...METRICS, ...(m.semantic ? SEMANTIC_METRICS : [])];
    return h("div", { class: "cmetrics" }, all.map((d) => h("div", { class: "cmetric", title: d.hint },
        h("span", { class: "cmetric__label", text: d.label }),
        h("span", { class: "cmetric__value mono", text: d.fmt(m) }),
        d.sub ? h("span", { class: "cmetric__sub", text: d.sub(m) }) : null)));
}

function sampleList(samples) {
    return h("ol", { class: "csamples" }, samples.map((c) => {
        const ov = Math.min(c.overlap_chars || 0, c.text.length);
        return h("li", { class: "csample" },
            h("div", { class: "csample__head" },
                h("span", { class: "csample__n mono", text: `#${c.index + 1}` }),
                h("span", { class: "csample__doc", title: c.paper_name, text: prettyDocTitle(c.paper_name).title }),
                c.page != null ? h("span", { class: "csample__pill", text: `p. ${c.page}` }) : null,
                h("span", { class: ["csample__pill mono", c.tokens > EMBED_LIMIT ? "is-over" : ""], text: `${c.tokens} tok` }),
                ov ? h("span", { class: "csample__pill csample__pill--ov", title: "Text repeated from the previous chunk", text: `${ov} chars overlap` }) : null),
            h("p", { class: "csample__text" },
                ov ? h("mark", { class: "csample__ov", title: "Overlap with the previous chunk", text: c.text.slice(0, ov) }) : null,
                c.text.slice(ov) + (c.truncated ? " …" : "")));
    }));
}

function previewView(data, cfg) {
    const r = data.results[0];
    const m = r.metrics;
    return h("div", { class: "cpreview" },
        h("div", { class: "cpreview__head" },
            h("strong", { text: chunkingLabel(cfg) }),
            h("span", { class: "muted", text: `${data.documents.length} document${data.documents.length === 1 ? "" : "s"} · ${m.pages} pages · ${num(m.doc_tokens)} tokens${data.truncated ? ` · first ${data.max_pages} pages` : ""}` })),
        h("ul", { class: "cwarn" }, warnings(m).map(([ic, tone, text]) => h("li", { class: `cwarn__item cwarn__item--${tone}` }, icon(ic, "icon--sm"), h("span", { text })))),
        metricGrid(m),
        h("div", { class: "csection" },
            h("div", { class: "csection__title", text: "Chunk length distribution" }),
            histogram(m.histogram)),
        h("div", { class: "csection" },
            h("div", { class: "csection__title" }, `First ${r.samples.length} chunks`, h("span", { class: "muted", text: " · highlighted text is overlap with the previous chunk" })),
            sampleList(r.samples)));
}

function compareView(data, onUse, current) {
    const cols = [...METRICS.filter((d) => d.key !== "vector_bytes"), ...(data.results[0].metrics.semantic ? SEMANTIC_METRICS : [])];
    const best = {};
    for (const d of cols) {
        if (!d.better) continue;
        const vals = data.results.map((r) => metricValue(r.metrics, d.key)).filter((v) => v != null);
        if (vals.length) best[d.key] = d.better === "low" ? Math.min(...vals) : Math.max(...vals);
    }
    return h("div", { class: "ccompare" },
        h("p", { class: "muted ccompare__note" }, "Same documents, every strategy at your current size settings. ", h("strong", { text: "Bold" }), " marks the best value in each quality column; hover a heading for its meaning."),
        h("div", { class: "table-wrap" }, h("table", { class: "table ccompare__table" },
            h("thead", {}, h("tr", {}, h("th", { text: "Strategy" }), cols.map((d) => h("th", { title: d.hint, text: d.label })), h("th", { text: "" }))),
            h("tbody", {}, data.results.map((r) => {
                const sel = r.config.strategy === current.strategy;
                return h("tr", { class: sel ? "is-selected" : "" },
                    h("td", {}, h("div", { class: "run-name", text: byId[r.config.strategy]?.label || r.config.strategy }), h("div", { class: "muted run-sub", text: chunkingLabel(r.config).split(" · ").slice(1).join(" · ") })),
                    cols.map((d) => {
                        const v = metricValue(r.metrics, d.key);
                        const isBest = d.better && v != null && v === best[d.key] && data.results.length > 1;
                        return h("td", { class: ["mono", isBest ? "is-best" : ""] }, d.fmt(r.metrics), isBest ? h("span", { class: "sr-only", text: " (best)" }) : null);
                    }),
                    h("td", {}, sel
                        ? h("span", { class: "badge", text: "Selected" })
                        : h("button", { type: "button", class: "btn btn--secondary btn--sm", onClick: () => onUse(r.config), text: "Use" })));
            })))));
}

/* --------------------------------- Panel --------------------------------- */

/**
 * @param {{ getFiles: () => File[] }} opts
 * @returns {{ el: HTMLElement, getConfig: () => object }}
 */
export function createChunkingPanel({ getFiles }) {
    let cfg = loadChunking();
    let semantic = false;
    let busy = false;
    let controller = null;
    const results = h("div", { class: "cresults", "aria-live": "polite" });
    const summary = h("span", { class: "adv__summary" });
    const body = h("div", { class: "chunking" });

    const save = () => storage.set(KEY, cfg);
    const set = (patch) => {
        cfg = { ...cfg, ...patch };
        if (cfg.chunk_overlap > Math.floor(cfg.chunk_size / 2)) cfg.chunk_overlap = Math.floor(cfg.chunk_size / 2);
        if (cfg.min_chunk_tokens >= cfg.chunk_size) cfg.min_chunk_tokens = Math.max(0, Math.floor(cfg.chunk_size / 4));
        save();
        draw();
    };

    const slider = (key, label, min, max, step, hint, suffix = "tokens") => {
        const id = `chk-${key}`;
        const value = cfg[key];
        const range = h("input", { type: "range", id, min, max, step, value, "aria-describedby": `${id}-hint`,
            onInput: (e) => { numBox.value = e.target.value; },
            onChange: (e) => set({ [key]: Number(e.target.value) }) });
        const numBox = h("input", { type: "number", class: "input input--sm mono", min, max, step, value, "aria-label": label,
            onChange: (e) => set({ [key]: Math.max(min, Math.min(max, Number(e.target.value) || min)) }) });
        return h("div", { class: "cparam" },
            h("div", { class: "cparam__head" }, h("label", { for: id, text: label }), h("span", { class: "cparam__val" }, numBox, h("span", { class: "muted", text: suffix }))),
            range,
            h("div", { class: "cparam__hint", id: `${id}-hint`, text: hint }));
    };

    async function run(compare) {
        const files = getFiles();
        if (!files.length) {
            toast.info("Add PDFs first", "Choose the PDFs you want to upload, then preview how they'll be chunked.");
            return;
        }
        controller?.abort();
        controller = new AbortController();
        busy = true;
        draw();
        render(results, h("div", { class: "cresults__loading" }, h("span", { class: "spinner", "aria-hidden": "true" }),
            compare ? "Chunking with all six strategies…" : "Chunking…", semantic ? " Embedding a sample for semantic metrics." : ""));
        try {
            const configs = compare ? STRATEGIES.map((st) => ({ ...cfg, strategy: st.id })) : [cfg];
            const data = await api.chunkingPreview(files, configs, { semantic, signal: controller.signal });
            render(results, compare
                ? compareView(data, (c) => { set({ strategy: c.strategy }); toast.success("Strategy selected", chunkingLabel(cfg)); }, cfg)
                : previewView(data, cfg));
        } catch (err) {
            if (err.code === "aborted") return;
            render(results, h("div", { class: "cresults__error" }, icon("alert", "icon--sm"), err.message));
        } finally {
            busy = false;
            draw();
        }
    }

    function draw() {
        summary.textContent = isDefault(cfg) ? `Default · ${chunkingLabel(cfg)}` : chunkingLabel(cfg);
        const st = byId[cfg.strategy];
        const words = Math.round(cfg.chunk_size * 0.75);
        render(body,
            h("div", { class: "seg seg--3 cstrats", role: "radiogroup", "aria-label": "Chunking strategy" },
                STRATEGIES.map((x) => h("button", {
                    type: "button", role: "radio", class: "seg__item", "aria-checked": String(cfg.strategy === x.id),
                    onClick: () => set({ strategy: x.id }),
                }, h("span", { class: "seg__label", text: x.label }), h("span", { class: "seg__hint", text: x.hint })))),
            h("div", { class: "cparams" },
                slider("chunk_size", cfg.strategy === "page" ? "Max page chunk" : "Chunk size", 32, 1024, 16,
                    cfg.chunk_size > EMBED_LIMIT
                        ? `≈ ${words} words. Above the 512-token embedding limit: text past it is truncated.`
                        : `≈ ${words} words. The embedding model reads up to 512 tokens.`),
                st.overlap
                    ? slider("chunk_overlap", "Overlap", 0, Math.floor(cfg.chunk_size / 2), 4, "Tokens repeated from the previous chunk so ideas aren't cut in half.")
                    : null,
                cfg.strategy === "semantic"
                    ? slider("breakpoint_percentile", "Breakpoint percentile", 50, 99, 1, "Split where the gap between neighbouring sentences is above this percentile. Lower = more, smaller chunks.", "")
                    : null,
                cfg.strategy !== "fixed"
                    ? slider("min_chunk_tokens", "Minimum chunk", 0, Math.min(256, cfg.chunk_size - 16), 4, "Smaller pieces are merged into the previous chunk.")
                    : null),
            h("div", { class: "cactions" },
                h("button", { type: "button", class: "btn btn--secondary btn--sm", disabled: busy, onClick: () => run(false) }, icon("eye", "icon--sm"), "Preview chunks"),
                h("button", { type: "button", class: "btn btn--secondary btn--sm", disabled: busy, onClick: () => run(true) }, icon("columns", "icon--sm"), "Compare all strategies"),
                h("label", { class: "check" }, h("input", { type: "checkbox", checked: semantic, onChange: (e) => { semantic = e.target.checked; } }), h("span", { text: "Semantic quality metrics (slower)" })),
                !isDefault(cfg) ? h("button", { type: "button", class: "link-btn", onClick: () => set({ ...CHUNKING_DEFAULT }), text: "Reset to default" }) : null),
            results);
    }
    draw();

    const el = h("details", { class: "adv" },
        h("summary", { class: "adv__head" }, icon("sliders", "icon--sm"), h("span", { class: "adv__title", text: "Advanced options · Chunking" }), summary),
        body);
    return { el, getConfig: () => ({ ...cfg }) };
}
