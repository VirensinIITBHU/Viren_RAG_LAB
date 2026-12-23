"use client";

import { Menu as MenuIcon } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { requireUser } from "@/lib/auth";
import { parseRoute, type View } from "@/lib/route";
import { boot, checkHealth, loadWorkspace, open, syncRoute, toggleSidebar, useStore } from "@/lib/store";
import { ChatView } from "./chat/chat-view";
import { CommandBar } from "./command-bar";
import { EvalView } from "./eval/eval-view";
import { Panel } from "./panel/panel";
import { MapView } from "./scene/map-view";
import { Stage } from "./scene/stage";
import { newCollection, Sidebar } from "./sidebar";
import { Empty, Tabs } from "./ui/bits";
import { OverlayHost } from "./ui/overlays";

let booted = false;

export function Workspace() {
  const pathname = usePathname();
  const collections = useStore((s) => s.collections);
  const loadError = useStore((s) => s.loadError);
  const online = useStore((s) => s.online);
  const panelOpen = useStore((s) => s.panelOpen);
  const collapsed = useStore((s) => s.sidebarCollapsed);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const collection = useStore((s) => s.collection);
  const view = useStore((s) => s.view);

  useEffect(() => {
    if (booted) return; // React runs effects twice in development
    booted = true;
    void requireUser().then((user) => user && boot(user));
  }, []);
  useEffect(() => {
    const route = parseRoute(pathname);
    if (route) syncRoute(route);
  }, [pathname]);
  useEffect(() => {
    const timer = setInterval(() => document.visibilityState === "visible" && void checkHealth(), online ? 60_000 : 10_000);
    return () => clearInterval(timer);
  }, [online]);
  useShortcuts();

  if (!collections)
    return (
      <main className="message-page" aria-busy={!loadError}>
        {loadError ? (
          <>
            <h1>Can’t load your collections</h1>
            <p>{loadError}</p>
            <button className="button button-primary" onClick={() => void loadWorkspace()}>Try again</button>
          </>
        ) : <Starting waking={!online} />}
        <OverlayHost />
      </main>
    );

  return (
    <>
      <Stage />
      <div className="workspace" data-view={view} data-rail={collapsed || undefined} data-sidebar={sidebarOpen || undefined} data-panel={(panelOpen && collection) || undefined}>
        <Sidebar />
        <button className="scrim" aria-label="Close" tabIndex={-1} onClick={() => useStore.setState({ sidebarOpen: false, panelOpen: false })} />
        <main className="main">
          <div className="topbar">
            <button className="icon-button only-narrow" aria-label="Open sidebar" onClick={() => useStore.setState({ sidebarOpen: true })}><MenuIcon /></button>
            {collection && (
              <Tabs<View>
                label="View" value={view} onChange={(v) => open(v === "chat" ? { sessionId: useStore.getState().sessionId } : { view: v })}
                tabs={[{ id: "chat", label: "Chat" }, { id: "map", label: "Map" }, { id: "eval", label: "Evaluate" }]}
              />
            )}
          </div>
          {!online && <p className="offline" role="status">Can’t reach the backend. Trying again every 10 seconds.</p>}
          <AnimatePresence mode="wait" initial={false}>
            <motion.div key={`${collection}/${view}`} className="view" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: 0.1 } }} transition={{ duration: 0.2 }}>
              {!collection ? (
                <Empty title="Create your first collection" action={<button className="button button-primary" onClick={newCollection}>New collection</button>}>
                  A collection holds related PDFs. Questions are answered from the collection you have open.
                </Empty>
              ) : view === "eval" ? <EvalView collection={collection} /> : view === "map" ? <MapView /> : <ChatView />}
            </motion.div>
          </AnimatePresence>
        </main>
        <AnimatePresence>{panelOpen && collection && view !== "eval" && <Panel key="panel" />}</AnimatePresence>
      </div>
      <CommandBar />
      <OverlayHost />
    </>
  );
}

function Starting({ waking }: { waking: boolean }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 4000);
    return () => clearTimeout(timer);
  }, []);
  return <p role="status">{waking || slow ? "The server is waking up. This can take a minute." : "Loading…"}</p>;
}

function useShortcuts() {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && !e.shiftKey && key === "k") {
        e.preventDefault();
        useStore.setState((s) => ({ commandOpen: !s.commandOpen }));
        return;
      }
      if (useStore.getState().commandOpen) return;
      const typing = (e.target as HTMLElement).closest?.("input, textarea, select");
      if (e.key === "Escape") useStore.setState({ sidebarOpen: false, panelOpen: false });
      else if (mod && e.shiftKey && key === "o") open({});
      else if (mod && !e.shiftKey && key === "b") toggleSidebar();
      else if (mod && e.key === ".") useStore.setState((s) => ({ panelOpen: !s.panelOpen }));
      else if (e.key === "/" && !typing && !mod) document.getElementById("question")?.focus();
      else return;
      if (e.key !== "Escape") e.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
