/** Sidebar: collections list + chat sessions grouped by date. */
import { store } from "../store.js";
import { h, icon, render } from "../ui/dom.js";
import { openMenu } from "../ui/menu.js";
import { confirmDialog, promptDialog } from "../ui/dialog.js";
import { groupSessionsByDate, humanizeCollectionName } from "../ui/format.js";
import * as actions from "../actions.js";
import { shell } from "./shell.js";

const collectionList = document.getElementById("collection-list");
const sessionList = document.getElementById("session-list");

function skeleton(rows) {
    return h(
        "div",
        { class: "skeleton-nav", "aria-hidden": "true" },
        Array.from({ length: rows }, (_, i) => h("span", { class: "skeleton skeleton--line", style: { width: `${85 - i * 12}%` } }))
    );
}

function navItem({ label, iconName, current, onSelect, menuItems, menuLabel }) {
    const trigger = h(
        "button",
        {
            type: "button",
            class: "icon-btn icon-btn--sm nav-item__menu",
            "aria-label": menuLabel,
            "aria-haspopup": "menu",
            "aria-expanded": "false",
            onClick: (e) => {
                e.stopPropagation();
                openMenu(trigger, menuItems);
            },
        },
        icon("more")
    );
    return h(
        "li",
        { class: "nav-item", "aria-current": current ? "true" : "false" },
        h(
            "button",
            { type: "button", class: "nav-item__link", title: label, onClick: onSelect },
            icon(iconName),
            h("span", { class: "nav-item__label", text: label })
        ),
        trigger
    );
}

/** Lists slide in once, when the first real data arrives, not on every re-render. */
let introPlayed = false;
function playIntro() {
    if (introPlayed) return;
    introPlayed = true;
    const sidebar = document.getElementById("sidebar");
    sidebar.classList.add("sidebar--intro");
    setTimeout(() => sidebar.classList.remove("sidebar--intro"), 1200);
}

/* ----------------------------- Collections ------------------------------ */

function renderCollections() {
    const { collections, collectionsError, currentCollection } = store.get();
    collectionList.setAttribute("aria-busy", String(collections === null && !collectionsError));

    if (collections === null) {
        render(collectionList, collectionsError ? h("li", { class: "nav-empty", text: "Couldn't load collections." }) : skeleton(3));
        return;
    }
    if (!collections.length) {
        render(collectionList, h("li", { class: "nav-empty", text: "No collections yet." }));
        return;
    }

    playIntro();
    render(
        collectionList,
        collections.map((c) =>
            navItem({
                label: humanizeCollectionName(c.name),
                iconName: "database",
                current: c.name === currentCollection,
                menuLabel: `Actions for collection ${c.name}`,
                onSelect: () => {
                    actions.selectCollection(c.name);
                    shell.closeSidebar();
                },
                menuItems: [
                    {
                        label: "Delete collection",
                        icon: "trash",
                        danger: true,
                        onSelect: async () => {
                            const ok = await confirmDialog({
                                title: `Delete “${humanizeCollectionName(c.name)}”?`,
                                description:
                                    "This permanently removes its PDFs, vector index and every chat in it. This cannot be undone.",
                                confirmLabel: "Delete collection",
                                danger: true,
                            });
                            if (ok) await actions.deleteCollection(c.name);
                        },
                    },
                ],
            })
        )
    );
}

/* ------------------------------- Sessions ------------------------------- */

function renderSessions() {
    const { sessions, currentCollection, currentSessionId, collections, collectionsError } = store.get();
    sessionList.setAttribute("aria-busy", String(sessions === null && !collectionsError));

    if (collections === null && collectionsError) {
        render(sessionList, h("p", { class: "nav-empty", text: "Chats will appear once the backend is reachable." }));
        return;
    }

    if (sessions === null || collections === null) {
        render(sessionList, skeleton(5));
        return;
    }
    const mine = sessions.filter((s) => s.collection_name === currentCollection);
    if (!currentCollection) {
        render(sessionList, h("p", { class: "nav-empty", text: "Select a collection to see its chats." }));
        return;
    }
    if (!mine.length) {
        render(sessionList, h("p", { class: "nav-empty", text: "No chats yet. Ask a question to start one." }));
        return;
    }

    render(
        sessionList,
        groupSessionsByDate(mine).map((group) =>
            h(
                "section",
                { class: "session-group", "aria-label": group.label },
                h("h3", { class: "session-group__label", text: group.label }),
                h(
                    "ul",
                    { class: "nav-list", role: "list" },
                    group.items.map((s) => {
                        const title = s.title || `Chat ${s.id}`;
                        return navItem({
                            label: title,
                            iconName: "message",
                            current: s.id === currentSessionId,
                            menuLabel: `Actions for chat ${title}`,
                            onSelect: () => {
                                actions.selectSession(s.id);
                                shell.closeSidebar();
                            },
                            menuItems: [
                                {
                                    label: "Rename",
                                    icon: "pencil",
                                    onSelect: async () => {
                                        const next = await promptDialog({
                                            title: "Rename chat",
                                            label: "Chat name",
                                            value: title,
                                            maxLength: 120,
                                        });
                                        if (next && next !== title) await actions.renameSession(s.id, next);
                                    },
                                },
                                {
                                    label: "Delete",
                                    icon: "trash",
                                    danger: true,
                                    onSelect: async () => {
                                        const ok = await confirmDialog({
                                            title: "Delete this chat?",
                                            description: `“${title}” and its messages will be permanently deleted.`,
                                            confirmLabel: "Delete",
                                            danger: true,
                                        });
                                        if (ok) await actions.deleteSession(s.id);
                                    },
                                },
                            ],
                        });
                    })
                )
            )
        )
    );
}

export function initSidebar() {
    store.watch([(s) => s.collections, (s) => s.collectionsError, (s) => s.currentCollection], renderCollections);
    store.watch([(s) => s.sessions, (s) => s.collections, (s) => s.collectionsError, (s) => s.currentCollection, (s) => s.currentSessionId], renderSessions);
    renderCollections();
    renderSessions();
}
