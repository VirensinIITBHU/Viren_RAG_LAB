/**
 * Evaluation lab: test sets, synthetic questions, batch runs with metrics,
 * per-question results with traces, and run-vs-run comparison.
 */
import { api } from "../api.js";
import { store } from "../store.js";
import { describePipeline, toPipeline } from "../config.js";
import { llmRequest } from "../llm-store.js";
import { h, icon, render } from "../ui/dom.js";
import { openDialog, confirmDialog, promptDialog } from "../ui/dialog.js";
import { toast } from "../ui/toast.js";
import { formatDuration, humanizeCollectionName } from "../ui/format.js";
import { formatCost, renderTrace } from "./trace.js";
import { currentModelLabel, openModelSettings } from "./llm-settings.js";

const root = document.getElementById("eval-view");

const METRICS = [
    { key: "hit", label: "Hit@k", hint: "A question's source chunk is in the top-k", pct: true },
    { key: "mrr", label: "MRR", hint: "Mean reciprocal rank of the source chunk", pct: false },
    { key: "doc_hit", label: "Doc hit@k", hint: "The expected document is in the top-k", pct: true },
    { key: "faithfulness", label: "Faithfulness", hint: "Claims supported by retrieved context (LLM judge)", pct: true },
    { key: "relevance", label: "Relevance", hint: "Answer addresses the question (LLM judge)", pct: true },
    { key: "correctness", label: "Correctness", hint: "Agrees with the expected answer (LLM judge)", pct: true },
    { key: "citation_validity", label: "Valid citations", hint: "Cited SOURCE numbers that exist", pct: true },
];

const ACTIVE = new Set(["queued", "running"]);

const ui = {
    collection: null,
    sets: null,
    setsError: null,
    setId: null,
    set: null,           // detail: {items, runs}
    tab: "questions",
    runId: null,
    results: null,
    compare: [],         // up to 2 run ids
    pollTimer: null,
    busy: false,
};

/* ------------------------------ Formatting ------------------------------ */

function fmtMetric(m, v) {
    if (v === null || v === undefined) return "—";
    return m.pct ? `${Math.round(v * 100)}%` : v.toFixed(2);
}

/** Per-question metrics use "rr"; run summaries call the mean "mrr". */
function itemMetric(metrics, m) {
    return metrics[m.key === "mrr" ? "rr" : m.key];
}

function statusBadge(run) {
    const cls = { done: "badge--ok", running: "badge--rag", queued: "badge--rag", failed: "badge--danger", cancelled: "", interrupted: "badge--warn" }[run.status] || "";
    return h("span", { class: `badge ${cls}`, text: run.status });
}

/* -------------------------------- Data --------------------------------- */

async function loadSets() {
    ui.sets = null;
    ui.setsError = null;
    draw();
    try {
        ui.sets = (await api.evalSets(ui.collection)).sets;
        if (!ui.sets.some((s) => s.id === ui.setId)) ui.setId = ui.sets[0]?.id ?? null;
        if (ui.setId) await loadSet(ui.setId);
    } catch (err) {
        ui.sets = [];
        ui.setsError = err.message;
    }
    draw();
}

async function loadSet(id, { keepRun = false } = {}) {
    ui.setId = id;
    try {
        ui.set = await api.evalSet(id);
        // Keep the sidebar counts in step with the set we just loaded.
        ui.sets = (ui.sets || []).map((x) => (x.id === id ? { ...x, items: ui.set.items.length, name: ui.set.name } : x));
    } catch (err) {
        toast.error("Couldn't load the test set", err.message);
        ui.set = null;
    }
    if (!keepRun) {
        ui.runId = ui.set?.runs?.[0]?.id ?? null;
        ui.results = null;
        ui.compare = [];
    }
    if (ui.runId) await loadResults(ui.runId);
    schedulePoll();
    draw();
}

async function loadResults(runId) {
    ui.runId = runId;
    try {
        ui.results = (await api.evalResults(runId)).results;
    } catch {
        ui.results = [];
    }
}

function schedulePoll() {
    clearTimeout(ui.pollTimer);
    const active = (ui.set?.runs || []).filter((r) => ACTIVE.has(r.status));
    if (!active.length || store.get().view !== "eval") return;
    ui.pollTimer = setTimeout(async () => {
        try {
            const updates = await Promise.all(active.map((r) => api.evalRun(r.id)));
            const byId = new Map(updates.map((u) => [u.id, u]));
            ui.set.runs = ui.set.runs.map((r) => byId.get(r.id) || r);
            if (ui.runId && byId.has(ui.runId)) await loadResults(ui.runId);
            const finished = updates.filter((u) => !ACTIVE.has(u.status));
            for (const u of finished) {
                if (u.status === "done") toast.success("Evaluation finished", u.name);
                else if (u.status === "failed") toast.error("Evaluation failed", u.error || u.name);
            }
        } catch {
            /* keep polling */
        }
        draw();
        schedulePoll();
    }, 2000);
}

/* ------------------------------ Actions -------------------------------- */

async function createSet() {
    const name = await promptDialog({ title: "New test set", label: "Name", placeholder: "e.g. Paper QA v1", confirmLabel: "Create" });
    if (!name) return;
    try {
        const s = await api.evalCreateSet(ui.collection, name);
        ui.setId = s.id;
        ui.tab = "questions";
        await loadSets();
    } catch (err) {
        toast.error("Couldn't create the test set", err.message);
    }
}

async function renameSet() {
    const name = await promptDialog({ title: "Rename test set", label: "Name", value: ui.set.name, confirmLabel: "Rename" });
    if (!name || name === ui.set.name) return;
    await api.evalUpdateSet(ui.set.id, { name });
    await loadSets();
}

async function deleteSet() {
    const ok = await confirmDialog({ title: `Delete “${ui.set.name}”?`, description: "Its questions, runs and results will be deleted.", confirmLabel: "Delete", danger: true });
    if (!ok) return;
    try {
        await api.evalDeleteSet(ui.set.id);
        ui.setId = null;
        ui.set = null;
        await loadSets();
    } catch (err) {
        toast.error("Couldn't delete", err.message);
    }
}

async function addQuestion() {
    const docs = store.get().stats?.document_list || [];
    const q = h("textarea", { class: "textarea", rows: 2, maxLength: 2000, id: "eq-q", required: true });
    const a = h("textarea", { class: "textarea", rows: 2, maxLength: 4000, id: "eq-a", placeholder: "Optional: enables the correctness score" });
    const d = h("select", { class: "input", id: "eq-d" }, h("option", { value: "" }, "— Any document —"), docs.map((x) => h("option", { value: x }, x)));
    const err = h("p", { class: "field__error", hidden: true });
    const result = await openDialog({
        title: "Add question",
        body: h("div", {},
            h("div", { class: "field" }, h("label", { class: "field__label", for: "eq-q", text: "Question" }), q),
            h("div", { class: "field" }, h("label", { class: "field__label", for: "eq-a", text: "Expected answer" }), a),
            h("div", { class: "field" }, h("label", { class: "field__label", for: "eq-d", text: "Expected source document" }), d, h("p", { class: "field__hint", text: "Optional: enables the document hit@k score" })),
            err
        ),
        onOpen: () => q.focus(),
        actions: ({ close, form }) => {
            form.addEventListener("submit", (e) => {
                e.preventDefault();
                if (!q.value.trim()) {
                    err.textContent = "Write a question.";
                    err.hidden = false;
                    return;
                }
                close("add");
            });
            return [h("button", { type: "button", class: "btn btn--ghost", text: "Cancel", onClick: () => close() }), h("button", { type: "submit", class: "btn btn--primary", text: "Add" })];
        },
    });
    if (result !== "add") return;
    try {
        await api.evalAddItems(ui.set.id, [{ question: q.value.trim(), expected_answer: a.value.trim() || null, expected_doc: d.value || null }]);
        await loadSet(ui.set.id, { keepRun: true });
    } catch (e) {
        toast.error("Couldn't add the question", e.message);
    }
}

async function generateQuestions(n) {
    ui.busy = true;
    draw();
    try {
        const r = await api.evalGenerate(ui.set.id, n, llmRequest());
        toast.success(`${r.items.length} questions written`, r.cost != null ? `Estimated cost ${formatCost(r.cost)}` : currentModelLabel());
        if (r.errors?.length) toast.warning("Some questions failed", r.errors[0]);
        await loadSet(ui.set.id, { keepRun: true });
    } catch (err) {
        toast.error("Couldn't generate questions", err.message);
    } finally {
        ui.busy = false;
        draw();
    }
}

/** Minimal CSV parser (quoted fields, commas, newlines). */
function parseCSV(text) {
    const rows = [];
    let row = [], field = "", quoted = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
            else if (c === '"') quoted = false;
            else field += c;
        } else if (c === '"') quoted = true;
        else if (c === ",") { row.push(field); field = ""; }
        else if (c === "\n" || c === "\r") {
            if (c === "\r" && text[i + 1] === "\n") i++;
            row.push(field); rows.push(row); row = []; field = "";
        } else field += c;
    }
    if (field || row.length) { row.push(field); rows.push(row); }
    return rows.filter((r) => r.some((x) => x.trim()));
}

async function importFile(file) {
    try {
        const text = await file.text();
        let items;
        if (/\.json$/i.test(file.name)) {
            const data = JSON.parse(text);
            items = (Array.isArray(data) ? data : data.items || []).map((x) => ({ question: x.question, expected_answer: x.expected_answer || x.answer || null, expected_doc: x.expected_doc || null }));
        } else {
            const [head, ...rows] = parseCSV(text);
            const idx = (name) => head.findIndex((x) => x.trim().toLowerCase() === name);
            const qi = idx("question");
            if (qi < 0) throw new Error("The CSV needs a 'question' column.");
            const ai = idx("expected_answer") >= 0 ? idx("expected_answer") : idx("answer");
            const di = idx("expected_doc");
            items = rows.map((r) => ({ question: r[qi], expected_answer: ai >= 0 ? r[ai] || null : null, expected_doc: di >= 0 ? r[di] || null : null }));
        }
        items = items.filter((x) => x.question && String(x.question).trim()).slice(0, 500);
        if (!items.length) throw new Error("No questions found in the file.");
        await api.evalAddItems(ui.set.id, items, "import");
        toast.success(`Imported ${items.length} questions`);
        await loadSet(ui.set.id, { keepRun: true });
    } catch (err) {
        toast.error("Import failed", err.message);
    }
}

async function startRun(useJudge) {
    ui.busy = true;
    draw();
    try {
        const retrieval = store.get().retrieval;
        const run = await api.evalStartRun({
            set_id: ui.set.id,
            llm: llmRequest(),
            pipeline: toPipeline(retrieval),
            use_judge: useJudge,
        });
        ui.tab = "runs";
        await loadSet(ui.set.id);
        ui.runId = run.id;
        await loadResults(run.id);
        schedulePoll();
    } catch (err) {
        toast.error("Couldn't start the run", err.message);
    } finally {
        ui.busy = false;
        draw();
    }
}

async function openResult(row) {
    const traceBox = h("div");
    const showTrace = async () => {
        render(traceBox, h("p", { class: "muted", text: "Loading trace…" }));
        try {
            const trace = await api.evalResultTrace(row.id);
            render(traceBox, renderTrace(trace, { clientMs: row.latency_ms, filename: `eval-result-${row.id}.json` }));
        } catch (err) {
            render(traceBox, h("p", { class: "field__error", text: err.message }));
        }
    };
    const m = row.metrics || {};
    await openDialog({
        title: row.question,
        wide: true,
        body: h("div", { class: "eval-result" },
            row.error ? h("div", { class: "callout callout--danger" }, icon("alert"), h("span", { text: row.error })) : null,
            h("div", { class: "metric-chips" }, METRICS.filter((x) => itemMetric(m, x) != null).map((x) =>
                h("span", { class: "chip", title: x.hint }, `${x.label} ${fmtMetric(x, itemMetric(m, x))}`))),
            h("h4", { class: "eval-result__h", text: "Answer" }),
            h("p", { class: "eval-result__answer", text: row.answer || "—" }),
            row.expected_answer ? [h("h4", { class: "eval-result__h", text: "Expected answer" }), h("p", { class: "eval-result__answer muted", text: row.expected_answer })] : null,
            row.judge?.reason ? [h("h4", { class: "eval-result__h", text: "Judge" }), h("p", { class: "muted", text: row.judge.reason })] : null,
            h("details", { class: "prompt-view", onToggle: (e) => e.target.open && !traceBox.childNodes.length && showTrace() },
                h("summary", { text: "Pipeline trace for this question" }), traceBox)
        ),
        actions: ({ close }) => [h("button", { type: "button", class: "btn btn--primary", text: "Close", onClick: () => close() })],
    });
}

async function openCompare() {
    const [a, b] = ui.compare;
    let data;
    try {
        data = await api.evalCompare(a, b);
    } catch (err) {
        toast.error("Couldn't compare", err.message);
        return;
    }
    const sa = data.a.summary || {}, sb = data.b.summary || {};
    const delta = (m, va, vb) => {
        if (va == null || vb == null) return h("td", { class: "muted", text: "—" });
        const d = vb - va;
        const better = Math.abs(d) < 1e-9 ? "" : d > 0 ? "delta--up" : "delta--down";
        return h("td", { class: `mono ${better}`, text: `${d > 0 ? "+" : ""}${m.pct ? `${Math.round(d * 100)} pts` : d.toFixed(2)}` });
    };
    const rows = [
        ...METRICS.map((m) => h("tr", {}, h("td", { title: m.hint, text: m.label }), h("td", { class: "mono", text: fmtMetric(m, sa[m.key]) }), h("td", { class: "mono", text: fmtMetric(m, sb[m.key]) }), delta(m, sa[m.key], sb[m.key]))),
        h("tr", {}, h("td", { text: "Latency p50" }), h("td", { class: "mono", text: formatDuration(sa.latency_p50_ms) }), h("td", { class: "mono", text: formatDuration(sb.latency_p50_ms) }), h("td", { class: "muted", text: "" })),
        h("tr", {}, h("td", { text: "Latency p95" }), h("td", { class: "mono", text: formatDuration(sa.latency_p95_ms) }), h("td", { class: "mono", text: formatDuration(sb.latency_p95_ms) }), h("td", { class: "muted", text: "" })),
        h("tr", {}, h("td", { text: "Est. cost" }), h("td", { class: "mono", text: formatCost(sa.cost) }), h("td", { class: "mono", text: formatCost(sb.cost) }), h("td", { class: "muted", text: "" })),
    ];
    const changed = data.items.filter((it) => (it.a?.metrics?.hit ?? null) !== (it.b?.metrics?.hit ?? null));
    await openDialog({
        title: "Compare runs",
        wide: true,
        body: h("div", {},
            h("div", { class: "table-wrap" }, h("table", { class: "table" },
                h("thead", {}, h("tr", {}, h("th", { text: "Metric" }), h("th", { text: `A · ${data.a.name}` }), h("th", { text: `B · ${data.b.name}` }), h("th", { text: "B − A" }))),
                h("tbody", {}, rows)
            )),
            h("section", { class: "panel-section" },
                h("h3", { class: "panel-section__title", text: `Questions where Hit@k changed (${changed.length})` }),
                changed.length
                    ? h("ul", { class: "compare-list" }, changed.map((it) => h("li", {},
                        h("span", { class: it.b?.metrics?.hit ? "delta--up" : "delta--down", text: it.b?.metrics?.hit ? "▲ found in B" : "▼ lost in B" }),
                        h("span", { text: it.question }))))
                    : h("p", { class: "muted", text: "Same retrieval outcome for every question." })
            )
        ),
        actions: ({ close }) => [h("button", { type: "button", class: "btn btn--primary", text: "Close", onClick: () => close() })],
    });
}

/* ------------------------------- Views --------------------------------- */

function setsColumn() {
    return h("aside", { class: "eval__sets", "aria-label": "Test sets" },
        h("div", { class: "eval__sets-head" },
            h("span", { class: "eyebrow", text: "Test sets" }),
            h("button", { type: "button", class: "icon-btn icon-btn--sm", "aria-label": "New test set", "data-tooltip": "New test set", onClick: createSet }, icon("plus"))
        ),
        ui.sets === null
            ? h("p", { class: "muted", text: "Loading…" })
            : ui.sets.length
                ? h("ul", { class: "nav-list", role: "list" }, ui.sets.map((s) =>
                    h("li", { class: "nav-item", "aria-current": String(s.id === ui.setId) },
                        h("button", { type: "button", class: "nav-item__link", onClick: () => { ui.tab = "questions"; loadSet(s.id); } },
                            icon("flask"), h("span", { class: "nav-item__label", text: s.name }), h("span", { class: "nav-item__count", text: String(s.items) })))))
                : h("p", { class: "muted", text: ui.setsError || "No test sets yet." })
    );
}

function questionsTab() {
    const items = ui.set.items;
    const fileInput = h("input", { type: "file", accept: ".csv,.json,text/csv,application/json", hidden: true, onChange: (e) => e.target.files[0] && importFile(e.target.files[0]) });
    const n = h("input", { class: "input input--sm", type: "number", min: 1, max: 20, value: "5", "aria-label": "Number of questions to generate" });
    return h("div", {},
        h("div", { class: "eval__toolbar" },
            h("button", { type: "button", class: "btn btn--secondary btn--sm", onClick: addQuestion }, icon("plus", "icon--sm"), "Add question"),
            h("span", { class: "eval__gen" },
                n,
                h("button", { type: "button", class: "btn btn--secondary btn--sm", disabled: ui.busy, "aria-busy": ui.busy ? "true" : undefined, onClick: () => generateQuestions(Math.max(1, Math.min(20, Number(n.value) || 5))) }, icon("sparkles", "icon--sm"), "Generate from documents")
            ),
            h("button", { type: "button", class: "btn btn--ghost btn--sm", onClick: () => fileInput.click(), title: "CSV with columns question, expected_answer, expected_doc — or a JSON array" }, icon("upload", "icon--sm"), "Import CSV/JSON"),
            fileInput
        ),
        items.length
            ? h("div", { class: "table-wrap" }, h("table", { class: "table table--hover" },
                h("thead", {}, h("tr", {}, h("th", { text: "#" }), h("th", { text: "Question" }), h("th", { text: "Ground truth" }), h("th", { text: "" }))),
                h("tbody", {}, items.map((it, i) => h("tr", {},
                    h("td", { class: "mono muted", text: String(i + 1) }),
                    h("td", { text: it.question, title: it.expected_answer || "" }),
                    h("td", {},
                        it.expected_chunk_ids ? h("span", { class: "badge badge--ok", title: "Knows its source chunk", text: "chunk" }) : null,
                        it.expected_doc ? h("span", { class: "badge", title: it.expected_doc, text: "doc" }) : null,
                        it.expected_answer ? h("span", { class: "badge", text: "answer" }) : null,
                        h("span", { class: "badge badge--quiet", text: it.source })),
                    h("td", {}, h("button", {
                        type: "button", class: "icon-btn icon-btn--sm", "aria-label": "Delete question",
                        onClick: async () => { await api.evalDeleteItem(it.id); loadSet(ui.set.id, { keepRun: true }); },
                    }, icon("trash")))
                )))
            ))
            : h("div", { class: "panel-empty" }, icon("flask"), h("strong", { text: "No questions yet" }),
                h("span", { text: "Generate questions from your documents (each one remembers its source chunk, so retrieval can be scored), add your own, or import a CSV." }))
    );
}

function newRunCard() {
    const retrieval = store.get().retrieval;
    const judge = h("input", { type: "checkbox", checked: true, id: "eval-judge" });
    return h("div", { class: "run-card" },
        h("div", { class: "run-card__cfg" },
            h("div", {}, h("span", { class: "eyebrow", text: "Pipeline" }), h("div", { class: "run-card__val", text: describePipeline(retrieval) }), h("div", { class: "muted", text: `top-k ${retrieval.final_k} · from the Tuning tab` })),
            h("div", {}, h("span", { class: "eyebrow", text: "Model" }), h("div", { class: "run-card__val", text: currentModelLabel() }),
                h("button", { type: "button", class: "link-btn", onClick: openModelSettings, text: "Change" }))
        ),
        h("div", { class: "run-card__actions" },
            h("label", { class: "check", title: "Scores faithfulness, relevance and correctness with an extra model call per question" }, judge, h("span", { text: "LLM judge" })),
            h("button", {
                type: "button", class: "btn btn--primary", disabled: ui.busy || !ui.set.items.length, "aria-busy": ui.busy ? "true" : undefined,
                onClick: () => startRun(judge.checked),
            }, icon("play", "icon--sm"), `Run ${ui.set.items.length} questions`)
        )
    );
}

function runsTab() {
    const runs = ui.set.runs;
    const toggleCompare = (id, on) => {
        ui.compare = on ? [...ui.compare.filter((x) => x !== id), id].slice(-2) : ui.compare.filter((x) => x !== id);
        draw();
    };
    return h("div", {},
        newRunCard(),
        runs.length ? h("div", { class: "eval__toolbar" },
            h("span", { class: "muted", text: "Tick two runs to compare them." }),
            h("button", { type: "button", class: "btn btn--secondary btn--sm", disabled: ui.compare.length !== 2, onClick: openCompare }, icon("columns", "icon--sm"), "Compare")
        ) : null,
        runs.length
            ? h("div", { class: "table-wrap" }, h("table", { class: "table table--hover" },
                h("thead", {}, h("tr", {}, h("th", { text: "" }), h("th", { text: "Run" }), h("th", { text: "Status" }),
                    ["hit", "mrr", "faithfulness"].map((k) => h("th", { title: METRICS.find((m) => m.key === k).hint, text: METRICS.find((m) => m.key === k).label })),
                    h("th", { text: "p50" }), h("th", { text: "Cost" }))),
                h("tbody", {}, runs.map((r) => {
                    const s = r.summary || {};
                    return h("tr", { class: r.id === ui.runId ? "is-selected" : "", onClick: async (e) => {
                        if (e.target.closest("input")) return;
                        await loadResults(r.id);
                        draw();
                    } },
                        h("td", {}, h("input", { type: "checkbox", "aria-label": `Compare ${r.name}`, checked: ui.compare.includes(r.id), onChange: (e) => toggleCompare(r.id, e.target.checked) })),
                        h("td", { title: r.name }, h("div", { class: "run-name", text: r.name }), h("div", { class: "muted run-sub", text: new Date(r.created_at + (String(r.created_at).endsWith("Z") ? "" : "Z")).toLocaleString() })),
                        h("td", {}, statusBadge(r), ACTIVE.has(r.status) ? h("div", { class: "mini-progress" }, h("span", { style: { width: `${r.total ? (r.progress / r.total) * 100 : 0}%` } })) : null),
                        ["hit", "mrr", "faithfulness"].map((k) => h("td", { class: "mono", text: fmtMetric(METRICS.find((m) => m.key === k), s[k]) })),
                        h("td", { class: "mono", text: s.latency_p50_ms ? formatDuration(s.latency_p50_ms) : "—" }),
                        h("td", { class: "mono", text: formatCost(s.cost != null || s.judge_cost != null ? (s.cost || 0) + (s.judge_cost || 0) : null) })
                    );
                }))
            ))
            : null,
        ui.runId ? runDetail() : null
    );
}

function runDetail() {
    const run = ui.set.runs.find((r) => r.id === ui.runId);
    if (!run) return null;
    const s = run.summary || {};
    const active = ACTIVE.has(run.status);
    return h("section", { class: "run-detail" },
        h("div", { class: "run-detail__head" },
            h("h3", { class: "panel-section__title", text: run.name }),
            h("span", { class: "run-detail__actions" },
                active ? h("button", { type: "button", class: "btn btn--ghost btn--sm", onClick: async () => { await api.evalCancelRun(run.id); toast.info("Cancelling…"); } }, icon("stop", "icon--sm"), "Cancel") : null,
                !active ? h("button", { type: "button", class: "btn btn--ghost btn--sm", onClick: async () => {
                    const ok = await confirmDialog({ title: "Delete this run?", confirmLabel: "Delete", danger: true });
                    if (ok) { await api.evalDeleteRun(run.id); await loadSet(ui.set.id); }
                } }, icon("trash", "icon--sm"), "Delete") : null)
        ),
        active ? h("div", { class: "progress" },
            h("div", { class: "progress__head" }, h("span", { text: `Running… ${run.progress}/${run.total}` }), h("span", { class: "mono", text: `${run.total ? Math.round((run.progress / run.total) * 100) : 0}%` })),
            h("div", { class: "progress__track" }, h("span", { class: "progress__bar", style: { width: `${run.total ? (run.progress / run.total) * 100 : 0}%` } }))) : null,
        run.error ? h("div", { class: "callout callout--danger" }, icon("alert"), h("span", { text: run.error })) : null,
        h("div", { class: "metric-grid" }, METRICS.map((m) =>
            h("div", { class: ["kpi", s[m.key] == null ? "kpi--na" : ""], title: m.hint },
                h("div", { class: "kpi__label", text: m.label }),
                h("div", { class: "kpi__value", text: fmtMetric(m, s[m.key]) }),
                h("div", { class: "kpi__sub", text: s[`${m.key}_n`] != null ? `n = ${s[`${m.key}_n`]}` : "" })))),
        h("div", { class: "muted run-sub", text: `${run.config.pipeline_label} · ${run.config.llm?.model}${run.config.judge ? ` · judge ${run.config.judge.model}` : ""} · p50 ${formatDuration(s.latency_p50_ms)} · p95 ${formatDuration(s.latency_p95_ms)} · ${s.completed ?? 0}/${s.items ?? run.total} answered${s.errors ? `, ${s.errors} errors` : ""}` }),
        ui.results?.length ? h("div", { class: "table-wrap" }, h("table", { class: "table table--hover" },
            h("thead", {}, h("tr", {}, ["Question", "Hit", "RR", "Faith.", "Rel.", "Time", "Cost"].map((t) => h("th", { text: t })))),
            h("tbody", {}, ui.results.map((r) => {
                const m = r.metrics || {};
                const pct = (v) => (v == null ? "—" : `${Math.round(v * 100)}%`);
                return h("tr", { onClick: () => openResult(r), tabIndex: 0, onKeydown: (e) => e.key === "Enter" && openResult(r) },
                    h("td", { class: "q-cell", title: r.question }, r.error ? icon("alert", "icon--sm icon--danger") : null, r.question),
                    h("td", { class: m.hit === 1 ? "ok-cell" : m.hit === 0 ? "bad-cell" : "", text: m.hit == null ? "—" : m.hit ? "✓" : "✗" }),
                    h("td", { class: "mono", text: m.rr == null ? "—" : m.rr.toFixed(2) }),
                    h("td", { class: "mono", text: pct(m.faithfulness) }),
                    h("td", { class: "mono", text: pct(m.relevance) }),
                    h("td", { class: "mono", text: formatDuration(r.latency_ms) }),
                    h("td", { class: "mono", text: formatCost(r.cost) })
                );
            }))
        )) : null
    );
}

function detailColumn() {
    if (!ui.set) {
        return h("div", { class: "eval__detail" },
            h("div", { class: "empty" },
                h("div", { class: "empty__icon" }, icon("flask")),
                h("h2", { class: "empty__title", text: "Measure your RAG pipeline" }),
                h("p", { class: "empty__text", text: "Build a test set of questions, then run it against any pipeline and model. Compare retrieval hit rate, MRR, faithfulness, latency and cost across runs." }),
                h("div", { class: "empty__actions" }, h("button", { type: "button", class: "btn btn--primary", onClick: createSet }, icon("plus"), "Create a test set"))
            ));
    }
    const tabBtn = (id, label, count) => h("button", { type: "button", role: "tab", class: "tab", "aria-selected": String(ui.tab === id), onClick: () => { ui.tab = id; draw(); } },
        h("span", { text: label }), count != null ? h("span", { class: "tab__count", text: String(count) }) : null);
    return h("div", { class: "eval__detail" },
        h("div", { class: "eval__set-head" },
            h("div", {}, h("h2", { class: "eval__title", text: ui.set.name }), h("p", { class: "muted", text: `On “${humanizeCollectionName(ui.set.collection_name)}”` })),
            h("span", {},
                h("button", { type: "button", class: "icon-btn", "aria-label": "Rename test set", "data-tooltip": "Rename", onClick: renameSet }, icon("pencil")),
                h("button", { type: "button", class: "icon-btn", "aria-label": "Delete test set", "data-tooltip": "Delete", onClick: deleteSet }, icon("trash")))
        ),
        h("div", { class: "tabs eval__tabs", role: "tablist" }, tabBtn("questions", "Questions", ui.set.items.length), tabBtn("runs", "Runs", ui.set.runs.length)),
        ui.tab === "questions" ? questionsTab() : runsTab()
    );
}

function draw() {
    if (store.get().view !== "eval") return;
    if (!ui.collection) {
        render(root, h("div", { class: "empty" }, h("h2", { class: "empty__title", text: "Pick a collection" }), h("p", { class: "empty__text", text: "Evaluations run against a collection's documents." })));
        return;
    }
    render(root, h("div", { class: "eval" }, setsColumn(), detailColumn()));
}

/* -------------------------------- Init --------------------------------- */

export function initEval() {
    const conversation = document.getElementById("conversation");
    const composer = document.getElementById("composer");

    store.watch([(s) => s.view, (s) => s.currentCollection], (s) => {
        const isEval = s.view === "eval";
        root.hidden = !isEval;
        conversation.hidden = isEval;
        composer.hidden = isEval;
        document.querySelectorAll("[data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === s.view)));
        if (!isEval) {
            clearTimeout(ui.pollTimer);
            return;
        }
        if (ui.collection !== s.currentCollection) {
            ui.collection = s.currentCollection;
            ui.setId = null;
            ui.set = null;
            if (ui.collection) loadSets();
        }
        draw();
        schedulePoll();
    });
    store.watch([(s) => s.retrieval, (s) => s.llmVersion], () => draw());

    document.addEventListener("click", (e) => {
        const b = e.target.closest("[data-view]");
        if (b) store.set({ view: b.dataset.view });
    });
}
