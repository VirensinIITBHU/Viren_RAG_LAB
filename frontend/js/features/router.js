/**
 * URL <-> state sync so collections and chats are deep-linkable and survive
 * refreshes:   #/c/<collection>            #/c/<collection>/s/<sessionId>
 */
import { store } from "../store.js";

export function parseHash(hash = window.location.hash) {
    const m = hash.match(/^#\/c\/([^/]+)(?:\/s\/(\d+))?\/?$/);
    if (!m) return { collection: null, sessionId: null };
    let collection = null;
    try {
        collection = decodeURIComponent(m[1]);
    } catch {
        collection = null;
    }
    return { collection, sessionId: m[2] ? Number(m[2]) : null };
}

function buildHash({ currentCollection, currentSessionId }) {
    if (!currentCollection) return "";
    return `#/c/${encodeURIComponent(currentCollection)}${currentSessionId ? `/s/${currentSessionId}` : ""}`;
}

/**
 * @param {{onNavigate: (route: {collection: string|null, sessionId: number|null}) => void}} opts
 */
export function initRouter({ onNavigate }) {
    store.watch([(s) => s.currentCollection, (s) => s.currentSessionId], (s) => {
        const next = buildHash(s);
        if (next !== window.location.hash) {
            history.replaceState(null, "", next || window.location.pathname + window.location.search);
        }
    });

    window.addEventListener("hashchange", () => onNavigate(parseHash()));
}
