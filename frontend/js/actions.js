/**
 * Application actions: the only place that talks to the API and mutates
 * domain state. Views call these; they never call `api` directly.
 */
import { api } from "./api.js";
import { store, newMessageId } from "./store.js";
import { toast } from "./ui/toast.js";
import { humanizeCollectionName } from "./ui/format.js";
import { describePipeline, toPipeline } from "./config.js";
import { llmRequest } from "./llm-store.js";

/* ------------------------------------------------------------------ */
/* Collections                                                         */
/* ------------------------------------------------------------------ */

export async function loadCollections({ preferred } = {}) {
    try {
        const data = await api.listCollections();
        const list = Array.isArray(data?.collections) ? data.collections : [];
        store.set({ collections: list, collectionsError: null });

        const { currentCollection } = store.get();
        let target = preferred ?? currentCollection;
        if (!list.some((c) => c.name === target)) target = list[0]?.name ?? null;
        if (target !== currentCollection) selectCollection(target);
        else if (target) refreshStats();
        return list;
    } catch (err) {
        store.set({ collectionsError: err });
        throw err;
    }
}

export function selectCollection(name) {
    const { currentCollection, pending } = store.get();
    if (name === currentCollection) return;
    pending?.controller.abort();
    store.set({
        currentCollection: name,
        currentSessionId: null,
        messages: [],
        historyError: null,
        selectedMessageId: null,
        highlightSource: null,
        stats: null,
    });
    if (name) refreshStats();
}

export async function refreshStats() {
    const name = store.get().currentCollection;
    if (!name) return;
    try {
        const stats = await api.collectionStats(name);
        if (store.get().currentCollection === name) store.set({ stats });
    } catch (err) {
        if (err.status === 404) {
            // Collection disappeared (deleted elsewhere): resync.
            loadCollections().catch(() => {});
        }
    }
}

export async function createCollection(rawName, description = "") {
    const data = await api.createCollection(rawName, description);
    await loadCollections({ preferred: data.name });
    toast.success("Collection created", `“${humanizeCollectionName(data.name)}” is ready for documents.`);
    return data.name;
}

export async function deleteCollection(name) {
    try {
        await api.deleteCollection(name);
        toast.success("Collection deleted", `“${humanizeCollectionName(name)}” and its chats were removed.`);
    } catch (err) {
        toast.error("Couldn't delete collection", err.message);
        return;
    }
    if (store.get().currentCollection === name) selectCollection(null);
    await Promise.allSettled([loadCollections(), loadSessions()]);
}

/* ------------------------------------------------------------------ */
/* Sessions                                                            */
/* ------------------------------------------------------------------ */

export async function loadSessions() {
    try {
        const data = await api.listSessions();
        store.set({ sessions: Array.isArray(data?.sessions) ? data.sessions : [] });
    } catch (err) {
        if (store.get().sessions === null) store.set({ sessions: [] });
        throw err;
    }
}

function mapHistory(messages) {
    return (messages || []).map((m) => ({
        id: newMessageId(),
        serverId: m.id ?? null,
        role: m.role === "user" ? "user" : "assistant",
        content: String(m.content ?? ""),
        sources: Array.isArray(m.sources) ? m.sources : [],
        status: "done",
        hasTrace: Boolean(m.has_trace),
        feedback: m.feedback ?? null,
    }));
}

/** Fields shown on an answer that come from its trace. */
function fromTrace(trace) {
    if (!trace) return {};
    const llm = trace.llm && trace.llm.provider ? trace.llm : null;
    const p = trace.pipeline || {};
    const pipelineLabel = p.bm25
        ? describePipeline({ use_bm25: p.bm25.enabled, use_dense: p.dense?.enabled, use_fusion: p.fusion?.enabled, use_rerank: p.rerank?.enabled })
        : null;
    return { trace, usage: trace.usage || null, cost: trace.cost ?? null, llm, pipelineLabel };
}

export async function selectSession(id) {
    const state = store.get();
    if (state.currentSessionId === id && state.messages.length) return;

    // Switch collection if the session belongs elsewhere (deep links).
    const session = state.sessions?.find((s) => s.id === id);
    if (session && session.collection_name && session.collection_name !== state.currentCollection) {
        selectCollection(session.collection_name);
    }

    store.set({
        view: "chat",
        currentSessionId: id,
        messages: [],
        historyLoading: true,
        historyError: null,
        selectedMessageId: null,
        highlightSource: null,
    });

    try {
        const data = await api.history(id);
        if (store.get().currentSessionId !== id) return; // user moved on
        const messages = mapHistory(data?.messages);
        const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
        store.set({ messages, historyLoading: false, selectedMessageId: lastAssistant?.id ?? null });
    } catch (err) {
        if (store.get().currentSessionId !== id) return;
        store.set({ historyLoading: false, historyError: err });
    }
}

export function newChat() {
    const { pending } = store.get();
    if (pending) pending.controller.abort();
    store.set({
        view: "chat",
        currentSessionId: null,
        messages: [],
        historyError: null,
        selectedMessageId: null,
        highlightSource: null,
    });
}

export async function renameSession(id, title) {
    try {
        await api.renameSession(id, title);
        store.set((s) => ({ sessions: (s.sessions || []).map((x) => (x.id === id ? { ...x, title } : x)) }));
    } catch (err) {
        toast.error("Couldn't rename chat", err.message);
    }
}

export async function deleteSession(id) {
    try {
        await api.deleteSession(id);
    } catch (err) {
        toast.error("Couldn't delete chat", err.message);
        return;
    }
    store.set((s) => ({ sessions: (s.sessions || []).filter((x) => x.id !== id) }));
    if (store.get().currentSessionId === id) newChat();
    toast.success("Chat deleted");
    refreshStats();
}

/* ------------------------------------------------------------------ */
/* Chat                                                                */
/* ------------------------------------------------------------------ */

function appendMessage(msg) {
    store.set((s) => ({ messages: [...s.messages, msg] }));
}

async function ensureSession() {
    const { currentSessionId, currentCollection } = store.get();
    if (currentSessionId) return currentSessionId;
    const data = await api.createSession(currentCollection, "New Chat");
    store.set({ currentSessionId: data.session_id });
    return data.session_id;
}

function updateMessage(id, patch) {
    store.set((s) => ({ messages: s.messages.map((m) => (m.id === id ? { ...m, ...patch } : m)) }));
}

// Older backends have no /chat/stream; remember that and use /chat directly.
let streamingSupported = true;

/**
 * Streams the answer into a live assistant message. Text is flushed to the
 * store at most every ~50ms so long answers don't re-render on every token.
 * Returns the finished message, or throws (with any partial text attached to
 * the error as `partialId`).
 */
async function streamAnswer(payload, { signal, startedAt, settings, sessionId }) {
    const id = newMessageId();
    let created = false;
    let text = "";
    let meta = {};
    let flushTimer = null;

    const stillHere = () => store.get().currentSessionId === sessionId;

    const flush = () => {
        flushTimer = null;
        if (!stillHere()) return;
        if (!created) {
            created = true;
            appendMessage({
                id,
                role: "assistant",
                content: text,
                status: "streaming",
                sources: meta.sources || [],
                route: meta.route ?? null,
                metrics: meta.retrieval_metrics || {},
                routing: meta.routing_metrics || {},
                settings,
            });
            store.set((s) => ({ pending: s.pending && { ...s.pending, streaming: true }, selectedMessageId: id, highlightSource: null }));
        } else {
            updateMessage(id, { content: text });
        }
    };

    try {
        await api.chatStream(payload, {
            signal,
            onEvent(event) {
                if (event.type === "stage") {
                    store.set((s) => ({ pending: s.pending && { ...s.pending, stage: event.stage } }));
                } else if (event.type === "meta") {
                    meta = event;
                } else if (event.type === "delta") {
                    text += event.text || "";
                    if (!flushTimer) flushTimer = setTimeout(flush, created ? 50 : 0);
                } else if (event.type === "done") {
                    meta = { ...meta, retrieval_metrics: event.retrieval_metrics || meta.retrieval_metrics, done: event };
                }
            },
        });
    } catch (err) {
        clearTimeout(flushTimer);
        if (text && stillHere()) {
            if (!created) flush();
            updateMessage(id, { content: text, status: "done", interrupted: err.isAbort ? "Stopped" : err.message });
            err.partialId = id;
        }
        throw err;
    }

    clearTimeout(flushTimer);
    const final = {
        content: text || "_No response was returned._",
        status: "done",
        sources: meta.sources || [],
        route: meta.route ?? null,
        metrics: meta.retrieval_metrics || {},
        routing: meta.routing_metrics || {},
        clientMs: Math.round(performance.now() - startedAt),
        serverId: meta.done?.message_id ?? null,
        hasTrace: Boolean(meta.done?.trace),
        ...fromTrace(meta.done?.trace),
        usage: meta.done?.usage || null,
        cost: meta.done?.cost ?? null,
        llm: meta.llm || null,
        pipelineLabel: meta.pipeline || null,
    };
    if (!stillHere()) return null;
    if (!created) {
        flush();
    }
    updateMessage(id, final);
    return id;
}

/**
 * Sends a question. When `retryOf` is given the failed assistant message is
 * replaced instead of adding a new user message.
 */
export async function sendMessage(query, { retryOf } = {}) {
    const text = String(query || "").trim();
    const state = store.get();
    if (!text || state.pending) return;

    if (!state.currentCollection) {
        toast.warning("No collection selected", "Create or select a collection first.");
        return;
    }

    if (retryOf) {
        store.set((s) => ({ messages: s.messages.filter((m) => m.id !== retryOf) }));
    } else {
        appendMessage({ id: newMessageId(), role: "user", content: text, status: "done" });
    }

    const controller = new AbortController();
    const startedAt = performance.now();
    store.set({ pending: { sessionId: state.currentSessionId, startedAt, controller } });

    let sessionId = null;
    try {
        sessionId = await ensureSession();
        store.set((s) => ({ pending: s.pending && { ...s.pending, sessionId } }));

        const settings = { ...store.get().retrieval };
        const payload = {
            session_id: sessionId,
            query: text,
            pipeline: toPipeline(settings),
            llm: llmRequest(),
            // Legacy fields: older backends ignore `pipeline` and read these.
            dense_k: settings.dense_k,
            bm25_k: settings.bm25_k,
            rerank_candidates: settings.rerank_candidates,
            final_k: settings.final_k,
        };

        if (streamingSupported) {
            try {
                const id = await streamAnswer(payload, { signal: controller.signal, startedAt, settings, sessionId });
                if (id) store.set({ selectedMessageId: id, highlightSource: null });
                return;
            } catch (err) {
                if (err.code !== "stream_unsupported") throw err;
                streamingSupported = false;
            }
        }

        const data = await api.chat(payload, { signal: controller.signal });
        if (store.get().currentSessionId !== sessionId) return;

        const msg = {
            id: newMessageId(),
            role: "assistant",
            content: String(data?.answer ?? "") || "_No response was returned._",
            status: "done",
            sources: Array.isArray(data?.sources) ? data.sources : [],
            route: data?.route ?? null,
            metrics: data?.retrieval_metrics || {},
            routing: data?.routing_metrics || {},
            clientMs: Math.round(performance.now() - startedAt),
            settings,
            serverId: data?.message_id ?? null,
            hasTrace: Boolean(data?.trace),
            ...fromTrace(data?.trace),
            usage: data?.usage || null,
            cost: data?.cost ?? null,
            llm: data?.llm || null,
        };
        appendMessage(msg);
        store.set({ selectedMessageId: msg.id, highlightSource: null });
    } catch (err) {
        if (sessionId !== null && store.get().currentSessionId !== sessionId) return;
        if (err.partialId) return; // partial answer is shown with its own note
        appendMessage({
            id: newMessageId(),
            role: "assistant",
            status: "error",
            content: "",
            query: text,
            error: err.isAbort
                ? "Generation stopped. The server may still finish this answer — reopen this chat later to see it."
                : err.message,
            aborted: Boolean(err.isAbort),
        });
    } finally {
        store.set({ pending: null });
        loadSessions().catch(() => {});
        refreshStats();
    }
}

export function stopGeneration() {
    store.get().pending?.controller.abort();
}

export function retryMessage(messageId) {
    const msg = store.get().messages.find((m) => m.id === messageId);
    if (msg?.query) sendMessage(msg.query, { retryOf: messageId });
}

/* ------------------------------------------------------------------ */
/* Inspector                                                           */
/* ------------------------------------------------------------------ */

export function focusSource(messageId, sourceNumber) {
    store.set({ selectedMessageId: messageId, highlightSource: sourceNumber, activeTab: "sources" });
}

export function selectMessage(messageId, tab) {
    store.set({ selectedMessageId: messageId, highlightSource: null, ...(tab ? { activeTab: tab } : {}) });
}

/* ------------------------------------------------------------------ */
/* Traces & feedback                                                   */
/* ------------------------------------------------------------------ */

const traceRequests = new Map();

/** Loads the saved trace of a history message (once). */
export async function loadTrace(messageId) {
    const msg = store.get().messages.find((m) => m.id === messageId);
    if (!msg || msg.trace || !msg.serverId || !msg.hasTrace) return msg?.trace || null;
    if (!traceRequests.has(messageId)) {
        traceRequests.set(
            messageId,
            api.trace(msg.serverId)
                .then((trace) => {
                    updateMessage(messageId, { ...fromTrace(trace), traceError: null });
                    return trace;
                })
                .catch((err) => {
                    updateMessage(messageId, { traceError: err.message });
                    return null;
                })
                .finally(() => traceRequests.delete(messageId))
        );
    }
    return traceRequests.get(messageId);
}

/** rating: 1 (helpful), -1 (not helpful), 0 (clear). */
export async function setFeedback(messageId, rating, note = null) {
    const msg = store.get().messages.find((m) => m.id === messageId);
    if (!msg?.serverId) return;
    const previous = msg.feedback ?? null;
    updateMessage(messageId, { feedback: rating || null });
    try {
        await api.feedback(msg.serverId, rating, note);
        if (rating === -1 && note) toast.success("Thanks for the feedback", "Your note was saved with this answer.");
    } catch (err) {
        updateMessage(messageId, { feedback: previous });
        toast.error("Couldn't save feedback", err.message);
    }
}

/** Main area view: "chat" or "eval". */
export function setView(view) {
    store.set({ view });
}
