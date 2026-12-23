"use client";

import { X } from "lucide-react";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { create } from "zustand";

/* ---------------- Toasts ---------------- */

type Tone = "info" | "error";
interface Toast { id: number; text: string; tone: Tone }
interface OpenModal { id: number; render: (close: (value?: unknown) => void) => ReactNode; resolve: (value: unknown) => void }

const useOverlays = create<{ toasts: Toast[]; modals: OpenModal[] }>(() => ({ toasts: [], modals: [] }));
let nextId = 0;

const dropToast = (id: number) => useOverlays.setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));

export function toast(text: string, tone: Tone = "info") {
  const id = ++nextId;
  useOverlays.setState((s) => ({ toasts: [...s.toasts.filter((t) => t.text !== text).slice(-2), { id, text, tone }] }));
  setTimeout(() => dropToast(id), tone === "error" ? 9000 : 5000);
}

/* ---------------- Dialogs ---------------- */

/** Opens a dialog; resolves with the value given to `close`, or undefined if dismissed. */
export function openModal<R>(render: (close: (value?: R) => void) => ReactNode): Promise<R | undefined> {
  return new Promise((resolve) => {
    const modal = { id: ++nextId, render, resolve } as unknown as OpenModal;
    useOverlays.setState((s) => ({ modals: [...s.modals, modal] }));
  });
}
function closeModal(modal: OpenModal, value?: unknown) {
  useOverlays.setState((s) => ({ modals: s.modals.filter((m) => m !== modal) }));
  modal.resolve(value);
}

export function OverlayHost() {
  const { toasts, modals } = useOverlays();
  return (
    <>
      <AnimatePresence>{modals.map((m) => <motion.div key={m.id}>{m.render((value) => closeModal(m, value))}</motion.div>)}</AnimatePresence>
      {/* A popover sits in the top layer, so toasts show above open dialogs. */}
      <ToastRegion toasts={toasts} modals={modals.length} />
    </>
  );
}

function ToastRegion({ toasts, modals }: { toasts: Toast[]; modals: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const region = ref.current;
    if (!region?.showPopover) return;
    if (region.matches(":popover-open")) region.hidePopover();
    region.showPopover(); // again, to rise above a dialog that just opened
  }, [modals]);
  return (
    <div ref={ref} popover="manual" className="toasts" role="status" aria-live="polite">
      <AnimatePresence>{toasts.map((t) => (
        <motion.div key={t.id} layout="position" className={`toast toast-${t.tone}`} initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, transition: { duration: 0.12 } }}>
          <span>{t.text}</span>
          <button className="icon-button" aria-label="Dismiss" onClick={() => dropToast(t.id)}><X /></button>
        </motion.div>
      ))}</AnimatePresence>
    </div>
  );
}

interface DialogProps {
  title: string; description?: ReactNode; wide?: boolean; children?: ReactNode; footer?: ReactNode;
  onClose: () => void; onSubmit?: () => void;
  /** Stops Escape and the close button while something is running. */
  locked?: boolean;
}

/** Dialogs grow from wherever the person last pressed. */
let pressed = { x: 0, y: 0 };
if (typeof window !== "undefined") window.addEventListener("pointerdown", (e) => (pressed = { x: e.clientX, y: e.clientY }), true);

export function Dialog({ title, description, wide, children, footer, onClose, onSubmit, locked }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    if (dialog && pressed.x) dialog.style.transformOrigin = `${pressed.x - dialog.offsetLeft}px ${pressed.y - dialog.offsetTop}px`;
    dialog?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    return () => dialog?.close();
  }, []);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit?.();
  };
  // Give the page and the focus back as soon as closing starts; only the picture fades out.
  const present = useIsPresent();
  useLayoutEffect(() => {
    if (!present) ref.current?.close();
  }, [present]);
  return (
    <motion.dialog
      data-leaving={!present || undefined}
      initial={{ opacity: 0, scale: 0.94 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.12 } }}
      ref={ref} className={wide ? "dialog dialog-wide" : "dialog"} aria-labelledby={titleId}
      onCancel={(e) => {
        if (e.target !== e.currentTarget) return; // a file picker's cancel bubbles too
        e.preventDefault();
        if (!locked) onClose();
      }}
    >
      <form onSubmit={submit} noValidate>
        <header>
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="icon-button" aria-label="Close" disabled={locked} onClick={onClose}><X /></button>
        </header>
        <div className="dialog-body">
          {description && <p className="muted">{description}</p>}
          {children}
        </div>
        {footer && <footer>{footer}</footer>}
      </form>
    </motion.dialog>
  );
}

export const confirmDialog = (options: { title: string; description?: string; action: string }) =>
  openModal<boolean>((close) => (
    <Dialog
      title={options.title} description={options.description} onClose={() => close()} onSubmit={() => close(true)}
      footer={<>
        <button type="button" className="button" data-autofocus onClick={() => close()}>Cancel</button>
        <button type="submit" className="button button-danger">{options.action}</button>
      </>}
    />
  ));

function PromptDialog({ title, label, value = "", action, maxLength = 120, close }: {
  title: string; label: string; value?: string; action: string; maxLength?: number; close: (value?: string) => void;
}) {
  const [text, setText] = useState(value);
  const id = useId();
  return (
    <Dialog
      title={title} onClose={() => close()} onSubmit={() => text.trim() && close(text.trim())}
      footer={<>
        <button type="button" className="button" onClick={() => close()}>Cancel</button>
        <button type="submit" className="button button-primary" disabled={!text.trim()}>{action}</button>
      </>}
    >
      <div className="field">
        <label htmlFor={id}>{label}</label>
        <input id={id} data-autofocus value={text} maxLength={maxLength} onChange={(e) => setText(e.target.value)} onFocus={(e) => e.target.select()} />
      </div>
    </Dialog>
  );
}
export const promptDialog = (options: { title: string; label: string; value?: string; action: string; maxLength?: number }) =>
  openModal<string>((close) => <PromptDialog {...options} close={close} />);
