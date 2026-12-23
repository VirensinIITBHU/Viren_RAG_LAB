import type { EmbeddingScene } from "./embedding-scene";

/** Resolves a CSS custom property (which may be a light-dark() pair) to a colour. */
function resolve(name: string) {
  const probe = document.createElement("span");
  probe.style.color = `var(${name})`;
  document.body.append(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color;
}

/** Colours the scene from the theme, now and whenever the theme changes. */
export function followTheme(scene: EmbeddingScene) {
  const apply = () => scene.setColors({ point: resolve("--point"), far: resolve("--point-far"), low: resolve("--point-low"), focus: resolve("--ink"), mark: resolve("--evidence-point"), line: resolve("--evidence-point") });
  apply();
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  const observer = new MutationObserver(apply);
  media.addEventListener("change", apply);
  observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  return () => {
    media.removeEventListener("change", apply);
    observer.disconnect();
  };
}
