"use client";

import { Search } from "lucide-react";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { searchCommands, type Command } from "@/lib/command";
import { collectionTitle, documentTitle } from "@/lib/format";
import { ask, open, toggleSidebar, useStore } from "@/lib/store";
import { setTheme, THEMES } from "@/lib/theme";
import { openModelDialog } from "./model-dialog";
import { openChunks } from "./panel/chunk-browser";
import { newCollection } from "./sidebar";
import { FADE } from "./ui/motion";
import { openUpload } from "./upload/upload-dialog";
import { openUsageDialog } from "./usage-dialog";

export const setCommandOpen = (commandOpen: boolean) => useStore.setState({ commandOpen });

/** The sidebar's search button. It and the bar are one element to the eye: it grows into the bar and back. */
export function SearchButton({ compact }: { compact: boolean }) {
  const isOpen = useStore((s) => s.commandOpen);
  return (
    <div className="search-slot">
      {!isOpen && (
        <motion.button layoutId="search" type="button" className="search-button" aria-label="Search" title="Search (Ctrl+K)" onClick={() => setCommandOpen(true)} style={{ borderRadius: 10 }}>
          <motion.span layout="position"><Search /></motion.span>
          {!compact && <><motion.span layout="position" className="grow">Search</motion.span><kbd>Ctrl K</kbd></>}
        </motion.button>
      )}
    </div>
  );
}

export function CommandBar() {
  const isOpen = useStore((s) => s.commandOpen);
  return <AnimatePresence>{isOpen && <Bar key="bar" />}</AnimatePresence>;
}

function useCommands(query: string): Command[] {
  const collections = useStore((s) => s.collections);
  const sessions = useStore((s) => s.sessions);
  const collection = useStore((s) => s.collection);
  const documents = useStore((s) => s.stats?.document_list);
  return useMemo(() => {
    const list: Command[] = [];
    const add = (group: string, label: string, run: () => void, more: Partial<Command> = {}) => list.push({ id: `${group}/${label}/${list.length}`, group, label, run, ...more });
    if (collection) {
      add("Actions", "New chat", () => open({}), { hint: "Ctrl Shift O" });
      add("Actions", "Upload PDFs", openUpload, { keywords: "add documents files" });
      add("Actions", "Open map", () => open({ view: "map" }), { keywords: "3d embeddings points" });
      add("Actions", "Open evaluation", () => open({ view: "eval" }), { keywords: "test sets runs" });
      add("Actions", "Change model", openModelDialog, { keywords: "api key groq openrouter" });
    }
    add("Actions", "New collection", newCollection);
    add("Actions", "Usage and cost", openUsageDialog, { keywords: "tokens spend" });
    add("Actions", "Toggle sidebar", toggleSidebar, { hint: "Ctrl B" });
    for (const t of THEMES) add("Actions", `Theme: ${t.label.toLowerCase()}`, () => setTheme(t.id), { keywords: "switch appearance colour" });
    for (const s of sessions ?? []) add("Chats", s.title, () => open({ collection: s.collection_name, sessionId: s.id }), { hint: s.collection_name === collection ? undefined : collectionTitle(s.collection_name) });
    for (const c of collections ?? []) if (c.name !== collection) add("Collections", collectionTitle(c.name), () => open({ collection: c.name }));
    if (query.trim()) for (const d of documents ?? []) add("Documents", documentTitle(d), () => openChunks(collection!, d), { keywords: d });
    return list;
  }, [collections, sessions, collection, documents, query]);
}

function Bar() {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const commands = useCommands(query);
  const canAsk = useStore((s) => Boolean(s.collection && s.stats?.documents && !s.pending));
  const groups = useMemo(() => {
    const found = searchCommands(commands, query, query.trim() ? 6 : 5);
    const text = query.trim();
    if (text.length > 2 && canAsk) found.push({ label: "Ask", best: 0, items: [{ id: "ask", group: "Ask", label: text, hint: "Ask the documents", run: () => { open({}); void ask(text); } }] });
    return found;
  }, [commands, query, canAsk]);
  const flat = groups.flatMap((g) => g.items);
  const active = flat[Math.min(index, flat.length - 1)];

  // Focus moves in on opening and back as soon as closing starts, so no keystroke is lost.
  const present = useIsPresent();
  const before = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (present) {
      before.current = document.activeElement as HTMLElement | null;
      input.current?.focus();
    } else if (document.activeElement === input.current && before.current?.isConnected) before.current.focus({ preventScroll: true });
  }, [present]);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active?.id]);

  const run = (c: Command | undefined) => {
    if (!c) return;
    setCommandOpen(false);
    c.run();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") setCommandOpen(false);
    else if (e.key === "ArrowDown") setIndex((Math.min(index, flat.length - 1) + 1) % (flat.length || 1));
    else if (e.key === "ArrowUp") setIndex((Math.min(index, flat.length - 1) - 1 + flat.length) % (flat.length || 1));
    else if (e.key === "Enter" && !e.nativeEvent.isComposing) run(active);
    else if (e.key !== "Tab") return; // focus stays in the field; the arrows move the choice
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <div className="command-layer" inert={!present} onKeyDown={onKeyDown}>
      <motion.div className="command-scrim" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={FADE} onClick={() => setCommandOpen(false)} />
      <motion.div layoutId="search" className="command" role="dialog" aria-modal="true" aria-label="Search" style={{ borderRadius: 16 }}>
        <motion.div layout="position" className="command-field">
          <Search />
          <input
            ref={input} role="combobox" aria-expanded="true" aria-controls="command-list" aria-activedescendant={active ? `c-${active.id}` : undefined} aria-label="Search chats, documents and actions"
            placeholder="Search chats, documents and actions" value={query} onChange={(e) => { setQuery(e.target.value); setIndex(0); }}
          />
        </motion.div>
        <motion.div layout="position" id="command-list" role="listbox" aria-label="Results" className="command-list" ref={list} initial={{ opacity: 0 }} animate={{ opacity: 1, transition: { delay: 0.08 } }}>
          {groups.map((g) => (
            <div key={g.label} role="group" aria-label={g.label}>
              <h3>{g.label}</h3>
              {g.items.map((c) => (
                <div key={c.id} id={`c-${c.id}`} role="option" aria-selected={c === active} onPointerMove={() => c !== active && setIndex(flat.indexOf(c))} onClick={() => run(c)}>
                  {c === active && <motion.span layoutId="command-active" className="command-active" transition={{ duration: 0.12 }} />}
                  <span className="truncate">{c.label}</span>{c.hint && <span className="hint">{c.hint}</span>}
                </div>
              ))}
            </div>
          ))}
          {!flat.length && <p className="hint">Nothing matches “{query}”.</p>}
        </motion.div>
      </motion.div>
    </div>
  );
}
