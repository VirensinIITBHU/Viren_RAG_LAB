/** "Create collection" dialog with live name normalisation + validation. */
import { h } from "../ui/dom.js";
import { openDialog } from "../ui/dialog.js";
import { sanitizeCollectionName } from "../ui/format.js";
import { store } from "../store.js";
import * as actions from "../actions.js";
import { shell } from "./shell.js";

export async function openCreateCollectionDialog() {
    shell.closeSidebar();

    const name = h("input", {
        id: "cc-name",
        class: "input",
        type: "text",
        maxLength: 64,
        placeholder: "e.g. Research papers",
        autocomplete: "off",
        required: true,
    });
    const desc = h("textarea", {
        id: "cc-desc",
        class: "textarea",
        maxLength: 500,
        rows: 3,
        placeholder: "What's in this collection? (optional)",
    });
    const preview = h("p", { class: "field__hint" });
    const error = h("p", { class: "field__error", role: "alert", hidden: true });

    const validate = () => {
        const raw = name.value.trim();
        const slug = sanitizeCollectionName(raw);
        preview.textContent = raw ? `Saved as: ${slug}` : "Letters, numbers, dashes and underscores. Spaces become underscores.";
        if (!raw) return "Please enter a name.";
        if (slug.replace(/[_-]/g, "").length < 2) return "Name must contain at least 2 letters or numbers.";
        if ((store.get().collections || []).some((c) => c.name === slug)) return "A collection with this name already exists.";
        return null;
    };
    const showError = (msg) => {
        error.textContent = msg || "";
        error.hidden = !msg;
        name.setAttribute("aria-invalid", msg ? "true" : "false");
    };
    name.addEventListener("input", () => {
        validate();
        showError(null);
    });
    validate();

    let busy = false;

    await openDialog({
        title: "New collection",
        description: "A collection is an isolated knowledge base with its own documents, index and chats.",
        dismissible: () => !busy,
        body: h(
            "div",
            {},
            h("div", { class: "field" }, h("label", { class: "field__label", for: "cc-name", text: "Name" }), name, preview, error),
            h("div", { class: "field" }, h("label", { class: "field__label", for: "cc-desc", text: "Description" }), desc)
        ),
        onOpen: () => name.focus(),
        actions: ({ close, form }) => {
            const cancel = h("button", { type: "button", class: "btn btn--ghost", text: "Cancel", onClick: () => !busy && close() });
            const submit = h("button", { type: "submit", class: "btn btn--primary", text: "Create collection" });
            form.addEventListener("submit", async (e) => {
                e.preventDefault();
                if (busy) return;
                const msg = validate();
                if (msg) {
                    showError(msg);
                    name.focus();
                    return;
                }
                busy = true;
                submit.setAttribute("aria-busy", "true");
                submit.disabled = cancel.disabled = true;
                try {
                    await actions.createCollection(name.value.trim(), desc.value.trim());
                    busy = false;
                    close(true);
                } catch (err) {
                    busy = false;
                    submit.removeAttribute("aria-busy");
                    submit.disabled = cancel.disabled = false;
                    showError(err.status === 409 ? "A collection with this name already exists." : err.message);
                }
            });
            return [cancel, submit];
        },
    });
}
