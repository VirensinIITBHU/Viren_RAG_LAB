/** App shell: responsive drawers, theme, and global keyboard shortcuts. */
import { storage } from "../ui/format.js";
import { openMenu } from "../ui/menu.js";

const app = document.getElementById("app");
const desktopMq = window.matchMedia("(min-width: 1280px)");
const mobileMq = window.matchMedia("(max-width: 899px)");

let lastFocus = null;

/* --------------------------------- Theme --------------------------------- */

const THEME_KEY = "vrl.theme"; // "light" | "dark" | "system" (raw string, read by index.html)
const systemLightMq = window.matchMedia("(prefers-color-scheme: light)");
const THEMES = [
    { value: "light", label: "Light", icon: "sun" },
    { value: "dark", label: "Dark", icon: "moon" },
    { value: "system", label: "System", icon: "monitor" },
];

function getThemePref() {
    try {
        const v = localStorage.getItem(THEME_KEY);
        return v === "light" || v === "dark" ? v : "system";
    } catch {
        return "system";
    }
}

function applyTheme(pref = getThemePref()) {
    const resolved = pref === "system" ? (systemLightMq.matches ? "light" : "dark") : pref;
    document.documentElement.dataset.theme = resolved;
    const label = THEMES.find((t) => t.value === pref)?.label ?? "System";
    document.querySelectorAll('[data-action="theme-menu"]').forEach((b) => {
        b.setAttribute("aria-label", `Theme: ${label}. Change theme`);
        if (b.dataset.tooltip !== undefined) b.dataset.tooltip = `Theme: ${label}`;
    });
}

function setThemePref(pref, originEl) {
    try {
        localStorage.setItem(THEME_KEY, pref);
    } catch {
        /* storage unavailable: still apply for this visit */
    }

    const root = document.documentElement;
    const resolved = pref === "system" ? (systemLightMq.matches ? "light" : "dark") : pref;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    // Grow the new theme out of the clicked button as a circle where supported.
    if (document.startViewTransition && originEl && !reduce && resolved !== root.dataset.theme) {
        const r = originEl.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        root.style.setProperty("--vt-x", `${x}px`);
        root.style.setProperty("--vt-y", `${y}px`);
        root.style.setProperty("--vt-r", `${Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y))}px`);
        document.startViewTransition(() => applyTheme(pref));
    } else {
        applyTheme(pref);
    }
}

function openThemeMenu(trigger) {
    const current = getThemePref();
    openMenu(
        trigger,
        THEMES.map((t) => ({
            label: t.label,
            icon: t.icon,
            checked: t.value === current,
            onSelect: () => setThemePref(t.value, trigger),
        }))
    );
}

function setInspector(open) {
    app.dataset.inspector = open ? "open" : "closed";
    document.querySelectorAll('[data-action="toggle-inspector"]').forEach((b) => b.setAttribute("aria-expanded", String(open)));
    if (desktopMq.matches) storage.set("vrl.inspectorOpen", open);
    const inspector = document.getElementById("inspector");
    // Hidden panels must not be reachable by keyboard / screen readers.
    inspector.inert = !open;
}

function setSidebar(open) {
    app.dataset.sidebar = open ? "open" : "closed";
    const sidebar = document.getElementById("sidebar");
    sidebar.inert = mobileMq.matches && !open;
}

export const shell = {
    openSidebar() {
        lastFocus = document.activeElement;
        setSidebar(true);
        document.querySelector("#sidebar .nav-item__link, #sidebar button")?.focus();
    },
    closeSidebar() {
        if (app.dataset.sidebar !== "open") return;
        setSidebar(false);
        if (mobileMq.matches) lastFocus?.focus?.();
    },
    isInspectorOpen: () => app.dataset.inspector === "open",
    openInspector() {
        if (!shell.isInspectorOpen()) setInspector(true);
    },
    toggleInspector() {
        setInspector(!shell.isInspectorOpen());
    },
    /** Drawer-style inspector (overlay) is in use. */
    isInspectorOverlay: () => !desktopMq.matches,
    closeOverlays() {
        shell.closeSidebar();
        if (!desktopMq.matches) setInspector(false);
    },
    setTheme: setThemePref,
};

function applyResponsive() {
    setSidebar(false);
    const saved = storage.get("vrl.inspectorOpen", true);
    setInspector(desktopMq.matches ? saved !== false : false);
}

export function initShell({ onNewChat, onFocusComposer }) {
    applyTheme();
    // In "System" mode, follow the OS when it switches between light and dark.
    systemLightMq.addEventListener("change", () => {
        if (getThemePref() === "system") applyTheme("system");
    });
    applyResponsive();
    desktopMq.addEventListener("change", applyResponsive);
    mobileMq.addEventListener("change", applyResponsive);

    document.addEventListener("click", (e) => {
        const target = e.target.closest("[data-action]");
        if (!target) return;
        switch (target.dataset.action) {
            case "open-sidebar":
                shell.openSidebar();
                break;
            case "close-sidebar":
                shell.closeSidebar();
                break;
            case "toggle-inspector":
                shell.toggleInspector();
                break;
            case "close-overlays":
                shell.closeOverlays();
                break;
            case "theme-menu":
                e.stopPropagation();
                openThemeMenu(target);
                break;
            default:
                return;
        }
    });

    document.addEventListener("keydown", (e) => {
        const mod = e.metaKey || e.ctrlKey;
        const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "") ||
            document.activeElement?.isContentEditable;

        if (e.key === "Escape" && !document.querySelector("dialog[open]")) {
            shell.closeOverlays();
        } else if (mod && e.shiftKey && (e.key === "o" || e.key === "O")) {
            e.preventDefault();
            onNewChat();
        } else if (mod && (e.key === "." || e.key === "i")) {
            e.preventDefault();
            shell.toggleInspector();
        } else if (e.key === "/" && !typing && !mod) {
            e.preventDefault();
            onFocusComposer();
        }
    });
}
