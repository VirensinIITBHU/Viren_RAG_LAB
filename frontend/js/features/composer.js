/** Message composer: auto-growing textarea, send / stop, keyboard handling. */
import { store } from "../store.js";
import * as actions from "../actions.js";

const form = document.getElementById("composer");
const input = document.getElementById("composer-input");
const sendBtn = document.getElementById("send-btn");
const counter = document.getElementById("composer-count");

const MAX = Number(input.getAttribute("maxlength")) || 4000;

function autosize() {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 240)}px`;
}

function sync() {
    const { pending, currentCollection, collections } = store.get();
    const len = input.value.length;
    const ready = Boolean(currentCollection) && collections !== null;

    input.disabled = !ready;
    input.placeholder = ready ? "Ask a question about your documents…" : "Create or select a collection to start chatting";

    if (pending) {
        sendBtn.dataset.mode = "stop";
        sendBtn.disabled = false;
        sendBtn.setAttribute("aria-label", "Stop generating");
    } else {
        sendBtn.dataset.mode = "send";
        sendBtn.disabled = !ready || !input.value.trim();
        sendBtn.setAttribute("aria-label", "Send message");
    }

    counter.textContent = len > MAX * 0.8 ? `${len}/${MAX}` : "";
    counter.dataset.warn = String(len > MAX * 0.95);
}

function submit() {
    const { pending } = store.get();
    if (pending) {
        actions.stopGeneration();
        return;
    }
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    autosize();
    sync();
    actions.sendMessage(text);
}

export function focusComposer() {
    if (!input.disabled) input.focus();
}

export function initComposer() {
    form.addEventListener("submit", (e) => {
        e.preventDefault();
        submit();
    });

    input.addEventListener("input", () => {
        autosize();
        sync();
    });

    input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            if (!store.get().pending) submit();
        }
    });

    store.watch([(s) => s.pending, (s) => s.currentCollection, (s) => s.collections], sync);

    // Return focus to the composer once an answer arrives (desktop only).
    store.subscribe(
        (s) => s.pending,
        (pending) => {
            if (!pending && window.matchMedia("(pointer: fine)").matches && !document.querySelector("dialog[open]")) {
                focusComposer();
            }
        }
    );
    sync();
}
