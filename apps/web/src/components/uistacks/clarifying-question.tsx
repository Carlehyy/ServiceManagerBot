// UI Stacks Pro · https://uistacks.dev/components/clarifying-question · localized for this application

"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { AnimatePresence, motion, useIsPresent, useReducedMotion, useReducedMotionConfig, type HTMLMotionProps } from "motion/react";
import { ArrowUp, Check, Clock, MessageSquare } from "lucide-react";

/* The default assistant mark, as in Message: one filled four-point star on a soft violet disc. */
function AiMark() {
  return (
    <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-full bg-muted text-primary">
      <svg width={14} height={14} viewBox="0 0 20 20" fill="currentColor" aria-hidden>
        <path d="M10 2.5c.66 4.33 3.17 6.84 7.5 7.5-4.33.66-6.84 3.17-7.5 7.5-.66-4.33-3.17-6.84-7.5-7.5 4.33-.66 6.84-3.17 7.5-7.5Z" />
      </svg>
    </span>
  );
}

export interface ClarifyingQuestionStep {
  label: string;
  /** Right-aligned, e.g. "9:40 AM". */
  time?: string;
  /** "done" shows a check. "waiting" shows a clock in full ink: the step that waits on the person. */
  status?: "done" | "waiting";
}

export interface ClarifyingQuestionOption {
  id: string;
  label: string;
  /** Muted text on the right, e.g. the ledger the answer books to. */
  meta?: string;
}

/** The answer: an option's id, or what the person typed as their own answer. */
export type ClarifyingAnswer = { optionId: string } | { text: string };

export interface ClarifyingQuestionProps {
  question: string;
  /** Numbered 1–9; the number keys pick them. */
  options: ClarifyingQuestionOption[];
  /** What the assistant did before it asked, one line each. */
  steps?: ClarifyingQuestionStep[];
  /** A line under the question with what it is about, e.g. the payout. */
  context?: ReactNode;
  /** A 16 px logo or glyph before the context. */
  contextIcon?: ReactNode;
  /** The assistant header: name and time, as in Message. */
  name?: string;
  time?: string;
  /** Replaces the sparkle next to the name. */
  avatar?: ReactNode;
  /** Show the "输入其他要求…" field for a free-text answer. */
  allowOther?: boolean;
  otherPlaceholder?: string;
  /** Under the options. Default: "Press 1–4 or type". */
  hint?: string;
  value?: ClarifyingAnswer | null;
  defaultValue?: ClarifyingAnswer | null;
  /** Called with the answer, and with null when Change opens the question again. */
  onValueChange?: (value: ClarifyingAnswer | null) => void;
  /** Under the chosen answer, e.g. "Booked $1,240.00 to Expense · 9:45 AM". */
  note?: ReactNode;
  className?: string;
}

const spring = { type: "spring", stiffness: 420, damping: 34 } as const;
const ease = [0.22, 1, 0.36, 1] as const;
const focusRing = "outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--background)]";

const noSubscribe = () => () => {};
/** The card comes in when it turns up later, in a chat for example. In a page that opens with it, it is simply there. */
const useArrived = () => useSyncExternalStore(noSubscribe, () => true, () => false);

/** Reduced motion, read only after hydration so the server and the first client render match. */
function useReduce() {
  const reducedByConfig = useReducedMotionConfig();
  const prefers = Boolean(useReducedMotion() || reducedByConfig);
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);
  return hydrated && prefers;
}

const keycap =
  "inline-grid h-5 min-w-5 shrink-0 place-items-center rounded-[8px] bg-card px-1 font-sans text-[12px] font-medium leading-4 text-muted-foreground shadow-[var(--assistant-shadow-hairline),inset_0_-1px_0_var(--border)]";

/** Follows the content's height with a spring. The 4 px of slack keeps focus rings clear of the clip. */
function AutoHeight({ children, reduce }: { children: ReactNode; reduce: boolean }) {
  const inner = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | "auto">("auto");
  useEffect(() => {
    const el = inner.current;
    if (!el) return;
    const observer = new ResizeObserver(() => el.offsetWidth && setHeight(el.offsetHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <motion.div className="-m-1 overflow-hidden" initial={false} animate={{ height }} transition={reduce ? { duration: 0 } : spring}>
      <div ref={inner} className="relative p-1">
        {children}
      </div>
    </motion.div>
  );
}

/** The question or its answer. On its way out no press and no key reaches it, so a quick Tab doesn't end on an option that is gone. */
function Part(props: HTMLMotionProps<"div">) {
  return <motion.div inert={!useIsPresent()} {...props} />;
}

export function ClarifyingQuestion({
  question,
  options,
  steps = [],
  context,
  contextIcon,
  name,
  time,
  avatar,
  allowOther = true,
  otherPlaceholder = "Type your own answer…",
  hint,
  value,
  defaultValue = null,
  onValueChange,
  note,
  className = "",
}: ClarifyingQuestionProps) {
  const reduce = useReduce();
  const arrived = useArrived();
  /** What the chosen answer looked like in the list eases into how it looks now. */
  const eases = arrived && !reduce;
  const uid = useId();
  const hintId = `${uid}-hint`;
  const [own, setOwn] = useState<ClarifyingAnswer | null>(defaultValue);
  const answer = value === undefined ? own : value;
  const [text, setText] = useState("");
  const [typing, setTyping] = useState(false);
  // The log streams in once; after a Change the question comes straight back.
  const [intro, setIntro] = useState(true);
  const root = useRef<HTMLElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const changeRef = useRef<HTMLButtonElement>(null);
  const pendingFocus = useRef<number | "field" | "change" | null>(null);

  const count = Math.min(options.length, 9);
  const answered = answer !== null;
  const chosenIndex = answer && "optionId" in answer ? options.findIndex((o) => o.id === answer.optionId) : -1;
  const chosen = chosenIndex >= 0 ? options[chosenIndex] : null;
  const chosenLabel = chosen ? chosen.label : answer && "text" in answer ? answer.text : "";

  const set = (next: ClarifyingAnswer | null) => {
    setIntro(false);
    if (value === undefined) setOwn(next);
    onValueChange?.(next);
  };
  const pick = (i: number) => {
    pendingFocus.current = "change";
    set({ optionId: options[i].id });
  };
  const send = () => {
    const t = text.trim();
    if (!t) return;
    pendingFocus.current = "change";
    set({ text: t });
  };
  // The second half of a double press doesn't answer twice when the app takes its time.
  const pressed = useRef({ on: "", at: -Infinity });
  const twice = (on: string, e: MouseEvent) => {
    const again = Boolean(e.detail) && pressed.current.on === on && e.timeStamp - pressed.current.at < 500;
    if (!again) pressed.current = { on, at: e.timeStamp };
    return again;
  };
  const reopen = () => {
    pendingFocus.current = chosenIndex >= 0 ? chosenIndex : "field";
    set(null);
  };

  // Keyboard focus follows the swap: to Change once answered, back to the answer after Change. Someone who went on in the
  // meantime isn't called back.
  useEffect(() => {
    const target = pendingFocus.current;
    if (target === null) return;
    pendingFocus.current = null;
    const at = document.activeElement;
    if (at !== document.body && !root.current?.contains(at)) return;
    if (target === "change") changeRef.current?.focus({ preventScroll: true });
    else if (target === "field") inputRef.current?.focus({ preventScroll: true });
    else optionRefs.current[target]?.focus({ preventScroll: true });
  }, [answered]);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    // Enter doesn't repeat while it is held: the focus goes from the answer to Change, which would open the question again.
    if (e.repeat && e.key === "Enter") return e.preventDefault();
    if (answered || e.metaKey || e.ctrlKey || e.altKey || e.target === inputRef.current) return;
    const n = Number(e.key);
    if (Number.isInteger(n) && n >= 1 && n <= count) {
      e.preventDefault();
      if (!e.repeat) pick(n - 1);
      return;
    }
    const items = [...optionRefs.current.slice(0, options.length), allowOther ? inputRef.current : null].filter((el): el is HTMLButtonElement | HTMLInputElement => el !== null);
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const go = (i: number) => {
      e.preventDefault();
      items[Math.max(0, Math.min(items.length - 1, i))]?.focus();
    };
    if (e.key === "ArrowDown") go(at + 1);
    else if (e.key === "ArrowUp") go(at <= 0 ? 0 : at - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(items.length - 1);
    // Typing anywhere in the question starts a free-text answer; the key lands in the field.
    else if (allowOther && e.key.length === 1 && e.key !== " ") inputRef.current?.focus();
  };

  const rise = (i: number) =>
    intro && !reduce ? { initial: { opacity: 0, y: 4 }, animate: { opacity: 1, y: 0 }, transition: { ...spring, delay: 0.05 * i } } : { transition: spring };
  const idleHint = hint ?? `Press 1–${count}${allowOther ? " or type" : ""}`;
  const showTypingHint = allowOther && (typing || text.length > 0);

  return (
    <motion.section
      ref={root}
      aria-label={question}
      onKeyDown={onKeyDown}
      initial={arrived && (reduce ? { opacity: 0 } : { opacity: 0, y: 8 })}
      animate={{ opacity: 1, y: 0 }}
      transition={spring}
      className={`flex w-full max-w-[560px] flex-col gap-3 ${className}`}
    >
      <div className="flex items-center gap-2.5">
        {avatar ?? <AiMark />}
        {name && <span className="text-[15px] font-medium text-foreground">{name}</span>}
        {time && <span className="text-[13px] text-muted-foreground">{time}</span>}
      </div>

      <AutoHeight reduce={reduce}>
        {/* The leaving panel fades out fast and the arriving text waits for it, so two layers of text never overlap;
            the chosen answer morphs between the two through its layoutId. */}
        <AnimatePresence mode="popLayout" initial={false}>
          {answered ? (
            <Part key="answered" className="flex flex-col gap-3" initial={false} exit={{ opacity: 0, transition: { duration: 0.08 } }}>
              <motion.p initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.15, delay: 0.1 }} className="text-[13px] leading-5 text-muted-foreground">
                {question}
              </motion.p>
              <motion.div
                layoutId={reduce || !chosen ? undefined : `${uid}-option-${chosen.id}`}
                // No crossfade with the leaving option: the dark pill stays fully opaque while it morphs.
                layoutCrossfade={false}
                transition={spring}
                // It darkens on its way instead of being dark at once.
                className={`flex items-center gap-2.5 rounded-[12px] bg-[var(--primary)] py-2 pl-2 pr-3 ${eases ? "transition-colors duration-150 starting:bg-muted" : ""}`}
              >
                <span className="grid size-5 shrink-0 place-items-center text-[var(--primary-foreground)] [&>*]:col-start-1 [&>*]:row-start-1">
                  {/* Its number goes before the check mark comes. */}
                  {chosenIndex >= 0 && chosenIndex < 9 && <kbd aria-hidden className={`${keycap} opacity-0 ${eases ? "transition-opacity duration-100 starting:opacity-100" : ""}`}>{chosenIndex + 1}</kbd>}
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden className="size-4">
                    <motion.path d="M3.5 8.5 6.5 11.5 12.5 5" initial={reduce ? false : { pathLength: 0, opacity: 0 }} animate={{ pathLength: 1, opacity: 1 }} transition={{ duration: 0.3, ease, delay: 0.15, opacity: { duration: 0.01, delay: 0.15 } }} />
                  </svg>
                </span>
                <span className={`min-w-0 flex-1 truncate text-[13px] font-medium leading-5 text-[var(--primary-foreground)] ${eases ? "transition-colors duration-150 starting:text-foreground" : ""}`}>{chosenLabel}</span>
                {chosen?.meta && <span className={`shrink-0 text-[12px] leading-4 text-[color:color-mix(in_srgb,var(--primary-foreground)_64%,transparent)] ${eases ? "transition-colors duration-150 starting:text-muted-foreground" : ""}`}>{chosen.meta}</span>}
              </motion.div>
              <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.15, delay: 0.16 }} className="flex min-h-6 items-center gap-2">
                <p className="min-w-0 flex-1 text-[12px] leading-4 text-muted-foreground">{note}</p>
                <button
                  ref={changeRef}
                  type="button"
                  onClick={reopen}
                  className={`shrink-0 rounded-[6px] text-[13px] font-medium leading-5 text-foreground underline-offset-2 hover:underline ${focusRing}`}
                >
                  重新选择
                </button>
              </motion.div>
            </Part>
          ) : (
            <Part
              key="asking"
              className="flex flex-col gap-3"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0, transition: { duration: 0.08 } }}
              transition={{ duration: 0.15, delay: 0.06 }}
            >
              {steps.length > 0 && (
                <ol aria-label="执行步骤" className="flex flex-col gap-1">
                  {steps.map((s, i) => {
                    const waiting = s.status === "waiting";
                    return (
                      <motion.li key={i} {...rise(i)} className="flex items-center gap-2">
                        {waiting ? (
                          <Clock aria-hidden size={16} strokeWidth={1.5} className="shrink-0 text-foreground" />
                        ) : (
                          <Check aria-hidden size={16} strokeWidth={1.5} className="shrink-0 text-muted-foreground" />
                        )}
                        <span className={`min-w-0 flex-1 text-[13px] leading-5 ${waiting ? "text-foreground" : "text-muted-foreground"}`}>{s.label}</span>
                        {s.time && <span className="shrink-0 text-[12px] leading-4 text-muted-foreground tabular-nums">{s.time}</span>}
                      </motion.li>
                    );
                  })}
                </ol>
              )}

              <motion.div {...rise(steps.length)} className="flex flex-col gap-1">
                <p className="text-[15px] font-medium leading-[22px] tracking-[-0.009em] text-foreground">{question}</p>
                {context && (
                  <p className="flex items-start gap-1.5 text-[12px] leading-4 text-muted-foreground">
                    {contextIcon && <span className="grid size-4 shrink-0 place-items-center overflow-hidden rounded-[4px]">{contextIcon}</span>}
                    <span className="min-w-0 text-pretty">{context}</span>
                  </p>
                )}
              </motion.div>

              <div role="group" aria-label="可选项" className="flex flex-col gap-1.5">
                {options.map((o, i) => (
                  <motion.button
                    key={o.id}
                    ref={(el) => {
                      optionRefs.current[i] = el;
                    }}
                    type="button"
                    layoutId={reduce ? undefined : `${uid}-option-${o.id}`}
                    {...rise(steps.length + 1 + i)}
                    whileTap={reduce ? undefined : { scale: 0.99 }}
                    aria-keyshortcuts={i < 9 ? String(i + 1) : undefined}
                    aria-describedby={hintId}
                    onClick={(e) => twice(o.id, e) || pick(i)}
                    className={`flex w-full items-center gap-2.5 rounded-[12px] bg-muted py-2 pl-2 pr-3 text-left transition-colors duration-150 hover:bg-muted ${focusRing}`}
                  >
                    <span className="grid size-5 shrink-0 place-items-center">{i < 9 && <kbd aria-hidden className={keycap}>{i + 1}</kbd>}</span>
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium leading-5 text-foreground">{o.label}</span>
                    {o.meta && <span className="shrink-0 text-[12px] leading-4 text-muted-foreground">{o.meta}</span>}
                  </motion.button>
                ))}
              </div>

              {allowOther && (
                <motion.div
                  {...rise(steps.length + 1 + options.length)}
                  className="flex items-center gap-2 rounded-[12px] bg-card py-1.5 pl-3 pr-1.5 shadow-[var(--assistant-shadow-control)] has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-[var(--ring)] has-[input:focus-visible]:ring-offset-2 has-[input:focus-visible]:ring-offset-[var(--background)]"
                >
                  <MessageSquare aria-hidden size={16} strokeWidth={1.5} className="shrink-0 text-muted-foreground" />
                  <input
                    ref={inputRef}
                    value={text}
                    maxLength={4096}
                    onChange={(e) => setText(e.target.value)}
                    onFocus={() => setTyping(true)}
                    onBlur={() => setTyping(false)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        if (!e.repeat) send();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        setText("");
                        optionRefs.current[0]?.focus();
                      }
                    }}
                    placeholder={otherPlaceholder}
                    aria-label={otherPlaceholder.replace(/…$/, "")}
                    aria-describedby={hintId}
                    className="h-[30px] w-full min-w-0 flex-1 bg-transparent text-[13px] leading-5 text-foreground outline-none placeholder:text-muted-foreground"
                  />
                  <motion.button
                    type="button"
                    aria-label="填入草稿"
                    disabled={!text.trim()}
                    onClick={(e) => twice("send", e) || send()}
                    whileTap={reduce ? undefined : { scale: 0.92 }}
                    className={`grid size-[30px] shrink-0 place-items-center rounded-full bg-[image:var(--assistant-fill)] text-[var(--primary-foreground)] shadow-[var(--assistant-shadow-btn-primary)] transition-opacity duration-150 disabled:bg-none disabled:text-muted-foreground disabled:shadow-[inset_0_0_0_1px_var(--border)] ${focusRing}`}
                  >
                    <ArrowUp size={20} strokeWidth={1.5} />
                  </motion.button>
                </motion.div>
              )}

              <AnimatePresence mode="wait" initial={false}>
                <motion.p
                  key={showTypingHint ? "typing" : "idle"}
                  id={hintId}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.12 }}
                  className="text-[12px] leading-4 text-muted-foreground"
                >
                  {showTypingHint ? "Enter 填入草稿 · Esc 返回选项" : idleHint}
                </motion.p>
              </AnimatePresence>
            </Part>
          )}
        </AnimatePresence>
      </AutoHeight>

      <p className="sr-only" aria-live="polite">
        {answered ? `已选择 ${chosenLabel}` : ""}
      </p>
    </motion.section>
  );
}
