/**
 * Typed HTTP client for the VirenRAGLab FastAPI backend.
 *
 * - Every request has a timeout (AbortController) and can be cancelled.
 * - Idempotent GETs are retried with exponential backoff (HF Spaces cold starts).
 * - Errors are normalised into ApiError with a human-readable message.
 * - Every request carries the logged-in user's access token. A 401 triggers
 *   one token refresh and retry; if that fails, the user is sent to log in.
 */
import { config } from "./config.js";
import { getAccessToken, redirectToLogin, refreshAccessToken } from "./auth.js";
import { llmKeyHeaders } from "./llm-store.js";

export class ApiError extends Error {
    /**
     * @param {string} message
     * @param {{status?: number, code?: string, detail?: unknown, cause?: unknown}} [opts]
     */
    constructor(message, { status = 0, code = "http_error", detail, cause } = {}) {
        super(message);
        this.name = "ApiError";
        this.status = status;
        this.code = code;
        this.detail = detail;
        if (cause) this.cause = cause;
    }

    get isNetwork() {
        return this.code === "network";
    }

    get isTimeout() {
        return this.code === "timeout";
    }

    get isAbort() {
        return this.code === "aborted";
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function friendlyStatus(status) {
    if (status === 400 || status === 422) return "The request was invalid.";
    if (status === 401) return "Your session has expired. Please log in again.";
    if (status === 403) return "You are not allowed to do that.";
    if (status === 404) return "The requested resource was not found.";
    if (status === 409) return "That already exists.";
    if (status === 413) return "The upload is too large for the server.";
    if (status === 429) return "Too many requests. Please slow down.";
    if (status === 502 || status === 503 || status === 504) return "The backend is unavailable or still starting up.";
    if (status >= 500) return "The server ran into an error.";
    return `Request failed (HTTP ${status}).`;
}

function extractDetail(body) {
    if (!body) return null;
    if (typeof body === "string") return body.slice(0, 300);
    const detail = body.detail ?? body.message ?? body.error;
    if (typeof detail === "string") return detail;
    // FastAPI validation errors: [{loc, msg, type}]
    if (Array.isArray(detail)) {
        return detail.map((d) => (d && d.msg ? `${(d.loc || []).slice(-1)[0] ?? "field"}: ${d.msg}` : String(d))).join("; ");
    }
    return null;
}

async function parseBody(response) {
    const type = response.headers.get("content-type") || "";
    if (response.status === 204) return null;
    try {
        return type.includes("application/json") ? await response.json() : await response.text();
    } catch {
        return null;
    }
}

/**
 * @param {string} path
 * @param {{method?: string, body?: unknown, timeout?: number, signal?: AbortSignal, retries?: number, headers?: object}} [opts]
 */
async function request(path, { method = "GET", body, timeout = config.requestTimeoutMs, signal, retries, headers } = {}) {
    const maxRetries = retries ?? (method === "GET" ? 2 : 0);
    let attempt = 0;
    let refreshed = false;

    // eslint-disable-next-line no-constant-condition
    while (true) {
        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, timeout);
        const onAbort = () => controller.abort();
        signal?.addEventListener("abort", onAbort, { once: true });

        try {
            const init = { method, signal: controller.signal, headers: { Accept: "application/json", ...(headers || {}) } };
            const token = await getAccessToken();
            if (token) init.headers.Authorization = `Bearer ${token}`;
            if (body instanceof FormData) {
                init.body = body; // the browser sets the multipart boundary
            } else if (body !== undefined) {
                init.headers["Content-Type"] = "application/json";
                init.body = JSON.stringify(body);
            }

            const response = await fetch(`${config.apiBase}${path}`, init);
            const data = await parseBody(response);

            if (response.status === 401 && path !== "/health") {
                if (!refreshed && (await refreshAccessToken())) {
                    refreshed = true;
                    continue;
                }
                redirectToLogin("expired");
            }

            if (!response.ok) {
                const retryable = response.status >= 502 && response.status <= 504;
                if (retryable && attempt < maxRetries) {
                    attempt += 1;
                    await sleep(800 * 2 ** attempt);
                    continue;
                }
                throw new ApiError(extractDetail(data) || friendlyStatus(response.status), {
                    status: response.status,
                    detail: data,
                });
            }
            return data;
        } catch (err) {
            if (err instanceof ApiError) throw err;

            if (signal?.aborted) {
                throw new ApiError("Request cancelled.", { code: "aborted", cause: err });
            }
            if (timedOut) {
                throw new ApiError("The request timed out. The backend may be busy or waking up.", { code: "timeout", cause: err });
            }
            if (attempt < maxRetries) {
                attempt += 1;
                await sleep(800 * 2 ** attempt);
                continue;
            }
            throw new ApiError("Can't reach the backend. Check your connection or try again shortly.", {
                code: "network",
                cause: err,
            });
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
        }
    }
}

const seg = (value) => encodeURIComponent(String(value));

/**
 * Multipart upload with progress reporting (fetch has no upload progress).
 * @param {string} collection
 * @param {File[]} files
 * @param {{onProgress?: (fraction: number) => void, onUploaded?: () => void, signal?: AbortSignal, chunking?: object}} [opts]
 */
async function uploadDocuments(collection, files, opts = {}) {
    const token = await getAccessToken();
    try {
        return await sendUpload(collection, files, token, opts);
    } catch (err) {
        if (err.status !== 401) throw err;
        const fresh = await refreshAccessToken();
        if (!fresh) {
            redirectToLogin("expired");
            throw err;
        }
        return sendUpload(collection, files, fresh, opts);
    }
}

function sendUpload(collection, files, token, { onProgress, onUploaded, signal, chunking } = {}) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const form = new FormData();
        form.append("collection_name", collection);
        files.forEach((file) => form.append("files", file, file.name));
        if (chunking) form.append("chunking", JSON.stringify(chunking));

        xhr.open("POST", `${config.apiBase}/collections/${seg(collection)}/add`);
        xhr.timeout = config.uploadTimeoutMs;
        xhr.responseType = "json";
        xhr.setRequestHeader("Accept", "application/json");
        if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);

        xhr.upload.addEventListener("progress", (e) => {
            if (e.lengthComputable) onProgress?.(e.loaded / e.total);
        });
        xhr.upload.addEventListener("load", () => onUploaded?.());

        xhr.addEventListener("load", () => {
            const body = xhr.response;
            if (xhr.status >= 200 && xhr.status < 300) resolve(body);
            else reject(new ApiError(extractDetail(body) || friendlyStatus(xhr.status), { status: xhr.status, detail: body }));
        });
        xhr.addEventListener("error", () =>
            reject(new ApiError("Upload failed: can't reach the backend.", { code: "network" }))
        );
        xhr.addEventListener("timeout", () =>
            reject(new ApiError("Upload timed out while indexing. Large files can take a while — refresh to check.", { code: "timeout" }))
        );
        xhr.addEventListener("abort", () => reject(new ApiError("Upload cancelled.", { code: "aborted" })));

        signal?.addEventListener("abort", () => xhr.abort(), { once: true });
        xhr.send(form);
    });
}

/**
 * Streams a chat answer from POST /chat/stream (newline-delimited JSON).
 * Calls `onEvent` for every event as it arrives and resolves when the answer
 * is complete. Throws ApiError with code "stream_unsupported" when the backend
 * has no streaming endpoint, so callers can fall back to `api.chat`.
 *
 * The timeout is an idle timeout: it only fires when nothing has arrived for
 * `config.chatTimeoutMs`, so long answers are never cut off while flowing.
 *
 * @param {object} payload
 * @param {{signal?: AbortSignal, onEvent?: (event: any) => void}} [opts]
 */
async function chatStream(payload, { signal, onEvent } = {}) {
    let refreshed = false;

    // eslint-disable-next-line no-constant-condition
    while (true) {
        const controller = new AbortController();
        let timedOut = false;
        let timer = null;
        const arm = () => {
            clearTimeout(timer);
            timer = setTimeout(() => {
                timedOut = true;
                controller.abort();
            }, config.chatTimeoutMs);
        };
        const onAbort = () => controller.abort();
        signal?.addEventListener("abort", onAbort, { once: true });
        arm();

        try {
            const headers = { Accept: "application/x-ndjson", "Content-Type": "application/json", ...llmKeyHeaders() };
            const token = await getAccessToken();
            if (token) headers.Authorization = `Bearer ${token}`;

            const response = await fetch(`${config.apiBase}/chat/stream`, {
                method: "POST",
                headers,
                body: JSON.stringify(payload),
                signal: controller.signal,
            });

            if (response.status === 401) {
                if (!refreshed && (await refreshAccessToken())) {
                    refreshed = true;
                    continue;
                }
                redirectToLogin("expired");
            }

            if (!response.ok || !response.body) {
                const data = await parseBody(response);
                const detail = extractDetail(data);
                // An unknown route (older backend) answers 404 "Not Found" or 405.
                if (response.status === 405 || (response.status === 404 && detail === "Not Found") || (response.ok && !response.body)) {
                    throw new ApiError("Streaming is not available.", { status: response.status, code: "stream_unsupported" });
                }
                throw new ApiError(detail || friendlyStatus(response.status), { status: response.status, detail: data });
            }

            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            let finished = false;

            const handle = (line) => {
                if (!line.trim()) return;
                let event;
                try {
                    event = JSON.parse(line);
                } catch {
                    return;
                }
                if (event.type === "error") {
                    throw new ApiError(event.message || "The server ran into an error.", { code: "stream_error" });
                }
                if (event.type === "done") finished = true;
                onEvent?.(event);
            };

            // eslint-disable-next-line no-constant-condition
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                arm();
                buffer += decoder.decode(value, { stream: true });
                let nl;
                while ((nl = buffer.indexOf("\n")) >= 0) {
                    const line = buffer.slice(0, nl);
                    buffer = buffer.slice(nl + 1);
                    handle(line);
                }
            }
            handle(buffer + decoder.decode());

            if (!finished) {
                throw new ApiError("The connection closed before the answer was finished.", { code: "network" });
            }
            return;
        } catch (err) {
            if (err instanceof ApiError) throw err;
            if (signal?.aborted) throw new ApiError("Request cancelled.", { code: "aborted", cause: err });
            if (timedOut) {
                throw new ApiError("The request timed out. The backend may be busy or waking up.", { code: "timeout", cause: err });
            }
            throw new ApiError("Can't reach the backend. Check your connection or try again shortly.", { code: "network", cause: err });
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
        }
    }
}

export const api = {
    health: (opts) => request("/health", { timeout: 15000, retries: 0, ...opts }),
    me: () => request("/me"),

    // Collections
    listCollections: () => request("/collections"),
    createCollection: (name, description = "") =>
        request("/collections", { method: "POST", body: { name, description } }),
    deleteCollection: (name) => request(`/collections/${seg(name)}`, { method: "DELETE", timeout: 60000 }),
    collectionStats: (name) => request(`/collections/${seg(name)}/stats`),

    // Sessions
    listSessions: () => request("/sessions"),
    createSession: (collectionName, title = "New Chat") =>
        request("/sessions", { method: "POST", body: { collection_name: collectionName, title } }),
    renameSession: (id, title) => request(`/sessions/${seg(id)}`, { method: "PUT", body: { title } }),
    deleteSession: (id) => request(`/sessions/${seg(id)}`, { method: "DELETE" }),
    history: (id) => request(`/history/${seg(id)}`),

    // Chat
    chat: (payload, { signal } = {}) =>
        request("/chat", { method: "POST", body: payload, timeout: config.chatTimeoutMs, signal, headers: llmKeyHeaders() }),
    chatStream,

    // Models (the key headers are passed explicitly so the dialog can test
    // a key before it is saved)
    llmProviders: () => request("/llm/providers"),
    llmModels: (provider, keyHeaders = {}) =>
        request(`/llm/models?provider=${seg(provider)}`, { headers: keyHeaders, retries: 0, timeout: 30000 }),
    llmTest: (spec, keyHeaders = {}) =>
        request("/llm/test", { method: "POST", body: spec, headers: keyHeaders, timeout: 60000 }),

    // Observability
    trace: (messageId) => request(`/traces/${seg(messageId)}`),
    feedback: (messageId, rating, note = null) =>
        request(`/messages/${seg(messageId)}/feedback`, { method: "POST", body: { rating, note } }),
    usage: (days = 30) => request(`/usage?days=${seg(days)}`),
    documentChunks: (collection, filename, offset = null) =>
        request(`/collections/${seg(collection)}/documents/${seg(filename)}/chunks${offset ? `?offset=${seg(offset)}` : ""}`),

    // Evaluation lab
    evalSets: (collection) => request(`/eval/sets?collection_name=${seg(collection)}`),
    evalCreateSet: (collection, name, description = null) =>
        request("/eval/sets", { method: "POST", body: { collection_name: collection, name, description } }),
    evalSet: (id) => request(`/eval/sets/${seg(id)}`),
    evalUpdateSet: (id, patch) => request(`/eval/sets/${seg(id)}`, { method: "PUT", body: patch }),
    evalDeleteSet: (id) => request(`/eval/sets/${seg(id)}`, { method: "DELETE" }),
    evalAddItems: (id, items, source = "manual") =>
        request(`/eval/sets/${seg(id)}/items`, { method: "POST", body: { items, source } }),
    evalDeleteItem: (id) => request(`/eval/items/${seg(id)}`, { method: "DELETE" }),
    evalGenerate: (id, n, llm) =>
        request(`/eval/sets/${seg(id)}/generate`, { method: "POST", body: { n, llm }, headers: llmKeyHeaders(), timeout: 300000 }),
    evalStartRun: (body) => request("/eval/runs", { method: "POST", body, headers: llmKeyHeaders(), timeout: 60000 }),
    evalRun: (id) => request(`/eval/runs/${seg(id)}`, { retries: 1 }),
    evalResults: (id) => request(`/eval/runs/${seg(id)}/results`),
    evalResultTrace: (id) => request(`/eval/results/${seg(id)}/trace`),
    evalCancelRun: (id) => request(`/eval/runs/${seg(id)}/cancel`, { method: "POST" }),
    evalDeleteRun: (id) => request(`/eval/runs/${seg(id)}`, { method: "DELETE" }),
    evalCompare: (a, b) => request(`/eval/compare?runs=${seg(a)},${seg(b)}`),

    // Chunking
    chunkingStrategies: () => request("/chunking/strategies"),
    chunkingPreview: (files, configs, { semantic = false, signal } = {}) => {
        const form = new FormData();
        files.forEach((f) => form.append("files", f, f.name));
        form.append("configs", JSON.stringify(configs));
        form.append("semantic_metrics", semantic ? "true" : "false");
        return request("/chunking/preview", { method: "POST", body: form, timeout: 300000, signal });
    },
    collectionDocuments: (collection) => request(`/collections/${seg(collection)}/documents`),

    uploadDocuments,
};
