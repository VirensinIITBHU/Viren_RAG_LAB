/**
 * VirenRAGLab frontend entry point.
 */
import { store } from "./store.js";
import { requireUser, signOut } from "./auth.js";
import { confirmDialog } from "./ui/dialog.js";
import * as actions from "./actions.js";
import { toast } from "./ui/toast.js";
import { initShell, shell } from "./features/shell.js";
import { initSidebar } from "./features/sidebar.js";
import { initChat } from "./features/chat.js";
import { initComposer, focusComposer } from "./features/composer.js";
import { initInspector } from "./features/inspector.js";
import { initHealth } from "./features/health.js";
import { initEval } from "./features/eval.js";
import { openModelSettings, currentModelLabel } from "./features/llm-settings.js";
import { openUsageDialog } from "./features/insights.js";
import { initRouter, parseHash } from "./features/router.js";
import { openUploadDialog } from "./features/upload.js";
import { openCreateCollectionDialog } from "./features/collections.js";

function startNewChat() {
    if (!store.get().currentCollection) {
        openCreateCollectionDialog();
        return;
    }
    actions.newChat();
    shell.closeSidebar();
    focusComposer();
}

function wireActions() {
    document.addEventListener("click", (e) => {
        const target = e.target.closest("[data-action]");
        if (!target) return;
        switch (target.dataset.action) {
            case "new-collection":
                openCreateCollectionDialog();
                break;
            case "new-chat":
                startNewChat();
                break;
            case "upload":
                openUploadDialog();
                break;
            case "model-settings":
                openModelSettings();
                break;
            case "usage":
                openUsageDialog();
                break;
            case "sign-out":
                confirmSignOut();
                break;
            default:
        }
    });
}

async function navigate({ collection, sessionId, view = "chat" }) {
    const { collections, sessions, currentCollection, currentSessionId } = store.get();
    if (!collections) return;
    if (store.get().view !== view) actions.setView(view);
    if (collection && collection !== currentCollection && collections.some((c) => c.name === collection)) {
        actions.selectCollection(collection);
    }
    if (sessionId && sessionId !== currentSessionId) {
        const s = sessions?.find((x) => x.id === sessionId);
        if (s) await actions.selectSession(sessionId);
    }
}

/** Initial data load. Retries with backoff while the backend cold-starts. */
async function boot() {
    const route = parseHash();
    const delays = [2000, 4000, 8000, 15000, 30000];

    for (let attempt = 0; ; attempt += 1) {
        try {
            await actions.loadCollections({ preferred: route.collection });
            break;
        } catch (err) {
            if (attempt >= delays.length) {
                toast.error("Couldn't load your workspace", err.message);
                return;
            }
            store.set({ backend: err.isNetwork || err.isTimeout || err.status >= 502 ? "waking" : store.get().backend });
            await new Promise((r) => setTimeout(r, delays[attempt]));
        }
    }

    try {
        await actions.loadSessions();
    } catch (err) {
        toast.error("Couldn't load chats", err.message);
    }
    await navigate(route);
}

function initGlobalErrorHandling() {
    let last = 0;
    const report = (reason) => {
        console.error(reason);
        const now = Date.now();
        if (now - last < 5000) return; // de-duplicate bursts
        last = now;
        toast.error("Unexpected error", "Something went wrong. If this keeps happening, refresh the page.");
    };
    window.addEventListener("error", (e) => report(e.error || e.message));
    window.addEventListener("unhandledrejection", (e) => {
        if (e.reason?.name === "ApiError" && e.reason.isAbort) return;
        report(e.reason);
    });
}

let isGuest = false;

/** Guests can't log back in, so warn before their work is left behind. */
async function confirmSignOut() {
    if (isGuest) {
        const ok = await confirmDialog({
            title: "Leave guest session?",
            description:
                "Guests can't log back in. Your collections and chats will be lost unless you create an account first.",
            confirmLabel: "Log out anyway",
            danger: true,
        });
        if (!ok) return;
    }
    signOut();
}

function showAccount(user) {
    isGuest = Boolean(user.is_anonymous);
    // A guest who asked to create an account has an email waiting to be
    // confirmed (new_email) but is still a guest until they open the link.
    const label = isGuest ? "Guest" : user.email || "Signed in";
    const title = isGuest
        ? user.new_email
            ? `Guest. Confirm ${user.new_email} to finish creating your account.`
            : "Guest. Create an account to keep your work."
        : label;
    document.getElementById("account-email").textContent = label;
    document.getElementById("account-email").title = title;
    document.getElementById("account-avatar").textContent = label.charAt(0).toUpperCase();
    document.getElementById("account-upgrade").hidden = !isGuest;
    store.set({ isGuest });
}

async function init() {
    // Nothing loads until we know who is using the app.
    const user = await requireUser();
    showAccount(user);
    document.documentElement.removeAttribute("data-auth");

    initGlobalErrorHandling();
    initShell({ onNewChat: startNewChat, onFocusComposer: focusComposer });
    initSidebar();
    initChat();
    initComposer();
    initInspector();
    initEval();
    const modelLabel = document.getElementById("model-btn-label");
    store.subscribe((s) => s.llmVersion, () => (modelLabel.textContent = currentModelLabel()), { immediate: true });
    initRouter({ onNavigate: navigate });
    wireActions();
    initHealth();
    boot();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();
