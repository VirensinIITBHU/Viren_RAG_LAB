"use client";

import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

export interface Place { style: CSSProperties; origin: string }

/** Where to float something of this size next to a trigger, inside the window. */
export function placeBy(trigger: HTMLElement, width: number, height: number): Place {
  const r = trigger.getBoundingClientRect();
  const left = Math.max(12, Math.min(r.left, window.innerWidth - width - 12));
  const x = `${Math.round(r.left + r.width / 2 - left)}px`;
  const below = window.innerHeight - r.bottom;
  const up = below < height + 20 && r.top > below;
  return up
    ? { style: { left, bottom: window.innerHeight - r.top + 8, maxHeight: r.top - 20 }, origin: `${x} bottom` }
    : { style: { left, top: r.bottom + 8, maxHeight: below - 20 }, origin: `${x} top` };
}

/** Closes on a click elsewhere, but not in a dialog opened from inside. */
export function useDismiss(open: boolean, inside: RefObject<HTMLElement | null>[], close: () => void) {
  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest("dialog, .toasts") && !inside.some((r) => r.current?.contains(target))) close();
    };
    document.addEventListener("pointerdown", onPointer);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("resize", close);
    };
  });
}

export const POP = { initial: { opacity: 0, scale: 0.92 }, animate: { opacity: 1, scale: 1 }, exit: { opacity: 0, scale: 0.96, transition: { duration: 0.12 } } };

/** A button with a panel that grows out of it. */
export function Popover({ label, title, width = 340, className = "chip", trigger, children }: {
  label: string; title?: string; width?: number; className?: string; trigger: ReactNode; children: (close: () => void) => ReactNode;
}) {
  const [place, setPlace] = useState<Place | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = () => setPlace(null);
  useDismiss(Boolean(place), [button, panel], close);
  useEffect(() => {
    if (place) panel.current?.focus();
  }, [place]);
  return (
    <>
      <button ref={button} type="button" className={className} title={title} aria-label={title} aria-haspopup="dialog" aria-expanded={Boolean(place)} onClick={() => setPlace(place ? null : placeBy(button.current!, width, 460))}>{trigger}</button>
      {typeof document !== "undefined" && createPortal(
        <AnimatePresence>
          {place && (
            <motion.div
              ref={panel} role="dialog" aria-label={label} tabIndex={-1} className="popover" {...POP} style={{ ...place.style, width, transformOrigin: place.origin }}
              onKeyDown={(e) => {
                if (e.key !== "Escape") return;
                e.stopPropagation();
                close();
                button.current?.focus();
              }}
            >{children(close)}</motion.div>
          )}
        </AnimatePresence>, document.body)}
    </>
  );
}
