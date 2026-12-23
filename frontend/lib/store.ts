/**
 * Workspace state and everything that changes it. The URL decides which
 * collection, chat and view are open: `open` changes the URL, and Workspace
 * calls `syncRoute` when it changes (links, back button).
 */
import type { User } from "@supabase/supabase-js";
import { create } from "zustand";
import { toast } from "@/components/ui/overlays";
import { api, ApiError, errorText, isAbort } from "./api";
import { storage } from "./format";
import { DEFAULT_LLM, llmKeyHeaders, llmRequest, loadLlmSettings, saveLlmSettings, type LlmSettings } from "./llm-settings";
import { changeRetrieval, DEFAULT_RETRIEVAL, parseRetrieval, toPipeline, type Retrieval } from "./pipeline";
import { parseRoute, routePath, type Route } from "./route";
import type { Collection, EmbeddingMap, Message, Session, Source, Stats, Trace } from "./types";

export type Tab = "sources" | "trace" | "documents";

interface Pending { sessionId: number | null; startedAt: number; controller: AbortController; stage: string | null; streaming: boolean; sources?: Source[] }

interface State extends Route {
  user: User | null;
  collections: Collection[] | null;
  loadError: string | null;
  sessions: Session[] | null;
  stats: Stats | null;
  messages: Message[];
  history: "idle" | "loading" | "error";
  pending: Pending | null;
  online: boolean;
  /** Answer whose sources and trace the side panel shows. */
  selectedId: string | null;
  highlight: number | null;
  tab: Tab;
  panelOpen: boolean;
  /** The drawer on narrow screens. */
  sidebarOpen: boolean;
  /** The icon rail on wide screens. */
  sidebarCollapsed: boolean;
  commandOpen: boolean;
  /** The point cloud: the open collection's passages, and whether 3D works here. */
  map: { collection: string; documents: number; data?: EmbeddingMap; error?: string } | null;
  sceneState: "loading" | "ready" | "failed";
  /** Passage under the pointer in an answer or the source list. */
  hoveredChunk: string | null;
  /** Document picked on the map. */
  mapDocument: string | null;
  retrieval: Retrieval;
  llm: LlmSettings;
}

export const useStore = create<State>(() => ({
  user: null, collection: null, sessionId: null, view: "chat",
  collections: null, loadError: null, sessions: null, stats: null,
  messages: [], history: "idle", pending: null, online: true,
  selectedId: null, highlight: null, tab: "sources", panelOpen: false, sidebarOpen: false,
  sidebarCollapsed: false, commandOpen: false, map: null, sceneState: "loading", hoveredChunk: null, mapDocument: null,
  retrieval: DEFAULT_RETRIEVAL, llm: DEFAULT_LLM,
}));
const { getState: get, setState: set } = useStore;

let counter = 0;
const newId = () => `m${++counter}`;
const NO_CHAT: Pick<State, "messages" | "history" | "selectedId" | "highlight"> = { messages: [], history: "idle", selectedId: null, highlight: null };

/* ---------------- Navigation ---------------- */

export function open(route: Partial<Route>, { replace = false } = {}) {
  const s = get();
  const next = { collection: s.collection, sessionId: null, view: "chat" as const, ...route };
  const path = routePath(next);
  set({ sidebarOpen: false });
  if (path !== window.location.pathname) window.history[replace ? "replaceState" : "pushState"](null, "", path);
  syncRoute(next);
}

export function syncRoute(route: Route) {
  const s = get();
  if (!s.collections) return; // boot() opens the first route
  if (!s.collections.some((c) => c.name === route.collection)) {
    if (route.collection) toast("That collection doesn’t exist, or belongs to another account.", "error");
    const first = s.collections[0]?.name ?? null;
    if (first !== route.collection) open({ collection: first }, { replace: true });
    return;
  }
  const newCollection = route.collection !== s.collection;
  // Map and Evaluate keep the open chat, so coming back doesn't lose it.
  const sessionId = route.view === "chat" ? route.sessionId : newCollection ? null : s.sessionId;
  const newSession = newCollection || sessionId !== s.sessionId;
  if (newSession) s.pending?.controller.abort();
  set({
    collection: route.collection, view: route.view, sessionId,
    ...(newCollection ? { stats: null, mapDocument: null, panelOpen: false } : {}),
    hoveredChunk: null,
    ...(newSession ? NO_CHAT : {}),
  });
  if (newCollection) void loadStats();
  if (newSession && sessionId) void loadHistory(sessionId);
}

/* ---------------- Loading ---------------- */

export async function boot(user: User) {
  set({ user, retrieval: parseRetrieval(storage.get("vrl.retrieval")), llm: loadLlmSettings(), sidebarCollapsed: storage.get("vrl.sidebar") === "rail" });
  await loadWorkspace();
}

export async function loadWorkspace() {
  set({ loadError: null });
  // A sleeping Hugging Face Space needs up to a minute to answer.
  for (const delay of [2000, 5000, 10_000, 20_000, 0]) {
    try {
      const [c, s] = await Promise.all([api.collections(), api.sessions()]);
      set({ collections: c.collections, sessions: s.sessions, online: true });
      // Links from the old site: /#/c/<collection>/s/<chat>
      const { hash, pathname } = window.location;
      const legacy = hash.startsWith("#/c/") ? parseRoute(hash.slice(1)) : null;
      const route = legacy ?? parseRoute(pathname);
      if (route?.collection) (legacy ? open : syncRoute)(route);
      else open({ collection: c.collections[0]?.name ?? null }, { replace: true });
      return;
    } catch (e) {
      const waking = e instanceof ApiError && (e.code !== "http" || e.status >= 502);
      if (!waking || !delay) {
        set({ loadError: errorText(e) });
        return;
      }
      set({ online: false });
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

export async function loadStats() {
  const { collection } = get();
  if (!collection) return;
  try {
    const stats = await api.stats(collection);
    if (get().collection === collection) set({ stats });
  } catch {
    /* the panel keeps its last numbers */
  }
}

async function loadSessions() {
  try {
    set({ sessions: (await api.sessions()).sessions });
  } catch {
    /* the list refreshes after the next answer */
  }
}

export async function loadHistory(id: number) {
  set({ history: "loading" });
  try {
    const { messages } = await api.history(id);
    if (get().sessionId !== id) return;
    const list = messages.map((m): Message => ({
      id: newId(), serverId: m.id, role: m.role === "user" ? "user" : "assistant", content: m.content,
      status: "done", sources: m.sources, hasTrace: m.has_trace, feedback: m.feedback,
    }));
    set({ messages: list, history: "idle", selectedId: list.findLast((m) => m.role === "assistant")?.id ?? null });
  } catch {
    if (get().sessionId === id) set({ history: "error" });
  }
}

export async function checkHealth() {
  try {
    await api.health();
    set({ online: true });
  } catch {
    set({ online: false });
  }
}

/* ---------------- Collections and chats ---------------- */

export async function createCollection(name: string, description: string) {
  const created = await api.createCollection(name, description);
  set({ collections: (await api.collections()).collections });
  open({ collection: created.name });
}

export async function deleteCollection(name: string) {
  try {
    await api.deleteCollection(name);
  } catch (e) {
    toast(errorText(e), "error");
    return;
  }
  set((s) => ({
    collections: (s.collections ?? []).filter((c) => c.name !== name),
    sessions: (s.sessions ?? []).filter((x) => x.collection_name !== name),
  }));
  if (get().collection === name) open({ collection: get().collections?.[0]?.name ?? null }, { replace: true });
  if (!get().collections?.length) set({ collection: null, sessionId: null, stats: null, ...NO_CHAT });
}

export async function renameSession(id: number, title: string) {
  try {
    await api.renameSession(id, title);
    set((s) => ({ sessions: (s.sessions ?? []).map((x) => (x.id === id ? { ...x, title } : x)) }));
  } catch (e) {
    toast(errorText(e), "error");
  }
}

export async function deleteSession(id: number) {
  try {
    await api.deleteSession(id);
  } catch (e) {
    toast(errorText(e), "error");
    return;
  }
  set((s) => ({ sessions: (s.sessions ?? []).filter((x) => x.id !== id) }));
  if (get().sessionId === id) open({ view: get().view }, { replace: true });
  void loadStats();
}

/* ---------------- Chat ---------------- */

const update = (id: string, patch: Partial<Message>) =>
  set((s) => ({ messages: s.messages.map((m) => (m.id === id ? { ...m, ...patch } : m)) }));
const fromTrace = (trace: Trace) => ({ trace, usage: trace.usage ?? null, cost: trace.cost, llm: trace.llm ?? null });

export async function ask(question: string, retryOf?: string) {
  const { collection, pending, retrieval, llm } = get();
  const query = question.trim();
  if (!query || pending || !collection || get().history === "loading") return;

  const controller = new AbortController();
  const startedAt = performance.now();
  set((s) => ({
    messages: retryOf
      ? s.messages.filter((m) => m.id !== retryOf)
      : [...s.messages, { id: newId(), role: "user", content: query, status: "done" }],
    pending: { sessionId: s.sessionId, startedAt, controller, stage: null, streaming: false },
  }));
  const setPending = (patch: Partial<Pending>) => set((s) => (s.pending?.controller === controller ? { pending: { ...s.pending, ...patch } } : {}));

  const id = newId();
  let sessionId = get().sessionId;
  let text = "";
  let shown = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answer: Partial<Message> = {};
  const here = () => get().collection === collection && get().sessionId === sessionId;

  // Repaint at most every 50 ms, however fast the tokens arrive.
  const paint = () => {
    timer = undefined;
    if (!here()) return;
    if (shown) return update(id, { content: text });
    shown = true;
    set((s) => ({ messages: [...s.messages, { id, role: "assistant", content: text, status: "streaming", ...answer }], selectedId: id, highlight: null }));
    setPending({ streaming: true });
  };

  try {
    if (!sessionId) {
      sessionId = (await api.createSession(collection)).session_id;
      if (controller.signal.aborted) throw new ApiError("Cancelled.", "aborted");
      set({ sessionId });
      setPending({ sessionId });
      if (get().view === "chat") window.history.replaceState(null, "", routePath({ collection, sessionId, view: "chat" }));
    }
    await api.chatStream(
      { session_id: sessionId, query, pipeline: toPipeline(retrieval), llm: llmRequest(llm) },
      llmKeyHeaders(llm),
      controller.signal,
      (e) => {
        if (e.type === "stage") setPending({ stage: e.stage ?? null });
        else if (e.type === "meta") {
          Object.assign(answer, { sources: e.sources ?? [], route: e.route, llm: e.llm });
          setPending({ sources: e.sources });
          if (shown && here()) update(id, answer); // a second, wider search
        } else if (e.type === "delta") {
          text += e.text ?? "";
          timer ??= setTimeout(paint, shown ? 50 : 0);
        } else if (e.type === "done") {
          Object.assign(answer, e.trace ? fromTrace(e.trace) : {}, {
            serverId: e.message_id, hasTrace: Boolean(e.trace), usage: e.usage, cost: e.cost, clientMs: performance.now() - startedAt,
          });
        }
      },
    );
    clearTimeout(timer);
    text ||= "The model returned an empty answer.";
    paint();
    if (here()) update(id, { ...answer, content: text, status: "done" });
  } catch (e) {
    clearTimeout(timer);
    if (here()) {
      if (text) {
        paint();
        update(id, { status: "done", interrupted: isAbort(e) ? "Stopped before the answer was finished." : errorText(e) });
      } else {
        const error = isAbort(e) ? "Stopped." : errorText(e);
        set((s) => ({ messages: [...s.messages, { id, role: "assistant", content: "", status: "error", query, error, aborted: isAbort(e) }] }));
      }
    }
  } finally {
    set((s) => (s.pending?.controller === controller ? { pending: null } : {}));
    void loadSessions();
    void loadStats();
  }
}

export const stop = () => get().pending?.controller.abort();

export async function loadTrace(message: Message) {
  if (!message.serverId) return;
  update(message.id, { traceError: null });
  try {
    update(message.id, fromTrace(await api.trace(message.serverId)));
  } catch (e) {
    update(message.id, { traceError: errorText(e) });
  }
}

export async function rate(message: Message, rating: number, note: string | null = null) {
  if (!message.serverId) return;
  update(message.id, { feedback: rating || null });
  try {
    await api.feedback(message.serverId, rating, note);
  } catch (e) {
    update(message.id, { feedback: message.feedback });
    toast(errorText(e), "error");
  }
}

/* ---------------- Panel and settings ---------------- */

export const showInPanel = (selectedId: string, tab: Tab, highlight: number | null = null) => set({ selectedId, tab, highlight, panelOpen: true });

export function setRetrieval(patch: Partial<Retrieval>) {
  const next = changeRetrieval(get().retrieval, patch);
  if (!next) return;
  storage.set("vrl.retrieval", next);
  set({ retrieval: next });
}

export function toggleSidebar() {
  if (window.innerWidth < 900) return set((s) => ({ sidebarOpen: !s.sidebarOpen }));
  const sidebarCollapsed = !get().sidebarCollapsed;
  storage.set("vrl.sidebar", sidebarCollapsed ? "rail" : "full");
  set({ sidebarCollapsed });
}

export function setLlm(llm: LlmSettings) {
  saveLlmSettings(llm);
  set({ llm });
}

/** The answer the side panel is about: the chosen one, else the latest. */
export const selectAnswer = (s: State) =>
  s.messages.find((m) => m.id === s.selectedId && m.role === "assistant") ??
  s.messages.findLast((m) => m.role === "assistant" && m.status !== "error") ?? null;
