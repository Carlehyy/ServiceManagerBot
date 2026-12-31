// UI Stacks Pro · https://uistacks.dev/components/prompt-composer-docked · localized for this application
"use client";

import { useLayoutEffect, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { AnimatePresence, motion, useReducedMotion, useReducedMotionConfig } from "motion/react";
import { ArrowUp, ChevronsDownUp, ChevronsUpDown, Plus, Square, X } from "lucide-react";

// Controlled variant. The host owns the draft, attachments, and the result of submission.
export interface DockedAttachment {
  id: string;
  name: string;
  icon: ReactNode;
  removeLabel: string;
}
export interface PromptComposerDockedProps {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onValueChange: (text: string) => void;
  onSubmit: () => void;
  onStop: () => void;
  onAttach: () => void;
  onRemoveAttachment: (id: string) => void;
  attachments: DockedAttachment[];
  placeholder: string;
  maxLength: number;
  streaming: boolean;
  disabled: boolean;
  submitDisabled: boolean;
  size: "compact" | "default";
  tools: ReactNode;
  trailing: ReactNode;
}

const spring = { type: "spring", stiffness: 520, damping: 34 } as const;
const ring = "outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--background)]";

// A 1 px edge, masked to the border only.
// The beam runs ON the card's 1 px ring (just outside the edge); a look without strokes sets --beam-offset: 0px
// so it runs on the edge itself.
const EDGE_MASK = {
  WebkitMask: "linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0)",
  WebkitMaskComposite: "xor",
  maskComposite: "exclude",
} as const;

/** One light, with the active palette. Every stop eases to nothing, so it has no visible end. */
const light = (color: string, at: string) =>
  `radial-gradient(ellipse 38% 50% at ${at} 50%, ${[100, 78, 45, 18, 5, 0].map((a, i) => `color-mix(in srgb, ${color} ${a}%, transparent) ${i * 20}%`).join(", ")})`;
const LIGHT = `${light("var(--skin-mark)", "60%")}, ${light("var(--ring)", "42%")}`;

const noSubscribe = () => () => {};

/** Reduced motion, read only after hydration so the server and the first client render match. */
function useReduce() {
  const reducedByConfig = useReducedMotionConfig();
  const prefers = Boolean(useReducedMotion() || reducedByConfig);
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);
  return hydrated && prefers;
}


function Chip({ file, onRemove, reduce }: { file: DockedAttachment; onRemove?: () => void; reduce: boolean }) {
  return (
    <motion.li
      layout={!reduce}
      initial={{ opacity: 0, scale: reduce ? 1 : 0.92 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: reduce ? 1 : 0.92 }}
      transition={reduce ? { duration: 0.12 } : spring}
      className="relative inline-flex h-8 max-w-full items-center gap-1.5 rounded-full bg-card pl-2 pr-1 text-[13px] shadow-[var(--assistant-shadow-control)]"
    >
      <span className="grid size-5 shrink-0 place-items-center [&_svg]:size-4">{file.icon}</span>
      <span className="min-w-0 truncate text-foreground" title={file.name}>{file.name}</span>
      {onRemove && (
        <button type="button" onClick={onRemove} data-remove={file.id} aria-label={file.removeLabel} className={`grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground ${ring}`}>
          <X size={16} strokeWidth={1.5} />
        </button>
      )}
    </motion.li>
  );
}

export function PromptComposerDocked({
  inputRef: ref, value: text, onValueChange, placeholder, maxLength, attachments: tray,
  onRemoveAttachment, onAttach, streaming, onStop, onSubmit, tools, trailing,
  size, disabled, submitDisabled,
}: PromptComposerDockedProps) {
  const reduce = useReduce();
  const [focused, setFocused] = useState(false);
  const [expanded, expand] = useState(false);
  const [longDraft, setLongDraft] = useState(false);
  const canSend = !streaming && !disabled && !submitDisabled && !!text.trim();
  const compact = size === "compact";
  const beam = streaming ? "run" : focused && text.length > 0 ? "rest" : "off";
  const fit = (el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = "auto";
    const long = compact && el.scrollHeight > 72;
    setLongDraft(long);
    if (!long) expand(false);
    el.style.height = `${Math.min(el.scrollHeight, compact && !expanded ? 72 : 184)}px`;
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    fit(el);
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width !== el.clientWidth) {
        width = el.clientWidth;
        fit(el);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, compact, text, expanded]);

  const submit = () => { if (canSend) onSubmit(); };
  return (
    <div className="w-full">
      <div className={`rounded-[24px] transition-colors ${tray.length ? "bg-muted p-1 shadow-[var(--assistant-shadow-hairline)]" : ""}`}>
        {/* the tray: attachment chips above the input */}
        <AnimatePresence initial={false}>
          {tray.length > 0 && (
            <motion.div
              key="tray"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={reduce ? { duration: 0.12 } : spring}
              className="overflow-hidden"
            >
              <ul aria-label="本轮关联" className="flex gap-1.5 overflow-x-auto px-1 pb-1.5 pt-1 [scrollbar-width:none]">
                <AnimatePresence initial={false}>
                  {tray.map(file => (
                    <Chip key={file.id} file={file} reduce={reduce}
                      onRemove={disabled ? undefined : () => { onRemoveAttachment(file.id); ref.current?.focus(); }} />
                  ))}
                </AnimatePresence>
              </ul>
            </motion.div>
          )}
        </AnimatePresence>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
          className={`relative rounded-[20px] bg-card shadow-[var(--assistant-shadow-control)] ${compact ? "px-3 pb-2.5 pt-3" : "px-4 pb-3 pt-4"} ${
            focused ? "ring-2 ring-ring/50" : ""
          }`}>
          {/* the beam: a light on the 1 px stroke, shown while typing (still) or streaming (running) */}
          <span aria-hidden className="pointer-events-none absolute overflow-hidden p-px" style={{ ...EDGE_MASK, inset: "var(--beam-offset, -1px)", borderRadius: "calc(20px - var(--beam-offset, -1px))" }}>
            <style>{"@keyframes docked-lap{to{offset-distance:100%}}"}</style>
            <AnimatePresence>
              {beam === "rest" && (
                <motion.span
                  key="rest"
                  className="absolute inset-0"
                  style={{ background: "linear-gradient(100deg, var(--skin-mark) 0%, color-mix(in srgb, var(--ring) 70%, transparent) 16%, transparent 42%)" }}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 0.7 }}
                  exit={{ opacity: 0 }}
                />
              )}
              {beam === "run" && (
                <motion.span key="run" className="absolute inset-0" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
                  {reduce ? (
                    <span className="absolute inset-0" style={{ background: "linear-gradient(100deg, var(--skin-mark) 0%, color-mix(in srgb, var(--ring) 70%, transparent) 16%, transparent 42%)" }} />
                  ) : (
                    <span
                      className="absolute left-0 top-0"
                      style={{ width: 420, height: 150, background: LIGHT, offsetPath: "rect(0 100% 100% 0 round 21px)", animation: "docked-lap 3.6s linear infinite" }}
                    />
                  )}
                </motion.span>
              )}
            </AnimatePresence>
          </span>

          <textarea
            ref={ref}
            rows={1}
            value={text}
            maxLength={maxLength}
            readOnly={disabled}
            placeholder={placeholder}
            aria-label="消息"
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onChange={e => onValueChange(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229 && canSend) {
                e.preventDefault();
                submit();
              }
            }}
            className={`relative block w-full resize-none bg-transparent text-base leading-6 text-foreground outline-none placeholder:text-muted-foreground ${compact ? "sm:text-sm" : "min-h-12"}`}
          />
          <div className={`@container/bar relative flex flex-wrap items-center gap-1 ${compact ? "mt-1.5" : "mt-2"}`}>
              <motion.button
                type="button"
                onClick={onAttach}
                whileTap={reduce ? undefined : { scale: 0.94 }}
                aria-label="工作文件" title="工作文件"
                className={`grid size-8 shrink-0 place-items-center rounded-full text-foreground shadow-[inset_0_0_0_1px_var(--border)] transition-colors ${ring}`}
              >
                <Plus size={20} strokeWidth={1.5} />
              </motion.button>
            {tools}
            <div className="ml-auto flex shrink-0 items-center gap-2">
              {longDraft && <button type="button" aria-label={expanded ? "收起编辑" : "展开编辑"}
                aria-expanded={expanded} className={`grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-muted ${ring}`}
                onClick={() => { expand(!expanded); ref.current?.focus({ preventScroll: true }); }}>
                {expanded ? <ChevronsDownUp size={16}/> : <ChevronsUpDown size={16}/>}
              </button>}
              {trailing}
              <motion.button
                key="send"
                type={streaming ? "button" : "submit"}
                onClick={
                  streaming
                    ? (e) => {
                        // Stop re-renders as a submit button before the click ends; don't let it send the draft.
                        e.preventDefault();
                        onStop?.();
                        // With nothing to send it turns into a disabled Send, which drops focus; keep it in the text box.
                        if (!canSend && e.currentTarget === document.activeElement) ref.current?.focus();
                      }
                    : undefined
                }
                aria-label={streaming ? "停止" : "发送"}
                disabled={!streaming && !canSend}
                whileTap={reduce ? undefined : { scale: 0.94 }}
                className={`relative grid size-8 place-items-center overflow-hidden rounded-full bg-[image:var(--assistant-fill)] text-[var(--primary-foreground)] shadow-[var(--assistant-shadow-btn-primary)] transition-opacity disabled:bg-none disabled:text-muted-foreground disabled:shadow-[inset_0_0_0_1px_var(--border)] ${ring}`}
              >
                <AnimatePresence mode="popLayout" initial={false}>
                  {streaming ? (
                    <motion.span key="stop" initial={{ scale: reduce ? 1 : 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: reduce ? 1 : 0.4, opacity: 0 }} transition={spring}>
                      <Square size={12} strokeWidth={0} fill="currentColor" />
                    </motion.span>
                  ) : (
                    <motion.span key="send" initial={{ y: reduce ? 0 : 10, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: reduce ? 0 : -10, opacity: 0 }} transition={spring}>
                      <ArrowUp size={16} strokeWidth={1.75} />
                    </motion.span>
                  )}
                </AnimatePresence>
              </motion.button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
