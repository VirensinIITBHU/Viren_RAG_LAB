/**
 * Conversation view: messages, empty / loading / error states, the
 * "thinking" indicator and citation previews.
 *
 * Messages are rendered with keyed reconciliation so existing nodes are never
 * re-created (keeps scroll position, selection and focus stable).
 */
import { store } from "../store.js";
import { h, icon, render } from "../ui/dom.js";
import { renderMarkdown, toPlainText } from "../ui/markdown.js";
import { copyToClipboard, formatDuration, humanizeCollectionName, normalizeSource, pluralize } from "../ui/format.js";
import { toast } from "../ui/toast.js";
import * as actions from "../actions.js";
import { shell } from "./shell.js";
import { openUploadDialog } from "./upload.js";
import { openCreateCollectionDialog } from "./collections.js";
import { formatCost, formatTokens } from "./trace.js";
import { llmLabel } from "../llm-store.js";
import { openDialog } from "../ui/dialog.js";

const scroller = document.getElementById("conversation");
const log = document.getElementById("messages");
const popover = document.getElementById("cite-popover");
const titleEl = document.getElementById("collection-title");
const subtitleEl = document.getElementById("collection-subtitle");

/** @type {Map<string, HTMLElement>} */
const nodes = new Map();
/** Message object each node was rendered from (to spot updates while streaming). */
const rendered = new Map();
let mode = null; // 'messages' | 'empty-*'
let thinkingEl = null;
let thinkingTimer = null;

const SUGGESTIONS = [
    { title: "Summarize the key ideas", text: "Give me a concise overview of the main contributions across these documents." },
    { title: "Compare approaches", text: "Compare the methods proposed in these documents. What are their trade-offs?" },
    { title: "Find the limitations", text: "What limitations or open problems do the authors discuss?" },
    { title: "Explain a concept", text: "Explain the core technique in simple terms, with an example." },
];

/* ------------------------------------------------------------------ */
/* Header                                                              */
/* ------------------------------------------------------------------ */

function renderHeader() {
    const { currentCollection, stats, collections, collectionsError, sessions, currentSessionId } = store.get();
    if (collections === null && collectionsError) {
        titleEl.textContent = "VirenRAGLab";
        subtitleEl.textContent = "Backend unavailable";
        return;
    }
    if (collections === null) {
        titleEl.textContent = "Loading…";
        subtitleEl.textContent = "";
        return;
    }
    if (!currentCollection) {
        titleEl.textContent = "VirenRAGLab";
        subtitleEl.textContent = "No collection selected";
        document.title = "VirenRAGLab — Observable Hybrid RAG";
        return;
    }
    const session = sessions?.find((s) => s.id === currentSessionId);
    titleEl.textContent = humanizeCollectionName(currentCollection);
    const parts = [];
    if (stats) parts.push(pluralize(stats.documents ?? 0, "document"));
    if (session?.title) parts.push(session.title);
    subtitleEl.textContent = parts.join(" · ") || "Loading…";
    document.title = `${session?.title ? `${session.title} — ` : ""}${humanizeCollectionName(currentCollection)} · VirenRAGLab`;

    document.getElementById("upload-btn").disabled = !currentCollection;
}

/* ------------------------------------------------------------------ */
/* Empty / status states                                               */
/* ------------------------------------------------------------------ */

function emptyState({ iconName, logo, title, text, actions: btns = [], extra }) {
    return h(
        "div",
        { class: "empty" },
        logo
            ? h("img", { class: "empty__logo", src: "assets/logo-192.png", width: 64, height: 64, alt: "" })
            : h("div", { class: ["empty__icon", iconName === "alert" || iconName === "cloud-off" ? "empty__icon--danger" : ""] }, icon(iconName)),
        h("h2", { class: "empty__title", text: title }),
        text ? h("p", { class: "empty__text", text }) : null,
        btns.length ? h("div", { class: "empty__actions" }, btns) : null,
        extra || null
    );
}

function btn(label, iconName, onClick, variant = "primary") {
    return h("button", { type: "button", class: `btn btn--${variant}`, onClick }, iconName ? icon(iconName) : null, label);
}

function suggestionGrid() {
    return h(
        "div",
        { class: "suggestions" },
        SUGGESTIONS.map((s) =>
            h(
                "button",
                { type: "button", class: "suggestion", onClick: () => actions.sendMessage(s.text) },
                h("span", { class: "suggestion__title", text: s.title }),
                h("span", { class: "suggestion__text", text: s.text })
            )
        )
    );
}

function messageSkeleton() {
    return h(
        "div",
        { class: "empty", "aria-busy": "true", "aria-label": "Loading conversation", style: { alignItems: "stretch", justifyContent: "flex-start" } },
        [70, 92, 84, 60].map((w, i) =>
            h("span", {
                class: "skeleton skeleton--line",
                style: {
                    width: i === 0 ? "45%" : `${w}%`,
                    height: i === 0 ? "38px" : "12px",
                    marginTop: i ? "14px" : "0",
                    marginLeft: i === 0 ? "auto" : "0",
                },
            })
        )
    );
}

function computeEmpty(state) {
    const { collections, collectionsError, currentCollection, stats, historyLoading, historyError, messages, pending, backend } = state;

    if (collections === null && collectionsError) {
        return emptyState({
            iconName: "cloud-off",
            title: "Can't reach the backend",
            text:
                backend === "waking"
                    ? "The server is waking up from sleep. This can take up to a minute on free hosting."
                    : collectionsError.message,
            actions: [btn("Try again", "refresh", () => actions.loadCollections().catch(() => {}))],
        });
    }
    if (collections === null) return messageSkeleton();

    if (!collections.length) {
        return emptyState({
            logo: true,
            title: "Welcome to VirenRAGLab",
            text: "Create a collection, upload your PDFs, and get grounded answers with citations — while observing every stage of the hybrid retrieval pipeline.",
            actions: [btn("Create your first collection", "plus", openCreateCollectionDialog)],
        });
    }
    if (historyLoading) return messageSkeleton();
    if (historyError && !messages.length) {
        return emptyState({
            iconName: "alert",
            title: "Couldn't load this chat",
            text: historyError.message,
            actions: [btn("Retry", "refresh", () => actions.selectSession(state.currentSessionId))],
        });
    }
    if (messages.length || pending) return null;

    if (stats && (stats.documents ?? 0) === 0) {
        return emptyState({
            iconName: "upload",
            title: "Add documents to get started",
            text: `“${humanizeCollectionName(currentCollection)}” is empty. Upload PDFs and they'll be chunked, embedded and indexed for hybrid search.`,
            actions: [btn("Upload PDFs", "upload", openUploadDialog)],
        });
    }
    return emptyState({
        logo: true,
        title: "What would you like to know?",
        text: stats
            ? `Ask anything about the ${pluralize(stats.documents, "document")} in “${humanizeCollectionName(currentCollection)}”. Every answer cites its sources.`
            : "Ask anything about your documents. Every answer cites its sources.",
        extra: suggestionGrid(),
    });
}

/* ------------------------------------------------------------------ */
/* Messages                                                            */
/* ------------------------------------------------------------------ */

function iconButton(label, iconName, onClick) {
    return h("button", { type: "button", class: "icon-btn icon-btn--sm", "aria-label": label, "data-tooltip": label, onClick }, icon(iconName));
}

function copyButton(getText) {
    const b = iconButton("Copy", "copy", async () => {
        const ok = await copyToClipboard(getText());
        if (!ok) {
            toast.error("Couldn't copy to clipboard");
            return;
        }
        b.replaceChildren(icon("check"));
        b.setAttribute("aria-label", "Copied");
        setTimeout(() => {
            b.replaceChildren(icon("copy"));
            b.setAttribute("aria-label", "Copy");
        }, 1500);
    });
    return b;
}

function userMessage(msg) {
    return h(
        "article",
        { class: "msg msg--user", "aria-label": "You" },
        h("div", { class: "msg__body" }, h("div", { class: "msg__bubble", text: msg.content }))
    );
}

function assistantMessage(msg) {
    const avatar = h("img", { class: "msg__avatar", src: "assets/logo-96.png", width: 28, height: 28, alt: "" });

    if (msg.status === "error") {
        return h(
            "article",
            { class: "msg msg--assistant", "aria-label": "Assistant error" },
            avatar,
            h(
                "div",
                { class: "msg__body" },
                h(
                    "div",
                    { class: "msg__error", role: "alert" },
                    icon(msg.aborted ? "stop" : "alert"),
                    h(
                        "div",
                        { class: "msg__error-body" },
                        h("div", { class: "msg__error-title", text: msg.aborted ? "Stopped" : "Something went wrong" }),
                        h("div", { class: "msg__error-detail", text: msg.error })
                    ),
                    msg.query ? btn("Retry", "refresh", () => actions.retryMessage(msg.id), "secondary") : null
                )
            )
        );
    }

    const sources = msg.sources || [];
    const streaming = msg.status === "streaming";
    const prose = h("div", { class: ["prose", streaming ? "prose--streaming" : ""] });
    // Safe: renderMarkdown escapes all input and emits a fixed tag whitelist.
    prose.innerHTML = renderMarkdown(msg.content, { sourceCount: sources.length });

    if (streaming) {
        return h(
            "article",
            { class: "msg msg--assistant msg--streaming", "aria-label": "Assistant is writing", "aria-busy": "true", dataset: { id: msg.id } },
            avatar,
            h("div", { class: "msg__body" }, prose)
        );
    }

    const note = msg.interrupted
        ? h("div", { class: "msg__note", role: "status" }, icon(msg.interrupted === "Stopped" ? "stop" : "alert"), msg.interrupted === "Stopped" ? "Stopped before the answer was finished." : `Answer interrupted: ${msg.interrupted}`)
        : null;

    const meta = h("div", { class: "msg__meta" });
    if (msg.route) {
        const isRag = String(msg.route).toUpperCase() !== "CHAT";
        meta.append(h("span", { class: `badge ${isRag ? "badge--rag" : "badge--chat"}`, title: "Router decision" }, isRag ? "RAG" : "CHAT"));
    }
    if (sources.length) {
        meta.append(
            h(
                "button",
                { type: "button", class: "chip chip--accent", onClick: () => openInspectorFor(msg.id, "sources") },
                icon("quote"),
                pluralize(sources.length, "source")
            )
        );
    }
    if (Number.isFinite(msg.clientMs)) {
        meta.append(
            h(
                "button",
                { type: "button", class: "chip", title: "View the pipeline trace", onClick: () => openInspectorFor(msg.id, "pipeline") },
                icon("activity"),
                formatDuration(msg.clientMs)
            )
        );
    }
    if (msg.usage?.total_tokens) {
        const cost = msg.cost ?? null;
        meta.append(
            h(
                "button",
                {
                    type: "button",
                    class: "chip",
                    title: `${msg.usage.prompt_tokens} input + ${msg.usage.completion_tokens} output tokens${msg.usage.estimated ? " (estimated)" : ""}. Cost is an estimate.`,
                    onClick: () => openInspectorFor(msg.id, "pipeline"),
                },
                icon("coins"),
                `${formatTokens(msg.usage.total_tokens)} tok · ${formatCost(cost, { partial: msg.usage.cost_partial })}`
            )
        );
    }
    if (msg.llm?.model) {
        meta.append(h("span", { class: "chip chip--quiet", title: `${msg.llm.provider_label || msg.llm.provider}: ${msg.llm.model}` }, icon("cpu"), llmLabel(msg.llm)));
    }
    const actionsEl = h("div", { class: "msg__actions" }, copyButton(() => toPlainText(msg.content)));
    if (msg.serverId) actionsEl.append(...feedbackButtons(msg));
    meta.append(actionsEl);

    return h(
        "article",
        { class: "msg msg--assistant", "aria-label": "Assistant", dataset: { id: msg.id } },
        avatar,
        h("div", { class: "msg__body" }, prose, note, meta)
    );
}

function feedbackButtons(msg) {
    const up = msg.feedback === 1;
    const down = msg.feedback === -1;
    return [
        h("button", {
            type: "button",
            class: ["icon-btn icon-btn--sm feedback-btn", up ? "is-on" : ""],
            "aria-pressed": String(up),
            "aria-label": up ? "Marked helpful (click to clear)" : "Helpful",
            "data-tooltip": "Helpful",
            onClick: () => actions.setFeedback(msg.id, up ? 0 : 1),
        }, icon("thumbs-up")),
        h("button", {
            type: "button",
            class: ["icon-btn icon-btn--sm feedback-btn", down ? "is-on" : ""],
            "aria-pressed": String(down),
            "aria-label": down ? "Marked not helpful (click to clear)" : "Not helpful",
            "data-tooltip": "Not helpful",
            onClick: () => (down ? actions.setFeedback(msg.id, 0) : askWhyNotHelpful(msg)),
        }, icon("thumbs-down")),
    ];
}

async function askWhyNotHelpful(msg) {
    const note = h("textarea", { class: "textarea", rows: 3, maxLength: 2000, placeholder: "Optional: what was wrong? (wrong source, missed detail, hallucination…)", "aria-label": "What was wrong" });
    const result = await openDialog({
        title: "What went wrong?",
        description: "Your note is saved with this answer and its trace.",
        body: note,
        onOpen: () => note.focus(),
        actions: ({ close, form }) => {
            form.addEventListener("submit", (e) => {
                e.preventDefault();
                close("save");
            });
            return [
                h("button", { type: "button", class: "btn btn--ghost", text: "Skip", onClick: () => close("skip") }),
                h("button", { type: "submit", class: "btn btn--primary", text: "Save feedback" }),
            ];
        },
    });
    if (result === "save" || result === "skip") {
        actions.setFeedback(msg.id, -1, result === "save" ? note.value.trim() || null : null);
    }
}

function openInspectorFor(messageId, tab) {
    actions.selectMessage(messageId, tab);
    shell.openInspector();
}

function renderThinking(pending) {
    if (!pending) {
        thinkingEl?.remove();
        thinkingEl = null;
        clearInterval(thinkingTimer);
        return;
    }
    if (thinkingEl) return;

    const stage = h("span", { class: "thinking__stage", text: "Retrieving and generating…" });
    const elapsed = h("span", { class: "thinking__elapsed" });
    thinkingEl = h(
        "article",
        { class: "msg msg--assistant", "aria-label": "Assistant is thinking", "aria-busy": "true" },
        h("img", { class: "msg__avatar", src: "assets/logo-96.png", width: 28, height: 28, alt: "" }),
        h("div", { class: "msg__body" }, h("div", { class: "thinking" }, h("span", { class: "thinking__dots" }, h("span"), h("span"), h("span")), stage, elapsed))
    );
    log.append(thinkingEl);

    const tick = () => {
        const p = store.get().pending;
        const secs = (performance.now() - pending.startedAt) / 1000;
        elapsed.textContent = `${secs.toFixed(0)}s`;
        if (p?.stage === "routing") stage.textContent = "Understanding your question…";
        else if (p?.stage === "retrieving") stage.textContent = secs > 25 ? "Searching your documents (still working)…" : "Searching and reranking your documents…";
        else if (p?.stage === "generating") stage.textContent = "Writing the answer…";
        else if (secs > 25) stage.textContent = "Still working — the backend may be waking up…";
        else if (secs > 8) stage.textContent = "Reranking and generating a grounded answer…";
    };
    tick();
    clearInterval(thinkingTimer);
    thinkingTimer = setInterval(tick, 500);
}

function isNearBottom() {
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
}

function scrollToBottom(smooth = true) {
    requestAnimationFrame(() => scroller.scrollTo({ top: scroller.scrollHeight, behavior: smooth ? "smooth" : "auto" }));
}

function renderConversation(state) {
    const empty = computeEmpty(state);

    if (empty) {
        // Same screen as before (e.g. only the health status changed): keep it, so it doesn't animate in again.
        if (mode === "empty" && log.firstElementChild?.isEqualNode(empty)) return;
        nodes.clear();
        rendered.clear();
        renderThinking(null);
        render(log, empty);
        mode = "empty";
        return;
    }

    if (mode !== "messages") {
        log.replaceChildren();
        nodes.clear();
        rendered.clear();
        thinkingEl = null;
        mode = "messages";
    }

    const stick = isNearBottom();
    const ids = new Set(state.messages.map((m) => m.id));
    for (const [id, el] of nodes) {
        if (!ids.has(id)) {
            el.remove();
            nodes.delete(id);
            rendered.delete(id);
        }
    }

    let added = false;
    let addedUser = false;
    let grew = false;
    for (const msg of state.messages) {
        const existing = nodes.get(msg.id);
        if (existing) {
            // Only a streaming answer (or the one that just finished) changes in place.
            if (rendered.get(msg.id) !== msg && msg.role === "assistant") {
                const wasStreaming = existing.classList.contains("msg--streaming");
                if (wasStreaming && msg.status === "streaming") {
                    // Update the text in place so the node (and its animations) stay put.
                    const prose = existing.querySelector(".prose");
                    // Safe: renderMarkdown escapes all input and emits a fixed tag whitelist.
                    if (prose) prose.innerHTML = renderMarkdown(msg.content, { sourceCount: (msg.sources || []).length });
                    rendered.set(msg.id, msg);
                    grew = true;
                    continue;
                }
                const el = assistantMessage(msg);
                el.classList.add(wasStreaming ? "msg--settled" : "msg--static");
                existing.replaceWith(el);
                nodes.set(msg.id, el);
                rendered.set(msg.id, msg);
                grew = true;
            }
            continue;
        }
        const el = msg.role === "user" ? userMessage(msg) : assistantMessage(msg);
        nodes.set(msg.id, el);
        rendered.set(msg.id, msg);
        if (thinkingEl) log.insertBefore(el, thinkingEl);
        else log.append(el);
        added = true;
        if (msg.role === "user") addedUser = true;
    }

    const pendingHere = state.pending && (state.pending.sessionId === state.currentSessionId || state.pending.sessionId === null);
    renderThinking(pendingHere && !state.pending.streaming ? state.pending : null);

    if (added || pendingHere || grew) {
        // While text streams in, follow it without smooth-scroll lag.
        if (addedUser || stick) scrollToBottom(!grew && (!addedUser || state.messages.length > 2));
    }
    markActiveCitations(state);
}

/* ------------------------------------------------------------------ */
/* Citation interactions                                               */
/* ------------------------------------------------------------------ */

function messageForCite(cite) {
    const article = cite.closest("article[data-id]");
    if (!article) return null;
    return store.get().messages.find((m) => m.id === article.dataset.id) || null;
}

function showPopover(cite) {
    const msg = messageForCite(cite);
    const n = Number(cite.dataset.cite);
    const raw = msg?.sources?.[n - 1];
    if (!raw) {
        hidePopover();
        return;
    }
    const s = normalizeSource(raw, n - 1);
    render(
        popover,
        h(
            "div",
            { class: "cite-popover__head" },
            h("span", { class: "source-card__num", text: String(n) }),
            h("span", { class: "cite-popover__title", text: s.title })
        ),
        h("div", { class: "cite-popover__text", text: s.text || "No preview available." }),
        h("div", { class: "cite-popover__foot", text: [s.page !== null ? `Page ${s.page}` : null, s.score !== null ? `Relevance ${s.score.toFixed(3)}` : null, "Click to open"].filter(Boolean).join(" · ") })
    );
    popover.hidden = false;
    const r = cite.getBoundingClientRect();
    const p = popover.getBoundingClientRect();
    let top = r.top - p.height - 8;
    if (top < 8) top = r.bottom + 8;
    const left = Math.max(12, Math.min(r.left + r.width / 2 - p.width / 2, window.innerWidth - p.width - 12));
    popover.style.top = `${top}px`;
    popover.style.left = `${left}px`;
}

function hidePopover() {
    popover.hidden = true;
}

function initCitations() {
    log.addEventListener("click", (e) => {
        const cite = e.target.closest(".cite");
        if (!cite) return;
        const msg = messageForCite(cite);
        if (!msg) return;
        hidePopover();
        actions.focusSource(msg.id, Number(cite.dataset.cite));
        shell.openInspector();
    });
    log.addEventListener("mouseover", (e) => {
        const cite = e.target.closest(".cite");
        if (cite) showPopover(cite);
    });
    log.addEventListener("mouseout", (e) => {
        if (e.target.closest(".cite") && !e.relatedTarget?.closest?.(".cite")) hidePopover();
    });
    log.addEventListener("focusin", (e) => {
        const cite = e.target.closest(".cite");
        if (cite) showPopover(cite);
    });
    log.addEventListener("focusout", hidePopover);
    scroller.addEventListener("scroll", hidePopover, { passive: true });
}

/* ------------------------------------------------------------------ */

function markActiveCitations(state) {
    log.querySelectorAll('.cite[data-active="true"]').forEach((c) => c.removeAttribute("data-active"));
    if (!state.highlightSource || !state.selectedMessageId) return;
    const article = log.querySelector(`article[data-id="${CSS.escape(state.selectedMessageId)}"]`);
    article?.querySelectorAll(`.cite[data-cite="${state.highlightSource}"]`).forEach((c) => (c.dataset.active = "true"));
}

export function initChat() {
    initCitations();
    store.watch(
        [
            (s) => s.messages,
            (s) => s.pending,
            (s) => s.collections,
            (s) => s.collectionsError,
            (s) => s.currentCollection,
            (s) => s.stats,
            (s) => s.historyLoading,
            (s) => s.historyError,
            (s) => s.backend,
        ],
        renderConversation
    );
    store.watch([(s) => s.currentCollection, (s) => s.stats, (s) => s.collections, (s) => s.collectionsError, (s) => s.sessions, (s) => s.currentSessionId], renderHeader);
    store.watch([(s) => s.highlightSource, (s) => s.selectedMessageId], markActiveCitations);
    renderConversation(store.get());
    renderHeader();
}
