/**
 * Upload dialog: drag & drop, client-side validation, duplicate detection,
 * real upload progress, then an indexing phase while the backend embeds.
 */
import { config } from "../config.js";
import { api } from "../api.js";
import { store } from "../store.js";
import { h, icon, render } from "../ui/dom.js";
import { openDialog } from "../ui/dialog.js";
import { toast } from "../ui/toast.js";
import { formatBytes, humanizeCollectionName, pluralize } from "../ui/format.js";
import * as actions from "../actions.js";
import { createChunkingPanel, chunkingLabel } from "./chunking.js";

/** Must match GUEST_MAX_FILE_MB / GUEST_MAX_DOCUMENTS on the backend (upload.py). */
const GUEST_MAX_FILE_MB = 10;
const GUEST_MAX_DOCUMENTS = 3;

const maxFileMb = () => (store.get().isGuest ? Math.min(GUEST_MAX_FILE_MB, config.maxUploadFileMb) : config.maxUploadFileMb);

function validateFile(file, existing) {
    if (!/\.pdf$/i.test(file.name) || (file.type && file.type !== "application/pdf")) return "Not a PDF";
    if (file.size === 0) return "File is empty";
    if (file.size > maxFileMb() * 1024 * 1024) return `Larger than ${maxFileMb()} MB`;
    if (existing.has(file.name)) return "Already in collection — will be skipped";
    return null;
}

export async function openUploadDialog() {
    const collection = store.get().currentCollection;
    if (!collection) {
        toast.warning("No collection selected", "Create or select a collection first.");
        return;
    }
    const existing = new Set(store.get().stats?.document_list || []);

    /** @type {File[]} */
    let files = [];
    let busy = false;
    let controller = null;

    const fileInput = h("input", { type: "file", accept: "application/pdf,.pdf", multiple: true, hidden: true });
    const dropzone = h(
        "div",
        { class: "dropzone", role: "button", tabIndex: 0, "aria-label": "Choose PDF files or drag and drop them here" },
        icon("upload"),
        h("div", { class: "dropzone__title", text: "Drop PDFs here or click to browse" }),
        h("div", { class: "dropzone__hint", text: store.get().isGuest
                ? `Guests: up to ${GUEST_MAX_DOCUMENTS} PDFs in total · ${maxFileMb()} MB each`
                : `Up to ${config.maxUploadFiles} files · ${config.maxUploadFileMb} MB each`,
        })
    );
    const list = h("div", { class: "file-list", role: "list" });
    const status = h("div", { hidden: true });
    const chunking = createChunkingPanel({ getFiles: () => files.filter((f) => !validateFile(f, existing) || existing.has(f.name)).filter((f) => /\.pdf$/i.test(f.name)) });
    let submitBtn;
    let cancelBtn;

    const sendable = () => files.filter((f) => !validateFile(f, existing));

    const refresh = () => {
        render(
            list,
            files.map((f, idx) => {
                const err = validateFile(f, existing);
                return h(
                    "div",
                    { class: "file-item", role: "listitem", dataset: { invalid: String(Boolean(err)) } },
                    icon("file"),
                    h("div", { class: "file-item__name", title: f.name }, f.name, err ? h("div", { class: "file-item__error", text: err }) : null),
                    h("span", { class: "file-item__size", text: formatBytes(f.size) }),
                    busy
                        ? null
                        : h(
                            "button",
                            {
                                type: "button",
                                class: "icon-btn icon-btn--sm",
                                "aria-label": `Remove ${f.name}`,
                                onClick: () => {
                                    files = files.filter((_, i) => i !== idx);
                                    refresh();
                                },
                            },
                            icon("x")
                        )
                );
            })
        );
        const n = sendable().length;
        if (submitBtn) {
            submitBtn.disabled = busy || n === 0;
            submitBtn.lastChild.textContent = n ? `Upload ${pluralize(n, "file")}` : "Upload";
        }
    };

    const addFiles = (incoming) => {
        if (busy) return;
        const names = new Set(files.map((f) => f.name));
        for (const f of incoming) {
            if (!names.has(f.name)) {
                files.push(f);
                names.add(f.name);
            }
        }
        if (files.length > config.maxUploadFiles) {
            toast.warning("Too many files", `Only the first ${config.maxUploadFiles} files were kept.`);
            files = files.slice(0, config.maxUploadFiles);
        }
        refresh();
    };

    dropzone.addEventListener("click", () => !busy && fileInput.click());
    dropzone.addEventListener("keydown", (e) => {
        if ((e.key === "Enter" || e.key === " ") && !busy) {
            e.preventDefault();
            fileInput.click();
        }
    });
    fileInput.addEventListener("change", () => {
        addFiles(Array.from(fileInput.files || []));
        fileInput.value = "";
    });
    ["dragenter", "dragover"].forEach((t) =>
        dropzone.addEventListener(t, (e) => {
            e.preventDefault();
            dropzone.dataset.drag = "true";
        })
    );
    ["dragleave", "drop"].forEach((t) =>
        dropzone.addEventListener(t, (e) => {
            e.preventDefault();
            dropzone.dataset.drag = "false";
        })
    );
    dropzone.addEventListener("drop", (e) => addFiles(Array.from(e.dataTransfer?.files || [])));

    const showProgress = (label, fraction) => {
        status.hidden = false;
        const indeterminate = fraction === null;
        render(
            status,
            h(
                "div",
                { class: "progress", dataset: { indeterminate: String(indeterminate) } },
                h("div", { class: "progress__head" }, h("span", { text: label }), indeterminate ? null : h("span", { class: "mono", text: `${Math.round(fraction * 100)}%` })),
                h(
                    "div",
                    {
                        class: "progress__track",
                        role: "progressbar",
                        "aria-label": label,
                        "aria-valuemin": 0,
                        "aria-valuemax": 100,
                        "aria-valuenow": indeterminate ? undefined : Math.round(fraction * 100),
                    },
                    h("span", { class: "progress__bar", style: indeterminate ? {} : { width: `${fraction * 100}%` } })
                )
            ),
            indeterminate
                ? h("p", { class: "panel-note", style: { marginTop: "8px" }, text: "Parsing, chunking and embedding on the server. Large PDFs can take a few minutes — keep this tab open." })
                : null
        );
    };

    await openDialog({
        title: "Upload documents",
        description: `Add PDFs to “${humanizeCollectionName(collection)}”. They'll be chunked, embedded and indexed for hybrid search.`,
        wide: true,
        dismissible: () => !busy,
        body: h("div", {}, dropzone, fileInput, list, chunking.el, status),
        actions: ({ close, form }) => {
            cancelBtn = h("button", {
                type: "button",
                class: "btn btn--ghost",
                text: "Cancel",
                onClick: () => {
                    if (busy) controller?.abort();
                    else close();
                },
            });
            submitBtn = h("button", { type: "submit", class: "btn btn--primary", disabled: true }, icon("upload"), h("span", { text: "Upload" }));

            form.addEventListener("submit", async (e) => {
                e.preventDefault();
                const toSend = sendable();
                if (!toSend.length || busy) return;

                busy = true;
                controller = new AbortController();
                dropzone.setAttribute("aria-disabled", "true");
                submitBtn.disabled = true;
                submitBtn.setAttribute("aria-busy", "true");
                cancelBtn.textContent = "Cancel upload";
                refresh();
                showProgress("Uploading…", 0);
                const chunkingCfg = chunking.getConfig();
                chunking.el.open = false;

                try {
                    const result = await api.uploadDocuments(collection, toSend, {
                        signal: controller.signal,
                        chunking: chunkingCfg,
                        onProgress: (f) => showProgress("Uploading…", f),
                        onUploaded: () => {
                            showProgress("Indexing documents…", null);
                            cancelBtn.disabled = true; // server is now embedding; cancelling won't stop it
                        },
                    });
                    const added = result?.new_files?.length ?? 0;
                    const skipped = toSend.length - added;
                    const chunks = result?.embedding?.embedded;
                    toast.success(
                        added ? `${pluralize(added, "document")} indexed` : "No new documents",
                        [
                            added ? `Ready to query in “${humanizeCollectionName(collection)}”.` : null,
                            added && chunks ? `${pluralize(chunks, "chunk")} · ${chunkingLabel(chunkingCfg)}.` : null,
                            skipped ? `${pluralize(skipped, "file")} skipped (already present).` : null,
                        ].filter(Boolean).join(" ")
                    );
                    busy = false;
                    close(true);
                    actions.refreshStats();
                } catch (err) {
                    busy = false;
                    submitBtn.removeAttribute("aria-busy");
                    cancelBtn.disabled = false;
                    cancelBtn.textContent = "Cancel";
                    dropzone.removeAttribute("aria-disabled");
                    status.hidden = true;
                    refresh();
                    if (!err.isAbort) toast.error("Upload failed", err.message);
                    actions.refreshStats();
                }
            });
            return [cancelBtn, submitBtn];
        },
    });
}
