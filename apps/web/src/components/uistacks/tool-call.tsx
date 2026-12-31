// UI Stacks Pro · https://uistacks.dev/components/tool-call · localized for this application
"use client";

import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion, useReducedMotionConfig } from "motion/react";
import { ChevronDown, Database } from "lucide-react";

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

export interface ToolCallProps {
  title: string;
  /** Short result line, e.g. "3 results · 1.2s". */
  meta?: string;
  status?: "running" | "success" | "error";
  icon?: ReactNode;
  /** The tool name shown next to INPUT, e.g. "crm.search_deals". */
  tool?: string;
  input?: string;
  /** Shown next to OUTPUT, e.g. "3 rows". */
  outputMeta?: string;
  output?: string;
  /** While running with no output yet: how many placeholder lines to hold for it, so the card keeps its height when the output arrives. */
  pendingRows?: number;
  defaultOpen?: boolean;
  className?: string;
}

/** Reduced motion, read only after hydration so the server and the first client render match. */
const noSubscribe = () => () => {};
function useReduce() {
  const reducedByConfig = useReducedMotionConfig();
  const prefers = Boolean(useReducedMotion() || reducedByConfig);
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);
  return hydrated && prefers;
}

/* A ring with a mark that draws in: a check for success, a cross for a failed call. */
function RingMark({ kind, reduce }: { kind: "check" | "cross"; reduce: boolean }) {
  const draw = { initial: { pathLength: reduce ? 1 : 0 }, animate: { pathLength: 1 }, transition: { duration: reduce ? 0 : 0.32, ease: "easeOut" as const, delay: reduce ? 0 : 0.08 } };
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0">
      <circle cx="12" cy="12" r="10" />
      {kind === "check" ? (
        <motion.path d="m8 12.3 2.8 2.8 5.2-5.6" {...draw} />
      ) : (
        <>
          <motion.path d="m9 9 6 6" {...draw} />
          <motion.path d="m15 9-6 6" {...draw} />
        </>
      )}
    </svg>
  );
}

/** The line being worked on: a soft light sweeps across the text while the call runs (static with reduced motion). */
function Shimmer({ on, reduce, children }: { on: boolean; reduce: boolean; children: ReactNode }) {
  if (!on || reduce) return <>{children}</>;
  return (
    <motion.span
      className="bg-clip-text text-transparent [-webkit-background-clip:text]"
      style={{ backgroundImage: "linear-gradient(90deg, var(--foreground) 0%, var(--foreground) 40%, var(--muted-foreground) 50%, var(--foreground) 60%, var(--foreground) 100%)", backgroundSize: "250% 100%" }}
      initial={{ backgroundPosition: "100% 0" }}
      animate={{ backgroundPosition: "0% 0" }}
      transition={{ duration: 1.6, ease: "linear", repeat: Infinity }}
    >
      {children}
    </motion.span>
  );
}

const STATUS = {
  running: { label: "执行中", cls: "bg-muted text-muted-foreground", mark: null },
  success: { label: "已完成", cls: "bg-success/10 text-success-foreground dark:text-success", mark: "check" },
  error: { label: "失败", cls: "bg-destructive/10 text-destructive", mark: "cross" },
} as const;

/** The card's own timing, for what makes room and what glides. */
const glide = { duration: 0.24, ease: [0.4, 0, 0.1, 1] as const };

/** Two things that take turns: the old one is gone before the new one can be read, and it takes no press on its way out. */
const comes = (reduce: boolean) => ({ opacity: 1, pointerEvents: "inherit" as const, transition: reduce ? { duration: 0 } : { duration: 0.16, delay: 0.08 } });
const goes = (reduce: boolean) => ({ opacity: 0, pointerEvents: "none" as const, transition: { duration: reduce ? 0 : 0.1 } });

/** Eases a box to the height of what is in it now, so what arrives moves the rest of the card along instead of pushing it away at once. */
function Grow({ reduce, children }: { reduce: boolean; children: ReactNode }) {
  const inside = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number>();
  useLayoutEffect(() => {
    const el = inside.current;
    if (!el) return;
    // A width of 0 only means that the card is hidden, so the last height stays.
    const look = new ResizeObserver(([e]) => e.contentRect.width && setHeight(e.contentRect.height));
    look.observe(el);
    return () => look.disconnect();
  }, []);
  return (
    // The room around it is for the shadows and focus rings of the buttons inside.
    <div className="min-w-0 transition-[height] [clip-path:inset(-4px_-8px_-14px)]" style={{ height, transitionDuration: `${reduce ? 0 : glide.duration}s`, transitionTimingFunction: `cubic-bezier(${glide.ease})` }}>
      <div ref={inside} className="flow-root">
        {children}
      </div>
    </div>
  );
}

export function ToolCall({ title, meta, status = "success", icon, tool, input, outputMeta, output, pendingRows = 0, defaultOpen = false, className = "" }: ToolCallProps) {
  const [open, setOpen] = useState(defaultOpen);
  const s = STATUS[status];
  const reduce = useReduce();
  const pending = status === "running" && !output && pendingRows > 0;
  const expandable = Boolean(input || output || pending);
  const panelId = useId();

  return (
    <motion.div layout="position" className={`@container w-full overflow-hidden rounded-[20px] bg-card shadow-[var(--assistant-shadow-card)] ${className}`}>
      <motion.button type="button" disabled={!expandable} onClick={() => expandable && setOpen((o) => !o)}
        whileTap={expandable && !reduce ? { scale: 0.985 } : undefined}
        transition={{ type: "spring", stiffness: 520, damping: 34 }}
        aria-expanded={expandable ? open : undefined}
        aria-controls={expandable && open ? panelId : undefined}
        className="group flex w-full items-center gap-3 rounded-[20px] p-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--ring)]">
        <span className="grid size-10 shrink-0 place-items-center rounded-[14px] bg-card shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--foreground)_10%,transparent)] text-foreground @max-[325px]:hidden">{icon ?? <Database size={20} strokeWidth={1.5} />}</span>
        {/* The meta sits under the title, so the title keeps its width when the result line arrives. */}
        <span className="min-w-0 flex-1">
          {/* One line, or two on a narrow card; a longer title ends in an ellipsis. */}
          <span title={title} className="block truncate text-base font-medium leading-5 text-foreground @max-[420px]:line-clamp-2 @max-[420px]:whitespace-normal @max-[420px]:text-pretty @max-[420px]:[overflow-wrap:anywhere]">
            <Shimmer on={status === "running"} reduce={reduce}>
              {title}
            </Shimmer>
          </span>
          {/* The first result line opens its own room, a new one takes the place of the old one; a number in it (a count, the seconds) changes in place. */}
          <AnimatePresence initial={false}>
            {meta && (
              <motion.span className="grid grid-cols-[minmax(0,1fr)] overflow-hidden" initial={{ gridTemplateRows: "0fr", opacity: 0 }} animate={{ gridTemplateRows: "1fr", opacity: 1 }} exit={{ gridTemplateRows: "0fr", opacity: 0 }} transition={reduce ? { duration: 0 } : glide}>
                <span className="min-h-0 self-start">
                  <span className="relative mt-0.5 grid h-4 grid-cols-[minmax(0,1fr)] overflow-hidden @max-[420px]:h-auto @max-[420px]:min-h-4 [&>*]:col-start-1 [&>*]:row-start-1">
                    <AnimatePresence initial={false}>
                      <motion.span key={meta.replace(/\d+/g, "#")} className="block w-full truncate text-[13px] leading-4 tabular-nums text-muted-foreground @max-[420px]:whitespace-normal @max-[420px]:text-pretty" initial={{ opacity: 0 }} animate={{ ...comes(reduce), position: "static" }} exit={{ ...goes(reduce), position: "absolute" }}>
                        {meta}
                      </motion.span>
                    </AnimatePresence>
                  </span>
                </span>
              </motion.span>
            )}
          </AnimatePresence>
        </span>
        <span className="relative grid shrink-0 justify-items-end [&>*]:col-start-1 [&>*]:row-start-1">
          <AnimatePresence initial={false}>
            <motion.span
              key={status}
              initial={{ opacity: 0 }}
              animate={{ ...comes(reduce), position: "static" }}
              exit={{ ...goes(reduce), position: "absolute" }}
              className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-1.5 text-sm @[420px]:px-2.5 ${s.cls}`}
            >
              {s.mark ? <RingMark kind={s.mark} reduce={reduce} /> : <AiLoader reduce={reduce} />}
              {/* Keep the outcome visible even in a narrow window. */}
              <span className="text-xs">{s.label}</span>
            </motion.span>
          </AnimatePresence>
        </span>
        {expandable && (
          <motion.span className="mr-1 flex shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" initial={false} animate={{ rotate: open ? 180 : 0 }} transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 600, damping: 26 }}>
            <ChevronDown size={16} strokeWidth={1.5} />
          </motion.span>
        )}
      </motion.button>
      {/* Announces status changes (Running, Success, Failed). */}
      <span className="sr-only" role="status" aria-live="polite">
        {`${title}: ${s.label}`}
      </span>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div id={panelId} initial={{ gridTemplateRows: "0fr", opacity: 0 }} animate={{ gridTemplateRows: "1fr", opacity: 1 }} exit={{ gridTemplateRows: "0fr", opacity: 0 }} transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 380, damping: 36 }} className="grid grid-cols-[minmax(0,1fr)] overflow-hidden">
            <div className="min-h-0 self-start">
              <div className="mx-4 mb-4 rounded-[16px] bg-muted p-4 @max-[325px]:p-3">
                <Grow reduce={reduce}>
                  <div className="relative flex flex-col gap-4">
                    {input && (
                      <section>
                        <p className="flex items-center justify-between text-[13px] text-muted-foreground">
                          输入 {tool && <span className="font-mono text-[12px] normal-case tracking-normal">{tool}</span>}
                        </p>
                        <pre className="mt-2 whitespace-pre-wrap wrap-anywhere font-mono text-[14px] leading-6 tabular-nums text-foreground @max-[325px]:text-[13px]">{input}</pre>
                      </section>
                    )}
                    <AnimatePresence initial={false} mode="popLayout">
                      {(output || pending) && (
                        <motion.section initial={{ opacity: 0 }} animate={comes(reduce)} exit={goes(reduce)}>
                          <p className="flex items-center justify-between text-[13px] text-muted-foreground">
                            回执{" "}
                            <AnimatePresence initial={false}>
                              {output && outputMeta && (
                                <motion.span initial={{ opacity: 0 }} animate={comes(reduce)} exit={goes(reduce)} className="normal-case tracking-normal">
                                  {outputMeta}
                                </motion.span>
                              )}
                            </AnimatePresence>
                          </p>
                          {/* When the result lands, its lines stream in one after another where the placeholders were. */}
                          <div className="relative grid grid-cols-[minmax(0,1fr)] [&>*]:col-start-1 [&>*]:row-start-1">
                            <AnimatePresence initial={false}>
                              {output ? (
                                <motion.pre key="output" initial={{ opacity: 0 }} animate={{ ...comes(reduce), position: "static" }} exit={{ ...goes(reduce), position: "absolute" }} className="mt-2 w-full whitespace-pre-wrap wrap-anywhere font-mono text-[14px] leading-6 tabular-nums text-foreground @max-[325px]:text-[13px]">
                                  {output.split("\n").map((line, i) => (
                                    <motion.span key={`${i}-${line}`} className="block min-h-6" initial={reduce ? { opacity: 0 } : { opacity: 0, x: -6 }} animate={{ opacity: 1, x: 0 }} transition={{ type: "spring", stiffness: 420, damping: 34, delay: reduce ? 0 : i * 0.07 }}>
                                      {line}
                                    </motion.span>
                                  ))}
                                </motion.pre>
                              ) : (
                                <motion.div key="pending" aria-hidden initial={{ opacity: 0 }} animate={{ ...comes(reduce), position: "static" }} exit={{ ...goes(reduce), position: "absolute" }} className="mt-2 w-full">
                                  {Array.from({ length: pendingRows }, (_, i) => (
                                    <span key={i} className="flex h-6 items-center">
                                      <span className="h-2.5 rounded-full bg-muted motion-safe:animate-pulse" style={{ width: `${[72, 54, 60, 48][i % 4]}%` }} />
                                    </span>
                                  ))}
                                </motion.div>
                              )}
                            </AnimatePresence>
                          </div>
                        </motion.section>
                      )}
                    </AnimatePresence>
                  </div>
                </Grow>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
