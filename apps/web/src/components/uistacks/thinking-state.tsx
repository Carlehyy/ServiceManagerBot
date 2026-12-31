// UI Stacks Pro · https://uistacks.dev/components/thinking-state · localized for this application
"use client";

import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { AnimatePresence, motion, useIsPresent, useReducedMotion, useReducedMotionConfig } from "motion/react";
import { ChevronDown, CircleCheck } from "lucide-react";

const noSubscribe = () => () => {};
/** Reduced motion, read only after hydration so the server and the first client render match. */
function useReduce() {
  const reducedByConfig = useReducedMotionConfig();
  const prefers = Boolean(useReducedMotion() || reducedByConfig);
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);
  return hydrated && prefers;
}

/* The AI loader ("Glyph · AI"): a 5 × 5 dot grid whose lit pattern cycles diamond, X, ring and plus around a lit core. */
const AI_DOTS = [1.5, 5.75, 10, 14.25, 18.5];
const AI_GROUPS: [number, number][][] = [
  [[0, 2], [1, 1], [1, 3], [2, 0], [2, 4], [3, 1], [3, 3], [4, 2]],
  [[0, 0], [1, 1], [3, 3], [4, 4], [0, 4], [1, 3], [3, 1], [4, 0]],
  [[1, 1], [1, 2], [1, 3], [2, 1], [2, 3], [3, 1], [3, 2], [3, 3]],
  [[0, 2], [1, 2], [3, 2], [4, 2], [2, 0], [2, 1], [2, 3], [2, 4]],
];
// 800 ms a cycle: each group holds 140 ms, then crossfades into the next over 60 ms. Plain CSS keyframes, so the loop
// runs wherever the loader mounts (a parent AnimatePresence with initial={false} kept the Motion version on frame one).
const AI_KEYFRAMES =
  "@keyframes ai-loader-0{0%,17.5%{opacity:1}25%,92.5%{opacity:0}100%{opacity:1}}@keyframes ai-loader-1{0%,17.5%{opacity:0}25%,42.5%{opacity:1}50%,100%{opacity:0}}@keyframes ai-loader-2{0%,42.5%{opacity:0}50%,67.5%{opacity:1}75%,100%{opacity:0}}@keyframes ai-loader-3{0%,67.5%{opacity:0}75%,92.5%{opacity:1}100%{opacity:0}}";
function AiLoader({ reduce, size = 16 }: { reduce: boolean; size?: number }) {
  const gid = `${useId().replace(/[^\w-]/g, "")}-ai`;
  return (
    <>
      {!reduce && <style href="ai-loader" precedence="default">{AI_KEYFRAMES}</style>}
      <svg aria-hidden width={size} height={size} viewBox="0 0 20 20" className="shrink-0">
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="20" y2="20" gradientUnits="userSpaceOnUse">
            <stop stopColor="var(--primary)" />
            <stop offset="1" stopColor="var(--ring)" />
          </linearGradient>
        </defs>
        <g fill="currentColor" className="opacity-[0.12] dark:opacity-10">
          {AI_DOTS.flatMap((y) => AI_DOTS.map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r={1.5} />))}
        </g>
        {AI_GROUPS.map((g, i) => (
          <g key={i} fill={`url(#${gid})`} opacity={i ? 0 : 1} style={reduce ? undefined : { animation: `ai-loader-${i} 0.8s linear infinite` }}>
            {g.map(([r, c]) => (
              <circle key={`${r}-${c}`} cx={AI_DOTS[c]} cy={AI_DOTS[r]} r={1.5} />
            ))}
          </g>
        ))}
        <circle cx={10} cy={10} r={1.5} fill={`url(#${gid})`} />
      </svg>
    </>
  );
}

/** The card's own timing, for what makes room and what glides. */
const glide = { duration: 0.24, ease: [0.4, 0, 0.1, 1] as const };

/** Two things that take turns: the old one is gone before the new one can be read, and it takes no press on its way out. */
const comes = (reduce: boolean) => ({ opacity: 1, pointerEvents: "auto" as const, transition: reduce ? { duration: 0 } : { duration: 0.16, delay: 0.08 } });
const goes = (reduce: boolean) => ({ opacity: 0, pointerEvents: "none" as const, transition: { duration: reduce ? 0 : 0.1 } });

/** Words that take turns. The old ones step out of the layout in the same moment, so the clock and the chevron can glide. */
function Words({ reduce, children }: { reduce: boolean; children: ReactNode }) {
  const here = useIsPresent();
  return (
    <motion.span className={`flex items-center gap-2 ${here ? "" : "absolute whitespace-nowrap"}`} initial={{ opacity: 0 }} animate={comes(reduce)} exit={goes(reduce)}>
      {children}
    </motion.span>
  );
}

/** The passing light is plain CSS: a loop of Motion's own stays on its first frame in a part that takes turns. */
const SHIMMER = "@keyframes thinking-state-shimmer{from{background-position:100% 0%}to{background-position:0% 0%}}";

export interface ThinkingStep {
  label: string;
  /** Muted text after the label, e.g. "14 results". */
  meta?: string;
  /** Finished steps show a check. Defaults to true once `state` is "done". */
  done?: boolean;
}

export interface ThinkingStateProps {
  /** What the model is doing right now. */
  state?: "thinking" | "searching" | "reading" | "done";
  /** Reasoning shown when expanded, one paragraph per item. */
  text?: string[];
  /** Steps shown when expanded, one row each; finished steps get a check. */
  steps?: ThinkingStep[];
  /** Override the label, e.g. "Searching 3 sources". */
  label?: string;
  defaultOpen?: boolean;
  className?: string;
}

const LABEL = { thinking: "正在处理", searching: "正在搜索", reading: "正在阅读" } as const;
const ring = "outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--background)]";

export function ThinkingState({ state = "thinking", text = [], steps = [], label, defaultOpen = false, className = "" }: ThinkingStateProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [secs, setSecs] = useState(0);
  const reduce = useReduce();
  const done = state === "done";
  const expandable = text.length > 0 || steps.length > 0;
  useEffect(() => {
    if (done) return;
    const t = setInterval(() => setSecs((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [done]);

  const now = label ?? `${LABEL[state as keyof typeof LABEL]}…`;
  // What stands after the words moves over when they change.
  const after = { layout: reduce ? false : ("position" as const), layoutDependency: `${done} ${now}`, transition: { layout: glide } };
  const cell = "grid [&>*]:col-start-1 [&>*]:row-start-1";
  const header = (
    <>
      <span className={`shrink-0 ${cell}`}>
        <AnimatePresence initial={false}>
          {done ? (
            <motion.span key="done" initial={{ scale: 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 520, damping: 20, delay: 0.08 }}>
              <CircleCheck size={16} strokeWidth={1.5} className="text-success" />
            </motion.span>
          ) : (
            <motion.span key="spark" className="flex" exit={goes(reduce)}>
              <AiLoader reduce={reduce} size={16} />
            </motion.span>
          )}
        </AnimatePresence>
      </span>
      <span className={`relative min-w-0 ${cell}`}>
        <AnimatePresence initial={false}>
          {done ? (
            <Words key="done" reduce={reduce}>
              <span className={`text-muted-foreground ${expandable ? "transition-colors group-hover/think:text-foreground" : ""}`}>{label ?? `已处理 ${secs} 秒`}</span>
            </Words>
          ) : (
            <Words key="live" reduce={reduce}>
              {!reduce && <style href="thinking-state" precedence="default">{SHIMMER}</style>}
              <span className={`relative min-w-0 ${cell}`}>
                <AnimatePresence initial={false}>
                  <Words key={now} reduce={reduce}>
                    <span
                      className="bg-clip-text text-transparent"
                      style={{ backgroundImage: "linear-gradient(90deg, var(--foreground) 0%, var(--foreground) 35%, var(--muted-foreground) 50%, var(--foreground) 65%, var(--foreground) 100%)", backgroundSize: "250% 100%", animation: reduce ? undefined : "thinking-state-shimmer 1.6s linear infinite" }}
                    >
                      {now}
                    </span>
                  </Words>
                </AnimatePresence>
              </span>
              {/* The live timer is aria-hidden: screen readers hear the start and the end, never the ticking. */}
              <motion.span {...after} aria-hidden className="shrink-0 text-[13px] tabular-nums text-muted-foreground">
                {secs} 秒
              </motion.span>
            </Words>
          )}
        </AnimatePresence>
      </span>
      {expandable && (
        <motion.span {...after}>
          <ChevronDown size={16} strokeWidth={1.5} className={`text-muted-foreground transition-[transform,color] group-hover/think:text-foreground ${open ? "rotate-180" : ""}`} />
        </motion.span>
      )}
    </>
  );

  return (
    <div className={`w-full ${className}`}>
      {/* Only a header with something to open is a button; otherwise it is a plain status line. */}
      {expandable ? (
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className={`group/think flex items-center gap-2 rounded-full text-[15px] ${ring}`}>
          {header}
        </button>
      ) : (
        <div className="flex items-center gap-2 text-[15px]">{header}</div>
      )}
      {/* Announces the start and the end only; the seconds counter never ticks in here. */}
      <span className="sr-only" role="status" aria-live="polite">
        {done ? (label ?? `已处理 ${secs} 秒`) : (label ?? LABEL[state as keyof typeof LABEL])}
      </span>

      <AnimatePresence initial={false}>
        {open && expandable && (
          <motion.div
            // A share of a grid row, not a measured height, so the page holds still when this closes above what is being read.
            initial={{ gridTemplateRows: "0fr", opacity: 0 }}
            animate={{ gridTemplateRows: "1fr", opacity: 1 }}
            exit={{ gridTemplateRows: "0fr", opacity: 0 }}
            transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 380, damping: 36 }}
            className="grid grid-cols-[minmax(0,1fr)] overflow-hidden"
          >
            <div className="min-h-0 self-start">
            <div className="ml-2 mt-2 border-l border-border pl-4">
            {text.map((p, i) => (
              <motion.p key={i} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={reduce ? { duration: 0 } : { delay: 0.08 * i }} className="mb-2 text-[15px] leading-[26px] text-muted-foreground last:mb-0">
                {p}
              </motion.p>
            ))}
            {steps.length > 0 && (
              <ul className={`flex flex-col gap-1 ${text.length > 0 ? "mt-2" : ""}`}>
                {steps.map((s, i) => (
                  <motion.li key={i} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={reduce ? { duration: 0 } : { delay: 0.08 * i }} className="flex min-w-0 items-center gap-2.5 text-[15px] leading-[26px] text-foreground">
                    <span className={`size-4 shrink-0 place-items-center ${cell}`}>
                      <AnimatePresence initial={false}>
                        {(s.done ?? done) ? (
                          <motion.span key="done" initial={{ scale: 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 520, damping: 20, delay: 0.08 * i + 0.1 }} className="grid">
                            <CircleCheck size={16} strokeWidth={1.5} className="text-success" />
                            <span className="sr-only">已完成 </span>
                          </motion.span>
                        ) : (
                          // The ring waits as long as its check.
                          <motion.span key="open" exit={{ opacity: 0, transition: reduce ? { duration: 0 } : { duration: 0.1, delay: 0.08 * i + 0.02 } }} className="size-[13px] rounded-full shadow-[inset_0_0_0_1.5px_var(--muted-foreground)]" />
                        )}
                      </AnimatePresence>
                    </span>
                    <span className="min-w-0 truncate">
                      {s.label}
                      {s.meta && <span className="ml-2 text-[13px] text-muted-foreground">{s.meta}</span>}
                    </span>
                  </motion.li>
                ))}
              </ul>
            )}
            </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
