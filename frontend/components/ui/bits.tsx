"use client";

import { Ellipsis } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { placeBy, POP, useDismiss, type Place } from "./popover";

export interface MenuItem { label: string; danger?: boolean; checked?: boolean; onSelect: () => void }

export function Menu({ label, items, children, className = "icon-button" }: { label: string; items: MenuItem[]; children?: ReactNode; className?: string }) {
  const [place, setPlace] = useState<Place | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useDismiss(Boolean(place), [trigger, list], () => setPlace(null));
  useEffect(() => {
    if (place) list.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [place]);
  const toggle = () => setPlace(place ? null : placeBy(trigger.current!, 200, items.length * 36 + 12));
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" || e.key === "Tab") {
      e.stopPropagation();
      setPlace(null);
      trigger.current?.focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const buttons = Array.from(list.current!.querySelectorAll("button"));
      const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[(i + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length].focus();
    }
  };
  return (
    <>
      <button ref={trigger} type="button" className={className} aria-label={label} title={label} aria-haspopup="menu" aria-expanded={Boolean(place)} onClick={toggle}>
        {children ?? <Ellipsis />}
      </button>
      {typeof document !== "undefined" && createPortal(
        <AnimatePresence>
          {place && (
            <motion.div ref={list} role="menu" aria-label={label} className="menu" {...POP} style={{ ...place.style, transformOrigin: place.origin }} onKeyDown={onKeyDown}>
              {items.map((item) => (
                <button
                  key={item.label} type="button" className={item.danger ? "danger" : undefined}
                  role={item.checked === undefined ? "menuitem" : "menuitemradio"} aria-checked={item.checked}
                  onClick={() => {
                    setPlace(null);
                    trigger.current?.focus();
                    item.onSelect();
                  }}
                >{item.label}</button>
              ))}
            </motion.div>
          )}
        </AnimatePresence>, document.body)}
    </>
  );
}

export function Tabs<K extends string>({ label, value, tabs, onChange, panelId }: {
  label: string; value: K; tabs: { id: K; label: string; count?: number }[]; onChange: (id: K) => void; panelId?: string;
}) {
  const id = useId();
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const i = (tabs.findIndex((t) => t.id === value) + step + tabs.length) % tabs.length;
    onChange(tabs[i].id);
    (e.currentTarget.children[i] as HTMLElement).focus();
  };
  return (
    <div role="tablist" aria-label={label} className="tabs" onKeyDown={onKeyDown}>
      {tabs.map((t) => (
        <button key={t.id} type="button" role="tab" aria-selected={t.id === value} aria-controls={panelId} tabIndex={t.id === value ? 0 : -1} onClick={() => onChange(t.id)}>
          {t.id === value && <motion.span layoutId={id} className="tab-glider" />}
          <span className="tab-label">{t.label}{t.count !== undefined && " "}{t.count !== undefined && <span className="count">{t.count}</span>}</span>
        </button>
      ))}
    </div>
  );
}

export function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="section">
      <div className="section-head"><h3>{title}</h3>{aside}</div>
      {children}
    </section>
  );
}

export const Empty = ({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) => (
  <div className="empty"><h2>{title}</h2>{children && <p>{children}</p>}{action}</div>
);

export const Figures = ({ items }: { items: { label: string; value: ReactNode; note?: ReactNode; title?: string }[] }) => (
  <dl className="figures">
    {items.map((i) => <div key={i.label} title={i.title}><dt>{i.label}</dt><dd>{i.value}</dd>{i.note && <dd className="note">{i.note}</dd>}</div>)}
  </dl>
);

export function Progress({ label, value }: { label: string; value: number | null }) {
  const pct = value === null ? undefined : Math.round(value * 100);
  return (
    <div className="progress">
      <div><span>{label}</span>{pct !== undefined && <span>{pct}%</span>}</div>
      <progress aria-label={label} max={100} value={pct} />
    </div>
  );
}
