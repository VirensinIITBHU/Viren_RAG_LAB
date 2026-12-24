/** What the app is showing, as far as the point cloud behind it is concerned. */
export type SceneMode = "welcome" | "reading" | "map" | "quiet" | "login";
export interface SceneInput { mode: SceneMode; searching: boolean; evidence: number; /** How far the picked document reaches from its centre; 0 if none is picked. */ focused: number }
/** Where the scene eases to. x and y shift the cloud, as a share of half the screen. */
export interface SceneTargets { opacity: number; distance: number; x: number; y: number; spin: number; stir: number }

const BASE: Record<SceneMode, SceneTargets> = {
  welcome: { opacity: 0.9, distance: 4.3, x: 0, y: 0.46, spin: 0.09, stir: 0 },
  reading: { opacity: 0.5, distance: 3.1, x: 0.62, y: 0, spin: 0.035, stir: 0 },
  map: { opacity: 1, distance: 3.1, x: 0, y: 0, spin: 0, stir: 0 },
  quiet: { opacity: 0.12, distance: 3.2, x: 0, y: 0, spin: 0.02, stir: 0 },
  login: { opacity: 0.9, distance: 1.9, x: 0, y: 0, spin: 0.06, stir: 0 },
};

export function sceneTargets({ mode, searching, evidence, focused }: SceneInput): SceneTargets {
  const t = { ...BASE[mode] };
  if (searching) return { ...t, opacity: Math.max(t.opacity, 0.8), spin: 0.35, stir: 1 };
  if (mode === "map" && focused) t.distance = Math.min(3.6, Math.max(1.5, focused * 3.4 + 0.4)); // far enough back to see all of it
  if (mode === "reading" && evidence) t.opacity = 0.7;
  return t;
}
