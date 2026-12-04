/**
 * Accessible modal dialogs built on the native <dialog> element
 * (focus trapping, Escape handling and top-layer stacking for free).
 */
import { h, icon } from "./dom.js";

/**
 * Opens a dialog. Resolves with the value passed to `close()` or `undefined`
 * when dismissed.
 *
 * @param {{
 *   title: string,
 *   description?: string,
 *   body?: Node | ((ctx: DialogCtx) => Node),
 *   actions?: (ctx: DialogCtx) => Node[],
 *   wide?: boolean,
 *   dismissible?: () => boolean,
 *   onOpen?: (ctx: DialogCtx) => void,
 *   initialFocus?: string,
 * }} opts
 * @typedef {{ dialog: HTMLDialogElement, close: (value?: unknown) => void, form: HTMLFormElement }} DialogCtx
 */
export function openDialog(opts) {
    return new Promise((resolve) => {
        const titleId = `dlg-title-${Math.random().toString(36).slice(2, 8)}`;
        const descId = `${titleId}-desc`;
        const dialog = h("dialog", {
            class: ["dialog", opts.wide && "dialog--wide"],
            "aria-labelledby": titleId,
            "aria-describedby": opts.description ? descId : undefined,
        });
        const form = h("form", { method: "dialog", noValidate: true, style: { display: "contents" } });

        let result;
        const ctx = {
            dialog,
            form,
            close: (value) => {
                result = value;
                dialog.close();
            },
        };
        const canDismiss = () => (opts.dismissible ? opts.dismissible() : true);

        const body = typeof opts.body === "function" ? opts.body(ctx) : opts.body;
        const actions = opts.actions ? opts.actions(ctx) : [];

        form.append(
            h("div", { class: "dialog__head" },
                h("div", { class: "dialog__titles" },
                    h("h2", { class: "dialog__title", id: titleId, text: opts.title }),
                    opts.description ? h("p", { class: "dialog__desc", id: descId, text: opts.description }) : null
                ),
                h("button", {
                    type: "button",
                    class: "icon-btn icon-btn--sm",
                    "aria-label": "Close dialog",
                    onClick: () => canDismiss() && ctx.close(undefined),
                }, icon("x"))
            ),
            body ? h("div", { class: "dialog__body" }, body) : null,
            actions.length ? h("div", { class: "dialog__foot" }, actions) : null
        );
        dialog.append(form);

        dialog.addEventListener("cancel", (e) => {
            if (!canDismiss()) e.preventDefault();
        });
        // Click on the backdrop (the dialog element itself, outside its box).
        dialog.addEventListener("mousedown", (e) => {
            if (e.target !== dialog) return;
            const r = dialog.getBoundingClientRect();
            const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
            if (!inside && canDismiss()) ctx.close(undefined);
        });
        dialog.addEventListener("close", () => {
            dialog.remove();
            resolve(result);
        });

        document.body.append(dialog);
        dialog.showModal();
        const focusTarget = opts.initialFocus ? dialog.querySelector(opts.initialFocus) : null;
        focusTarget?.focus();
        opts.onOpen?.(ctx);
    });
}

/**
 * @param {{title: string, description?: string, confirmLabel?: string, danger?: boolean}} opts
 * @returns {Promise<boolean>}
 */
export async function confirmDialog({ title, description, confirmLabel = "Confirm", danger = false }) {
    const result = await openDialog({
        title,
        description,
        initialFocus: "[data-role=cancel]",
        actions: ({ close }) => [
            h("button", { type: "button", class: "btn btn--ghost", "data-role": "cancel", text: "Cancel", onClick: () => close(false) }),
            h("button", { type: "button", class: `btn ${danger ? "btn--danger" : "btn--primary"}`, text: confirmLabel, onClick: () => close(true) }),
        ],
    });
    return result === true;
}

/**
 * @param {{title: string, label: string, value?: string, placeholder?: string,
 *          confirmLabel?: string, maxLength?: number, validate?: (v: string) => string|null}} opts
 * @returns {Promise<string|null>}
 */
export async function promptDialog({ title, label, value = "", placeholder = "", confirmLabel = "Save", maxLength = 120, validate }) {
    const inputId = `prompt-${Math.random().toString(36).slice(2, 8)}`;
    const input = h("input", { id: inputId, class: "input", type: "text", value, placeholder, maxLength, autocomplete: "off" });
    const error = h("p", { class: "field__error", hidden: true, role: "alert" });

    const result = await openDialog({
        title,
        body: h("div", { class: "field" }, h("label", { class: "field__label", for: inputId, text: label }), input, error),
        onOpen: () => {
            input.focus();
            input.select();
        },
        actions: ({ close, form }) => {
            const submit = () => {
                const v = input.value.trim();
                const msg = !v ? "This field is required." : validate ? validate(v) : null;
                if (msg) {
                    error.textContent = msg;
                    error.hidden = false;
                    input.setAttribute("aria-invalid", "true");
                    input.focus();
                    return;
                }
                close(v);
            };
            form.addEventListener("submit", (e) => {
                e.preventDefault();
                submit();
            });
            return [
                h("button", { type: "button", class: "btn btn--ghost", text: "Cancel", onClick: () => close(null) }),
                h("button", { type: "submit", class: "btn btn--primary", text: confirmLabel }),
            ];
        },
    });
    return typeof result === "string" ? result : null;
}
