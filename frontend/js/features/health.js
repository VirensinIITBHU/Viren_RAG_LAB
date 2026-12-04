/**
 * Backend health indicator. Detects slow cold starts (e.g. Hugging Face
 * Spaces waking from sleep) and surfaces them as "waking" instead of "offline".
 */
import { api } from "../api.js";
import { config } from "../config.js";
import { store } from "../store.js";

const root = document.getElementById("backend-status");
const dot = root.querySelector(".status__dot");
const label = root.querySelector(".status__label");

const LABELS = {
    connecting: "Connecting…",
    waking: "Backend waking up…",
    online: "Backend online",
    offline: "Backend offline",
};

function render(state) {
    dot.dataset.state = state;
    label.textContent = LABELS[state] || state;
    root.title = `API: ${config.apiBase}`;
}

export async function checkHealth() {
    const slow = setTimeout(() => {
        if (store.get().backend !== "online") store.set({ backend: "waking" });
    }, 3000);
    try {
        await api.health();
        store.set({ backend: "online" });
        return true;
    } catch {
        store.set({ backend: "offline" });
        return false;
    } finally {
        clearTimeout(slow);
    }
}

export function initHealth() {
    store.subscribe((s) => s.backend, render, { immediate: true });

    let timer = null;
    const schedule = () => {
        clearTimeout(timer);
        // Poll faster while offline so we recover quickly.
        const delay = store.get().backend === "online" ? config.healthIntervalMs : 10000;
        timer = setTimeout(async () => {
            if (document.visibilityState === "visible") await checkHealth();
            schedule();
        }, delay);
    };

    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") checkHealth().then(schedule);
    });
    window.addEventListener("online", () => checkHealth().then(schedule));
    window.addEventListener("offline", () => store.set({ backend: "offline" }));

    return checkHealth().then((ok) => {
        schedule();
        return ok;
    });
}
