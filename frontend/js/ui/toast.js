/** Non-blocking toast notifications (replace window.alert). */
import { h, icon } from "./dom.js";

const ICONS = { success: "check", error: "alert", info: "alert", warning: "alert" };
const MAX_TOASTS = 4;

function region() {
    return document.getElementById("toast-region");
}

/**
 * @param {{type?: 'success'|'error'|'info'|'warning', title: string, text?: string,
 *          duration?: number, action?: {label: string, onClick: () => void}}} opts
 */
export function toast({ type = "info", title, text, duration, action }) {
    const root = region();
    if (!root) return () => {};

    const ttl = duration ?? (type === "error" ? 8000 : 4500);
    let timer;

    const dismiss = () => {
        clearTimeout(timer);
        if (el.dataset.leaving) return;
        el.dataset.leaving = "true";
        el.addEventListener("animationend", () => el.remove(), { once: true });
        setTimeout(() => el.remove(), 400);
    };

    const el = h(
        "div",
        { class: `toast toast--${type}`, role: type === "error" ? "alert" : "status" },
        icon(ICONS[type] || "alert", "toast__icon"),
        h(
            "div",
            { class: "toast__body" },
            h("div", { class: "toast__title", text: title }),
            text ? h("div", { class: "toast__text", text }) : null,
            action
                ? h("div", { class: "toast__action" },
                    h("button", {
                        class: "btn btn--secondary btn--sm",
                        type: "button",
                        text: action.label,
                        onClick: () => {
                            dismiss();
                            action.onClick();
                        },
                    }))
                : null
        ),
        h("button", { class: "icon-btn icon-btn--sm", type: "button", "aria-label": "Dismiss notification", onClick: dismiss }, icon("x"))
    );

    // Pause auto-dismiss while hovered / focused.
    const start = () => {
        if (ttl > 0) timer = setTimeout(dismiss, ttl);
    };
    el.addEventListener("mouseenter", () => clearTimeout(timer));
    el.addEventListener("mouseleave", start);
    el.addEventListener("focusin", () => clearTimeout(timer));

    while (root.children.length >= MAX_TOASTS) root.firstElementChild.remove();
    root.appendChild(el);
    start();
    return dismiss;
}

toast.success = (title, text, opts) => toast({ type: "success", title, text, ...opts });
toast.error = (title, text, opts) => toast({ type: "error", title, text, ...opts });
toast.info = (title, text, opts) => toast({ type: "info", title, text, ...opts });
toast.warning = (title, text, opts) => toast({ type: "warning", title, text, ...opts });
