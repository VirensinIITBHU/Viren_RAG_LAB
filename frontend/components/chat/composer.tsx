"use client";

import { Plus } from "lucide-react";
import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { modelLabel } from "@/lib/llm-settings";
import { PRESETS, sameRetrieval } from "@/lib/pipeline";
import { ask, useStore } from "@/lib/store";
import { ModelForm } from "../model-dialog";
import { RetrievalSettings } from "../panel/settings";
import { Popover } from "../ui/popover";
import { openUpload } from "../upload/upload-dialog";
import { SendButton } from "./send-button";

export function Composer({ disabled }: { disabled: boolean }) {
  const [text, setText] = useState("");
  const pending = useStore((s) => Boolean(s.pending));
  const loading = useStore((s) => s.history === "loading");
  const retrieval = useStore((s) => s.retrieval);
  const llm = useStore((s) => s.llm);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!disabled && window.matchMedia("(hover: hover)").matches) box.current?.focus({ preventScroll: true });
  }, [disabled]);
  const send = (e?: SyntheticEvent) => {
    e?.preventDefault();
    if (!text.trim() || pending || disabled || loading) return;
    void ask(text);
    setText("");
  };
  return (
    <form className="composer" onSubmit={send} onClick={(e) => e.target === e.currentTarget && box.current?.focus()}>
      <label htmlFor="question" className="sr-only">Question</label>
      <textarea
        id="question" ref={box} rows={1} maxLength={8000} value={text} disabled={disabled}
        placeholder={disabled ? "Upload a PDF to start asking" : "Ask your documents"}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) send(e);
        }}
      />
      <div className="composer-row">
        <button type="button" className="icon-button" aria-label="Upload PDFs" title="Upload PDFs" onClick={openUpload}><Plus /></button>
        <Popover label="Model" title="Change model" width={440} trigger={<span className="truncate">{modelLabel(llm)}</span>}>
          {(close) => (
            <ModelForm close={close}>
              {(body, footer, save) => (
                <form className="popover-form" noValidate onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); save(); }}>
                  <div className="popover-body">{body}</div><footer>{footer}</footer>
                </form>
              )}
            </ModelForm>
          )}
        </Popover>
        <Popover label="Retrieval" title="Change how passages are found" trigger={PRESETS.find((p) => sameRetrieval(retrieval, p.values))?.name ?? "Custom search"}>
          {() => <div className="popover-body"><RetrievalSettings /></div>}
        </Popover>
        <SendButton ready={!disabled && !loading && Boolean(text.trim())} />
      </div>
    </form>
  );
}
