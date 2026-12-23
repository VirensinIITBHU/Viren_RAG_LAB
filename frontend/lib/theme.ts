export type Theme = "system" | "light" | "dark";
export const THEMES: { id: Theme; label: string }[] = [
  { id: "dark", label: "Dark" }, { id: "light", label: "Light" }, { id: "system", label: "Match system" },
];

/** Runs before the first paint. Dark unless another theme was chosen; "vrl.theme" holds a raw string. */
export const THEME_SCRIPT = `try{var t=localStorage.getItem("vrl.theme");if(t==="light"||t==="system")document.documentElement.dataset.theme=t}catch(e){}`;

export function currentTheme(): Theme {
  const t = document.documentElement.dataset.theme;
  return t === "light" || t === "system" ? t : "dark";
}
export function setTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem("vrl.theme", theme);
  } catch {
    /* storage unavailable */
  }
}
