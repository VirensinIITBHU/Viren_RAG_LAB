/** Pure formatting helpers and a safe localStorage wrapper. */

export const storage = {
    get(key, fallback) {
        try {
            const raw = localStorage.getItem(key);
            return raw === null ? fallback : JSON.parse(raw);
        } catch {
            return fallback;
        }
    },
    set(key, value) {
        try {
            localStorage.setItem(key, JSON.stringify(value));
        } catch {
            /* quota exceeded / private mode */
        }
    },
};

/** Backend timestamps are naive UTC (`datetime.utcnow()`), so force UTC parsing. */
export function parseServerDate(value) {
    if (!value) return null;
    const s = String(value);
    const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(s);
    const d = new Date(hasZone ? s : `${s}Z`);
    return Number.isNaN(d.getTime()) ? null : d;
}

export function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return "";
    const units = ["B", "KB", "MB", "GB"];
    let i = 0;
    let n = bytes;
    while (n >= 1024 && i < units.length - 1) {
        n /= 1024;
        i += 1;
    }
    return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

/** @returns {{value: string, unit: string}} */
export function splitDuration(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n)) return { value: "—", unit: "" };
    if (n >= 10000) return { value: (n / 1000).toFixed(1), unit: "s" };
    if (n >= 1000) return { value: (n / 1000).toFixed(2), unit: "s" };
    if (n >= 100) return { value: Math.round(n).toString(), unit: "ms" };
    return { value: n.toFixed(n < 10 ? 1 : 0), unit: "ms" };
}

export function formatDuration(ms) {
    const { value, unit } = splitDuration(ms);
    return unit ? `${value} ${unit}` : value;
}

export function formatDate(value) {
    const d = value instanceof Date ? value : parseServerDate(value);
    if (!d) return "";
    return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** Mirrors backend `sanitize_collection_name` so users see the final name. */
export function sanitizeCollectionName(name) {
    return String(name)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "_")
        .replace(/_+/g, "_");
}

export function humanizeCollectionName(name) {
    if (!name) return "";
    return name.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function groupSessionsByDate(sessions) {
    const groups = [
        { label: "Today", items: [] },
        { label: "Yesterday", items: [] },
        { label: "Previous 7 days", items: [] },
        { label: "Previous 30 days", items: [] },
        { label: "Older", items: [] },
    ];
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const DAY = 86400000;

    for (const s of sessions) {
        const d = parseServerDate(s.updated_at) || parseServerDate(s.created_at) || now;
        const day = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
        const diff = Math.round((today - day) / DAY);
        if (diff <= 0) groups[0].items.push(s);
        else if (diff === 1) groups[1].items.push(s);
        else if (diff <= 7) groups[2].items.push(s);
        else if (diff <= 30) groups[3].items.push(s);
        else groups[4].items.push(s);
    }
    return groups.filter((g) => g.items.length);
}

export function pluralize(n, one, many = `${one}s`) {
    return `${n} ${n === 1 ? one : many}`;
}

export function clamp(n, min, max) {
    return Math.min(max, Math.max(min, n));
}

/** Normalises a backend source object into a consistent shape. */
export function normalizeSource(source, index) {
    const s = source || {};
    const title = s.paper_name || s.filename || s.source || "Unknown document";
    const pretty = prettyDocTitle(title);
    return {
        n: index + 1,
        id: s.source_id || `SOURCE_${index + 1}`,
        title,
        displayTitle: pretty.title,
        version: pretty.version,
        kind: pretty.kind,
        page: s.page ?? s.page_number ?? null,
        score: Number.isFinite(Number(s.score)) ? Number(s.score) : null,
        scoreType: s.score_type || null,
        text: s.content || s.text || "",
        chunkId: s.chunk_id ?? null,
    };
}

const ARXIV_RE = /^(\d{4}\.\d{4,5})(v\d+)?$/i;

/** Readable document name: "2005.11401v4" → arXiv 2005.11401 (v4); "my_paper-final.pdf" → "my paper final". */
export function prettyDocTitle(name) {
    const stem = String(name || "").trim().replace(/\.pdf$/i, "");
    const arxiv = stem.match(ARXIV_RE);
    if (arxiv) return { title: `arXiv ${arxiv[1]}`, version: arxiv[2] || null, kind: "arxiv" };
    const title = stem.replace(/[_]+/g, " ").replace(/\s{2,}/g, " ").trim() || "Untitled document";
    return { title, version: null, kind: "file" };
}

/** Source numbers an answer cites as SOURCE_n (any of the citation forms the renderer accepts). */
export function citedSourceNumbers(markdown) {
    const out = new Set();
    for (const m of String(markdown || "").matchAll(/SOURCE[_ ]?(\d+)/gi)) out.add(Number(m[1]));
    return out;
}

export const SCORE_TYPES = {
    rerank: { label: "Rerank", method: "Ranked by cross-encoder reranker", hint: "Cross-encoder relevance (logit); higher is more relevant." },
    rrf: { label: "RRF", method: "Ranked by reciprocal rank fusion", hint: "Reciprocal rank fusion of BM25 and dense ranks; higher is better." },
    bm25: { label: "BM25", method: "Ranked by BM25 keyword match", hint: "BM25 keyword score; higher is more relevant." },
    cosine: { label: "Cosine", method: "Ranked by dense vector similarity", hint: "Cosine similarity of embeddings (−1..1); higher is more similar." },
};

/** Maps a cross-encoder logit (unbounded) to 0..1 for visualisation only. */
export function scoreToFraction(score, all) {
    if (score === null) return 0;
    const finite = all.filter((v) => v !== null);
    if (finite.length > 1) {
        const min = Math.min(...finite);
        const max = Math.max(...finite);
        if (max > min) return 0.15 + (0.85 * (score - min)) / (max - min);
    }
    return 1 / (1 + Math.exp(-score));
}

export async function copyToClipboard(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        let ok = false;
        try {
            ok = document.execCommand("copy");
        } catch {
            ok = false;
        }
        ta.remove();
        return ok;
    }
}
