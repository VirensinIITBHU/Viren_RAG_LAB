/** App shell: responsive drawers, theme, and global keyboard shortcuts. */
import { storage } from "../ui/format.js";

const app = document.getElementById("app");
const desktopMq = window.matchMedia("(min-width: 1280px)");
const mobileMq = window.matchMedia("(max-width: 899px)");

let lastFocus = null;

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
    toggleTheme() {
        const root = document.documentElement;
        const next = root.dataset.theme === "light" ? "dark" : "light";
        const apply = () => {
            root.dataset.theme = next;
        };
        // Grow the new theme out of the toggle button as a circle where supported.
        const btn = document.querySelector('[data-action="toggle-theme"]');
        const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (document.startViewTransition && btn && !reduce) {
            const r = btn.getBoundingClientRect();
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            root.style.setProperty("--vt-x", `${x}px`);
            root.style.setProperty("--vt-y", `${y}px`);
            root.style.setProperty("--vt-r", `${Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y))}px`);
            document.startViewTransition(apply);
        } else {
            apply();
        }
        // Stored raw (not JSON) because the inline boot script in index.html reads it.
        try {
            localStorage.setItem("vrl.theme", next);
        } catch {
            /* ignore */
        }
    },
};

function applyResponsive() {
    setSidebar(false);
    const saved = storage.get("vrl.inspectorOpen", true);
    setInspector(desktopMq.matches ? saved !== false : false);
}

export function initShell({ onNewChat, onFocusComposer }) {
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
            case "toggle-theme":
                shell.toggleTheme();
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
