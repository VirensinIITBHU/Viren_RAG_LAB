import { accessToken, goToLogin, refreshToken } from "./auth";
import { getConfig, LIMITS } from "./config";
import { ndjsonReader } from "./ndjson";
import type * as T from "./types";

export type ErrorCode = "http" | "network" | "timeout" | "aborted";
export class ApiError extends Error {
  constructor(message: string, readonly code: ErrorCode = "http", readonly status = 0) {
    super(message);
    this.name = "ApiError";
  }
}
export const errorText = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");
export const isAbort = (e: unknown) => e instanceof ApiError && e.code === "aborted";

const NETWORK = "Can’t reach the server. Check your connection and try again.";

function statusText(status: number) {
  if (status === 401) return "Your session has expired. Log in again.";
  if (status === 413) return "That upload is too large.";
  if (status === 429) return "Too many requests. Wait a moment and try again.";
  if (status >= 502 && status <= 504) return "The server is unavailable or still starting.";
  return status >= 500 ? "The server ran into an error." : `The request failed (${status}).`;
}

/** FastAPI's `detail` is a string, or a list of validation errors. */
function detailOf(body: unknown): string | null {
  const detail = (body as { detail?: unknown } | null)?.detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map((d) => String(d?.msg ?? d).replace(/^Value error, /, "")).join(" ");
  return null;
}
async function toError(response: Response) {
  const body = await response.json().catch(() => null);
  return new ApiError(detailOf(body) ?? statusText(response.status), "http", response.status);
}

interface Options {
  method?: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal; timeout?: number; retries?: number;
}

/** fetch with the access token, one refresh on 401, and ApiErrors. The timer covers the headers only. */
async function send(path: string, { method = "GET", body, headers, signal, timeout = LIMITS.requestMs }: Options) {
  let token = await accessToken();
  for (let attempt = 0; ; attempt++) {
    const timer = new AbortController();
    const timeoutId = setTimeout(() => timer.abort(), timeout);
    try {
      const form = body instanceof FormData;
      const response = await fetch(getConfig().apiBase + path, {
        method,
        signal: signal ? AbortSignal.any([signal, timer.signal]) : timer.signal,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined && !form ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : form ? body : JSON.stringify(body),
      });
      // A bad provider key is also a 401, but only a login 401 asks for a Bearer token.
      if (response.status === 401 && !isProviderPath(path)) {
        token = attempt === 0 ? await refreshToken() : null;
        if (token) continue;
        goToLogin("expired");
      }
      return response;
    } catch {
      if (signal?.aborted) throw new ApiError("Cancelled.", "aborted");
      if (timer.signal.aborted) throw new ApiError("The server took too long to respond.", "timeout");
      throw new ApiError(NETWORK, "network");
    } finally {
      clearTimeout(timeoutId);
    }
  }
}
const isProviderPath = (path: string) => path.startsWith("/llm/test") || path.startsWith("/llm/models");

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function request<R>(path: string, options: Options = {}): Promise<R> {
  const retries = options.retries ?? (options.method ? 0 : 2);
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await send(path, options);
      if (response.ok) return (await response.json()) as R;
      throw await toError(response);
    } catch (e) {
      const passing = e instanceof ApiError && (e.code === "network" || (e.status >= 502 && e.status <= 504));
      if (!passing || attempt >= retries) throw e;
      await wait(800 * 2 ** attempt);
    }
  }
}

export interface ChatEvent {
  type: "start" | "stage" | "meta" | "delta" | "done";
  stage?: string; text?: string; route?: string; sources?: T.Source[]; llm?: T.LlmInfo;
  message_id?: number; usage?: T.Usage; cost?: number | null; trace?: T.Trace;
}

async function chatStream(body: unknown, headers: Record<string, string>, signal: AbortSignal, onEvent: (e: ChatEvent) => void) {
  const response = await send("/chat/stream", { method: "POST", body, headers, signal, timeout: LIMITS.chatIdleMs });
  if (!response.ok || !response.body) throw await toError(response);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let finished = false;
  const lines = ndjsonReader((event) => {
    if (event.type === "error") throw new ApiError(String(event.message || statusText(500)));
    if (event.type === "done") finished = true;
    onEvent(event as unknown as ChatEvent);
  });
  // Only silence counts as a timeout, so long answers are never cut off.
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      void reader.cancel();
    }, LIMITS.chatIdleMs);
  };
  try {
    for (;;) {
      watch();
      const { value, done } = await reader.read();
      if (done) break;
      lines.push(decoder.decode(value, { stream: true }));
    }
    lines.end();
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if (signal.aborted) throw new ApiError("Cancelled.", "aborted");
    throw new ApiError("The connection was lost.", "network");
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) throw new ApiError("The server stopped responding.", "timeout");
  if (!finished) throw new ApiError("The connection closed before the answer was finished.", "network");
}

export interface UploadResult {
  new_files: string[]; skipped: { file: string; reason: string }[]; embedding?: { embedded?: number; per_document?: Record<string, number> };
}

/** XMLHttpRequest, because fetch can't report upload progress. */
async function upload(
  collection: string, files: File[], chunking: T.ChunkingConfig,
  { signal, onProgress }: { signal: AbortSignal; onProgress: (fraction: number) => void },
): Promise<UploadResult> {
  const attempt = (token: string | null) =>
    new Promise<UploadResult>((resolve, reject) => {
      const form = new FormData();
      files.forEach((f) => form.append("files", f, f.name));
      form.append("chunking", JSON.stringify(chunking));
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${getConfig().apiBase}/collections/${encodeURIComponent(collection)}/add`);
      xhr.timeout = LIMITS.uploadMs;
      xhr.responseType = "json";
      if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.upload.onload = () => onProgress(1);
      xhr.onload = () =>
        xhr.status >= 200 && xhr.status < 300
          ? resolve(xhr.response)
          : reject(new ApiError(detailOf(xhr.response) ?? statusText(xhr.status), "http", xhr.status));
      xhr.onerror = () => reject(new ApiError(NETWORK, "network"));
      xhr.ontimeout = () => reject(new ApiError("Indexing is taking very long. It may still finish: check the document list later.", "timeout"));
      xhr.onabort = () => reject(new ApiError("Cancelled.", "aborted"));
      signal.addEventListener("abort", () => xhr.abort(), { once: true });
      xhr.send(form);
    });
  try {
    return await attempt(await accessToken());
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 401) throw e;
    const token = await refreshToken();
    if (!token) goToLogin("expired");
    return attempt(token);
  }
}

const enc = (v: string | number) => encodeURIComponent(String(v));
const post = (body?: unknown, more: Options = {}): Options => ({ method: "POST", body, ...more });
const del: Options = { method: "DELETE", timeout: 60_000 };

export const api = {
  health: () => request("/health", { timeout: 15_000, retries: 0 }),

  collections: () => request<{ collections: T.Collection[] }>("/collections"),
  createCollection: (name: string, description: string) => request<{ name: string }>("/collections", post({ name, description })),
  deleteCollection: (name: string) => request(`/collections/${enc(name)}`, del),
  stats: (name: string) => request<T.Stats>(`/collections/${enc(name)}/stats`),
  documents: (name: string) => request<{ documents: T.DocumentDetail[] }>(`/collections/${enc(name)}/documents`),
  chunks: (name: string, file: string, offset?: string | null) =>
    request<{ chunks: T.Chunk[]; next_offset: string | null }>(
      `/collections/${enc(name)}/documents/${enc(file)}/chunks${offset ? `?offset=${enc(offset)}` : ""}`),
  map: (name: string, include: string[]) =>
    request<T.EmbeddingMap>(`/collections/${enc(name)}/map?limit=1500${include.map((id) => `&include=${enc(id)}`).join("")}`),
  upload,

  sessions: () => request<{ sessions: T.Session[] }>("/sessions"),
  createSession: (collection: string) => request<{ session_id: number }>("/sessions", post({ collection_name: collection, title: "New Chat" })),
  renameSession: (id: number, title: string) => request(`/sessions/${id}`, { method: "PUT", body: { title } }),
  deleteSession: (id: number) => request(`/sessions/${id}`, del),
  history: (id: number) =>
    request<{ messages: { id: number; role: string; content: string; sources: T.Source[]; has_trace: boolean; feedback: number | null }[] }>(`/history/${id}`),

  chatStream,
  trace: (messageId: number) => request<T.Trace>(`/traces/${messageId}`),
  feedback: (messageId: number, rating: number, note: string | null) => request(`/messages/${messageId}/feedback`, post({ rating, note })),
  usage: (days: number) => request<T.UsageReport>(`/usage?days=${days}`),

  providers: () => request<{ providers: T.Provider[] }>("/llm/providers"),
  models: (provider: string, headers: Record<string, string>) => request<{ models: T.Model[] }>(`/llm/models?provider=${enc(provider)}`, { headers, retries: 0 }),
  testModel: (provider: string, model: string, headers: Record<string, string>) =>
    request<{ ms: number }>("/llm/test", post({ provider, model }, { headers, timeout: 60_000 })),

  previewChunks: (files: File[], configs: T.ChunkingConfig[], semantic: boolean, signal: AbortSignal) => {
    const form = new FormData();
    files.forEach((f) => form.append("files", f, f.name));
    form.append("configs", JSON.stringify(configs));
    form.append("semantic_metrics", String(semantic));
    return request<T.ChunkPreview>("/chunking/preview", post(form, { signal, timeout: 300_000 }));
  },

  evalSets: (collection: string) => request<{ sets: T.EvalSetSummary[] }>(`/eval/sets?collection_name=${enc(collection)}`),
  evalSet: (id: number) => request<T.EvalSet>(`/eval/sets/${id}`),
  createEvalSet: (collection: string, name: string) => request<{ id: number }>("/eval/sets", post({ collection_name: collection, name })),
  renameEvalSet: (id: number, name: string) => request(`/eval/sets/${id}`, { method: "PUT", body: { name } }),
  deleteEvalSet: (id: number) => request(`/eval/sets/${id}`, del),
  addQuestions: (id: number, items: unknown[], source: "manual" | "import") => request(`/eval/sets/${id}/items`, post({ items, source })),
  deleteQuestion: (id: number) => request(`/eval/items/${id}`, del),
  generateQuestions: (id: number, n: number, llm: unknown, headers: Record<string, string>) =>
    request<{ items: T.EvalItem[]; errors: string[]; cost: number | null }>(`/eval/sets/${id}/generate`, post({ n, llm }, { headers, timeout: 300_000 })),
  startRun: (body: unknown, headers: Record<string, string>) => request<T.EvalRun>("/eval/runs", post(body, { headers, timeout: 60_000 })),
  run: (id: number) => request<T.EvalRun>(`/eval/runs/${id}`, { retries: 1 }),
  runResults: (id: number) => request<{ results: T.EvalResult[] }>(`/eval/runs/${id}/results`),
  resultTrace: (id: number) => request<T.Trace>(`/eval/results/${id}/trace`),
  cancelRun: (id: number) => request(`/eval/runs/${id}/cancel`, post()),
  deleteRun: (id: number) => request(`/eval/runs/${id}`, del),
  compareRuns: (a: number, b: number) => request<T.EvalComparison>(`/eval/compare?runs=${a},${b}`),
};
