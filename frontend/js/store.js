/**
 * Minimal observable store.
 *
 * Components subscribe to a *selector*; the listener only runs when the
 * selected slice changes (reference equality). State is treated as immutable:
 * always replace arrays/objects rather than mutating them.
 */
import { DEFAULT_RETRIEVAL, PIPELINE_STAGES, RETRIEVAL_LIMITS } from "./config.js";
import { storage } from "./ui/format.js";

function loadRetrieval() {
    const saved = storage.get("vrl.retrieval", null);
    const out = { ...DEFAULT_RETRIEVAL };
    if (saved && typeof saved === "object") {
        for (const [key, lim] of Object.entries(RETRIEVAL_LIMITS)) {
            const v = Number(saved[key]);
            if (Number.isInteger(v) && v >= lim.min && v <= lim.max) out[key] = v;
        }
        for (const stage of PIPELINE_STAGES) {
            if (typeof saved[stage.key] === "boolean") out[stage.key] = saved[stage.key];
        }
        if (!out.use_bm25 && !out.use_dense) out.use_bm25 = true;
    }
    return out;
}

const initialState = {
    /** 'connecting' | 'online' | 'waking' | 'offline' */
    backend: "connecting",
    /** True for guests (anonymous sign-ins), who have smaller upload limits. */
    isGuest: false,

    /** @type {Array<{id:number,name:string,description:string,created_at:string}> | null} */
    collections: null,
    collectionsError: null,
    currentCollection: null,

    /** @type {null | {documents:number, sessions:number, messages:number, document_list:string[], created_at?:string}} */
    stats: null,

    /** @type {Array<{id:number,title:string,collection_name:string,updated_at:string}> | null} */
    sessions: null,
    currentSessionId: null,

    /** Messages of the current session. @type {Array<Message>} */
    messages: [],
    historyLoading: false,
    historyError: null,

    /** In-flight chat request. @type {null | {sessionId:number, startedAt:number, controller:AbortController}} */
    pending: null,

    /** Assistant message whose sources/metrics the inspector shows. */
    selectedMessageId: null,
    /** Source number (1-based) to highlight in the inspector. */
    highlightSource: null,

    activeTab: "sources",
    retrieval: loadRetrieval(),

    /** Main area: "chat" or "eval" (Evaluation lab). */
    view: "chat",
    /** Bumped when model settings change, so views can re-render. */
    llmVersion: 0,
};

/**
 * @typedef {Object} Message
 * @property {string} id
 * @property {'user'|'assistant'} role
 * @property {string} content
 * @property {'done'|'error'} [status]
 * @property {Array<any>} [sources]
 * @property {string} [route]
 * @property {Object} [metrics]          retrieval_metrics from the backend
 * @property {Object} [routing]          routing_metrics from the backend
 * @property {number} [clientMs]         client-measured round-trip
 * @property {Object} [settings]         retrieval settings used
 * @property {string} [error]
 * @property {string} [query]            for retrying failed requests
 */

let state = initialState;
const listeners = new Set();

export const store = {
    get: () => state,

    /** @param {Partial<typeof initialState> | ((s: typeof initialState) => Partial<typeof initialState>)} patch */
    set(patch) {
        const next = typeof patch === "function" ? patch(state) : patch;
        if (!next) return;
        const prev = state;
        state = { ...state, ...next };
        listeners.forEach((l) => l(state, prev));
    },

    /**
     * @template T
     * @param {(s: typeof initialState) => T} selector
     * @param {(value: T, state: typeof initialState) => void} listener
     * @param {{immediate?: boolean}} [opts]
     */
    subscribe(selector, listener, { immediate = false } = {}) {
        let current = selector(state);
        const wrapped = (s) => {
            const value = selector(s);
            if (value !== current) {
                current = value;
                listener(value, s);
            }
        };
        listeners.add(wrapped);
        if (immediate) listener(current, state);
        return () => listeners.delete(wrapped);
    },

    /**
     * Runs `fn` (at most once per microtask) whenever any selected slice changes.
     * @param {Array<(s: typeof initialState) => unknown>} selectors
     * @param {(state: typeof initialState) => void} fn
     */
    watch(selectors, fn) {
        let scheduled = false;
        const run = () => {
            if (scheduled) return;
            scheduled = true;
            queueMicrotask(() => {
                scheduled = false;
                fn(state);
            });
        };
        const unsubs = selectors.map((sel) => store.subscribe(sel, run));
        return () => unsubs.forEach((u) => u());
    },
};

let msgCounter = 0;
export const newMessageId = () => `m${Date.now().toString(36)}${(msgCounter++).toString(36)}`;
