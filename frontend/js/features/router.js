/**
 * URL <-> state sync so collections and chats are deep-linkable and survive
 * refreshes:   #/c/<collection>   #/c/<collection>/s/<sessionId>   #/c/<collection>/eval
 */
import { store } from "../store.js";

export function parseHash(hash = window.location.hash) {
    const m = hash.match(/^#\/c\/([^/]+)(?:\/s\/(\d+)|\/(eval))?\/?$/);
    if (!m) return { collection: null, sessionId: null, view: "chat" };
    let collection = null;
    try {
        collection = decodeURIComponent(m[1]);
    } catch {
        collection = null;
    }
    return { collection, sessionId: m[2] ? Number(m[2]) : null, view: m[3] ? "eval" : "chat" };
}

function buildHash({ currentCollection, currentSessionId, view }) {
    if (!currentCollection) return "";
    const base = `#/c/${encodeURIComponent(currentCollection)}`;
    if (view === "eval") return `${base}/eval`;
    return `${base}${currentSessionId ? `/s/${currentSessionId}` : ""}`;
}

/**
 * @param {{onNavigate: (route: {collection: string|null, sessionId: number|null}) => void}} opts
 */
export function initRouter({ onNavigate }) {
    store.watch([(s) => s.currentCollection, (s) => s.currentSessionId, (s) => s.view], (s) => {
        const next = buildHash(s);
        if (next !== window.location.hash) {
            history.replaceState(null, "", next || window.location.pathname + window.location.search);
        }
    });

    window.addEventListener("hashchange", () => onNavigate(parseHash()));
}
