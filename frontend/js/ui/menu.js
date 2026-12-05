/**
 * Single floating action menu (one open at a time), with keyboard support:
 * arrow keys to move, Escape to close, focus returns to the trigger.
 */
import { h, icon } from "./dom.js";

let active = null;

function closeActive({ restoreFocus = true } = {}) {
    if (!active) return;
    const { el, trigger, cleanup } = active;
    active = null;
    cleanup();
    el.remove();
    trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) trigger.focus();
}

/**
 * @param {HTMLElement} trigger
 * @param {Array<{label?: string, heading?: string, hint?: string, icon?: string, danger?: boolean, checked?: boolean, onSelect: () => void}>} items
 *   Items with `checked` set (true or false) form a pick-one list. An item `{heading: "…"}`
 *   is a small non-clickable label that starts a group.
 */
export function openMenu(trigger, items) {
    if (active?.trigger === trigger) {
        closeActive();
        return;
    }
    closeActive({ restoreFocus: false });

    const el = h(
        "div",
        { class: "menu", role: "menu" },
        items.map((item) =>
            item.heading ? h("div", { class: "menu__heading", role: "presentation", text: item.heading }) : h(
                "button",
                {
                    type: "button",
                    role: typeof item.checked === "boolean" ? "menuitemradio" : "menuitem",
                    "aria-checked": typeof item.checked === "boolean" ? String(item.checked) : undefined,
                    class: ["menu__item", item.danger && "menu__item--danger"],
                    tabIndex: -1,
                    onClick: (e) => {
                        e.stopPropagation();
                        closeActive({ restoreFocus: false });
                        item.onSelect();
                    },
                },
                item.icon ? icon(item.icon) : null,
                item.hint ? h("span", { class: "menu__text" }, h("span", { text: item.label }), h("span", { class: "menu__hint", text: item.hint })) : item.label,
                item.checked ? icon("check", "menu__check") : null
            )
        )
    );
    document.body.append(el);

    // Position below the trigger, flipping/clamping to stay on screen.
    const r = trigger.getBoundingClientRect();
    const m = el.getBoundingClientRect();
    let top = r.bottom + 4;
    let left = r.right - m.width;
    if (top + m.height > window.innerHeight - 8) top = r.top - m.height - 4;
    left = Math.max(8, Math.min(left, window.innerWidth - m.width - 8));
    el.style.top = `${top}px`;
    el.style.left = `${left}px`;

    const buttons = Array.from(el.querySelectorAll("button"));
    const onKey = (e) => {
        const idx = buttons.indexOf(document.activeElement);
        if (e.key === "Escape") {
            e.preventDefault();
            closeActive();
        } else if (e.key === "ArrowDown") {
            e.preventDefault();
            buttons[(idx + 1) % buttons.length].focus();
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            buttons[(idx - 1 + buttons.length) % buttons.length].focus();
        } else if (e.key === "Tab") {
            closeActive({ restoreFocus: false });
        }
    };
    const onPointer = (e) => {
        if (!el.contains(e.target) && !trigger.contains(e.target)) closeActive({ restoreFocus: false });
    };
    const onScroll = () => closeActive({ restoreFocus: false });

    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("resize", onScroll);
    document.addEventListener("scroll", onScroll, true);

    active = {
        el,
        trigger,
        cleanup: () => {
            document.removeEventListener("keydown", onKey);
            document.removeEventListener("pointerdown", onPointer, true);
            window.removeEventListener("resize", onScroll);
            document.removeEventListener("scroll", onScroll, true);
        },
    };
    trigger.setAttribute("aria-expanded", "true");
    (el.querySelector('[aria-checked="true"]') || buttons[0])?.focus();
}
