export type View = "chat" | "map" | "eval";
export interface Route { collection: string | null; sessionId: number | null; view: View }

/** /  /c/<collection>  /c/<collection>/s/<chat>  /c/<collection>/map  /c/<collection>/eval. Null: no such page. */
export function parseRoute(pathname: string): Route | null {
  if (pathname === "/") return { collection: null, sessionId: null, view: "chat" };
  const m = pathname.match(/^\/c\/([^/]+)(?:\/s\/(\d+)|\/(eval|map))?\/?$/);
  if (!m) return null;
  try {
    return { collection: decodeURIComponent(m[1]), sessionId: m[2] ? Number(m[2]) : null, view: (m[3] as View) ?? "chat" };
  } catch {
    return null;
  }
}

export function routePath({ collection, sessionId, view }: Route) {
  if (!collection) return "/";
  const base = `/c/${encodeURIComponent(collection)}`;
  if (view !== "chat") return `${base}/${view}`;
  return sessionId ? `${base}/s/${sessionId}` : base;
}
