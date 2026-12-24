"use client";

import { PanelLeft, Plus, SquarePen } from "lucide-react";
import Link from "next/link";
import { useId, useMemo, useState } from "react";
import { errorText } from "@/lib/api";
import { signOut } from "@/lib/auth";
import { getConfig } from "@/lib/config";
import { collectionSlug, collectionTitle, groupSessions } from "@/lib/format";
import { createCollection, deleteCollection, deleteSession, open, renameSession, toggleSidebar, useStore } from "@/lib/store";
import { currentTheme, setTheme, THEMES } from "@/lib/theme";
import type { Session } from "@/lib/types";
import { SearchButton } from "./command-bar";
import { Menu } from "./ui/bits";
import { confirmDialog, Dialog, openModal, promptDialog } from "./ui/overlays";
import { openUsageDialog } from "./usage-dialog";

export const newCollection = () => void openModal((close) => <CollectionDialog close={() => close()} />);

function CollectionDialog({ close }: { close: () => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const collections = useStore((s) => s.collections);
  const id = useId();
  const submit = async () => {
    const slug = collectionSlug(name);
    if (!/[a-z0-9]/.test(slug)) return setError("Use at least one letter or number.");
    if (collections?.some((c) => c.name === slug)) return setError("You already have a collection with this name.");
    setBusy(true);
    try {
      await createCollection(name.trim(), description.trim());
      close();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  return (
    <Dialog
      title="New collection" onClose={close} onSubmit={submit} locked={busy}
      footer={<>
        <button type="button" className="button" disabled={busy} onClick={close}>Cancel</button>
        <button type="submit" className="button button-primary" disabled={busy || !name.trim()}>Create collection</button>
      </>}
    >
      <div className="field">
        <label htmlFor={`${id}n`}>Name</label>
        <input id={`${id}n`} data-autofocus maxLength={60} value={name} onChange={(e) => { setName(e.target.value); setError(""); }} aria-invalid={Boolean(error)} />
        {error && <p className="error" role="alert">{error}</p>}
      </div>
      <div className="field">
        <label htmlFor={`${id}d`}>Description <span className="muted">(optional)</span></label>
        <input id={`${id}d`} maxLength={300} value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
    </Dialog>
  );
}

export function Sidebar() {
  const collections = useStore((s) => s.collections);
  const current = useStore((s) => s.collection);
  const sessions = useStore((s) => s.sessions);
  const groups = useMemo(() => groupSessions((sessions ?? []).filter((s) => s.collection_name === current)), [sessions, current]);

  const removeCollection = async (name: string) => {
    if (await confirmDialog({ title: `Delete ${collectionTitle(name)}?`, description: "Its documents, chats and test sets are deleted for good.", action: "Delete collection" }))
      await deleteCollection(name);
  };
  const drawer = useStore((s) => s.sidebarOpen);
  const rail = useStore((s) => s.sidebarCollapsed) && !drawer;
  return (
    <aside className="sidebar" aria-label="Collections and chats" data-rail={rail || undefined}>
      <div className="sidebar-top">
        <p className="wordmark" aria-hidden={rail}>VirenRAGLab</p>
        <button className="icon-button" aria-label={rail ? "Expand sidebar" : "Collapse sidebar"} title={`${rail ? "Expand" : "Collapse"} sidebar (Ctrl+B)`} aria-expanded={!rail} onClick={toggleSidebar}><PanelLeft /></button>
      </div>
      <SearchButton compact={rail} />
      {current && <button className="new-chat" title="New chat (Ctrl+Shift+O)" aria-label="New chat" onClick={() => open({})}><SquarePen /><span>New chat</span></button>}
      <nav inert={rail}>
        <div className="nav-head"><h2>Collections</h2><button className="icon-button" aria-label="New collection" title="New collection" onClick={newCollection}><Plus /></button></div>
        <ul>
          {collections?.map((c) => (
            <li key={c.id} className="nav-item">
              <button aria-current={c.name === current ? "page" : undefined} title={c.description || undefined} onClick={() => open({ collection: c.name })}>{collectionTitle(c.name)}</button>
              <Menu label={`Options for ${collectionTitle(c.name)}`} items={[{ label: "Delete", danger: true, onSelect: () => void removeCollection(c.name) }]} />
            </li>
          ))}
        </ul>
        {current && (
          <>
            <div className="nav-head"><h2>Chats</h2></div>
            {!groups.length && <p className="hint nav-empty">Chats in this collection show up here.</p>}
            {groups.map((g) => (
              <section key={g.label}>
                <h3>{g.label}</h3>
                <ul>{g.items.map((s) => <Chat key={s.id} session={s} />)}</ul>
              </section>
            ))}
          </>
        )}
      </nav>
      <Account />
    </aside>
  );
}

function Chat({ session }: { session: Session }) {
  const active = useStore((s) => s.sessionId === session.id);
  const rename = async () => {
    const title = await promptDialog({ title: "Rename chat", label: "Title", value: session.title, action: "Rename" });
    if (title && title !== session.title) await renameSession(session.id, title);
  };
  const remove = async () => {
    if (await confirmDialog({ title: "Delete this chat?", description: `“${session.title}” and its traces are deleted for good.`, action: "Delete chat" })) await deleteSession(session.id);
  };
  return (
    <li className="nav-item">
      <button aria-current={active ? "page" : undefined} title={session.title} onClick={() => open({ sessionId: session.id })}>{session.title}</button>
      <Menu label={`Options for ${session.title}`} items={[{ label: "Rename", onSelect: () => void rename() }, { label: "Delete", danger: true, onSelect: () => void remove() }]} />
    </li>
  );
}

function Account() {
  const user = useStore((s) => s.user);
  const [theme, setCurrent] = useState(currentTheme);
  const guest = Boolean(user?.is_anonymous);
  const leave = async () => {
    if (!guest || (await confirmDialog({
      title: "Leave the guest account?", description: "Without an email you can’t get back in, so its collections and chats are lost. Create an account first to keep them.", action: "Leave anyway",
    }))) await signOut();
  };
  return (
    <footer className="account">
      {guest && <p className="hint guest-note">You’re a guest. <Link className="link" href="/login?mode=upgrade">Create an account</Link> to keep your work.</p>}
      <Menu
        label="Account and settings" className="account-button"
        items={[
          { label: "Usage and cost", onSelect: openUsageDialog },
          ...THEMES.map((t) => ({ label: t.label, checked: theme === t.id, onSelect: () => { setTheme(t.id); setCurrent(t.id); } })),
          ...(getConfig().authDisabled ? [] : [{ label: "Log out", onSelect: () => void leave() }]),
        ]}
      ><span className="avatar" aria-hidden="true">{(guest ? "G" : (user?.email ?? "?")[0]).toUpperCase()}</span><span className="truncate">{guest ? "Guest" : user?.email}</span></Menu>
    </footer>
  );
}
