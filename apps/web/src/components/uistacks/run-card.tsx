// UI Stacks Pro · https://uistacks.dev/components/run-card · localized for this application

"use client";

import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AnimatePresence, LayoutGroup, motion, useReducedMotion, useReducedMotionConfig, type Transition } from "motion/react";
import { Bot, ChevronDown, CircleAlert, CirclePause, CircleStop, CircleX } from "lucide-react";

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
            <stop stopColor="#8C59FF" />
            <stop offset="1" stopColor="#5DB7E1" />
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

export type RunStepStatus = "pending" | "running" | "done" | "failed" | "stopped";

export interface RunCardStep {
  id: string;
  label: string;
  /** Second line: counts, a tool call or a file name. */
  detail?: string;
  icon?: ReactNode;
  status: RunStepStatus;
  /** Shown on the right once done, e.g. "1.4s". While the run is paused it holds the running step's time. */
  duration?: string;
  /** Progress lines the service reported for this step, e.g. "Checking 12 of 31 links · 2 failed so far". On the
   * current step, the label opens them. */
  lines?: string[];
}

// The host supplies real calls in order. The final count is not known during a run.
export interface RunCardProps {
  title: string; overline?: string; icon?: ReactNode; steps: RunCardStep[]
  status?: "running" | "paused" | "needs-approval" | "done" | "stopped" | "failed"
  defaultOpen?: boolean; className?: string
}
const noSubscribe = () => () => {};
function useReduce() {
  const reducedByConfig = useReducedMotionConfig();
  const prefers = Boolean(useReducedMotion() || reducedByConfig);
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);
  return hydrated && prefers;
}

function DrawnCheck({ reduce }: { reduce: boolean }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden className="text-success">
      <circle cx="12" cy="12" r="10" />
      <motion.path d="m8 12.3 2.8 2.8 5.2-5.6" initial={{ pathLength: reduce ? 1 : 0 }} animate={{ pathLength: 1 }} transition={{ duration: reduce ? 0 : 0.32, ease: "easeOut", delay: reduce ? 0 : 0.08 }} />
    </svg>
  );
}

/** Plain CSS loops: under an AnimatePresence with initial={false} a Motion loop stays on its first frame. */
const LOOPS =
  "@keyframes run-card-shimmer{from{-webkit-mask-position:100% 0;mask-position:100% 0}to{-webkit-mask-position:0% 0;mask-position:0% 0}}@keyframes run-card-blink{50%{opacity:0.35;animation-timing-function:ease-out}}@keyframes run-card-in{from{opacity:0}}";

/** The label of the step being worked on catches a passing light (not with reduced motion). It only thins the ink, so the words keep their element and their color can ease. */
const LIGHT = "linear-gradient(90deg, #000 40%, rgb(0 0 0 / 0.62) 50%, #000 60%)";
const sweep = { maskImage: LIGHT, maskSize: "250% 100%", WebkitMaskImage: LIGHT, WebkitMaskSize: "250% 100%", animation: "run-card-shimmer 1.6s linear infinite" };

/** The card's own timing, for what makes room and what glides. */
const glide = { duration: 0.3, ease: [0.4, 0, 0.1, 1] as const };

/** Two things that take turns: the old one is gone before the new one can be read, and it takes no press on its way out. */
const comes = (reduce: boolean) => ({ opacity: 1, pointerEvents: "auto" as const, transition: reduce ? { duration: 0 } : { duration: 0.16, delay: 0.08 } });
const goes = (reduce: boolean) => ({ opacity: 0, pointerEvents: "none" as const, transition: { duration: reduce ? 0 : 0.1 } });

/** What takes turns in one place. The old one leaves the layout at once. */
function Turn({ id, reduce, end = false, className = "", children }: { id: string; reduce: boolean; end?: boolean; className?: string; children?: ReactNode }) {
  return (
    <div className={`relative grid min-w-0 grid-cols-[minmax(0,1fr)] [&>*]:col-start-1 [&>*]:row-start-1 ${end ? "justify-items-end" : ""} ${className}`}>
      <AnimatePresence initial={false}>
        {children && (
          <motion.div key={id} className={end ? "whitespace-nowrap" : "w-full"} initial={{ opacity: 0 }} animate={{ ...comes(reduce), position: "static" }} exit={{ ...goes(reduce), position: "absolute" }}>
            {children}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** The same words with other numbers stay, and only the numbers change. */
const words = (text = "") => text.replace(/\d+/g, "#");

/** Eases a box to the height of what is in it now, so what arrives moves the rest of the card along instead of pushing it away at once. */
function Grow({ reduce, className = "", children }: { reduce: boolean; className?: string; children: ReactNode }) {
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
    <div className={`min-w-0 transition-[height] [clip-path:inset(-4px_-8px_-14px)] ${className}`} style={{ height, transitionDuration: `${reduce ? 0 : glide.duration}s`, transitionTimingFunction: `cubic-bezier(${glide.ease})` }}>
      <div ref={inside} className="flow-root">
        {children}
      </div>
    </div>
  );
}

/** Opens and folds away. The height is a share of a grid row, so nothing gets measured, and a part that folds above what is being read never makes the page jump. The content keeps its full height and is cut by the box. */
function Fold({ reduce, transition, className = "", children }: { reduce: boolean; transition: Transition; className?: string; children: ReactNode }) {
  return (
    <motion.div className={`grid grid-cols-[minmax(0,1fr)] overflow-hidden ${className}`} initial={{ gridTemplateRows: "0fr", opacity: 0 }} animate={{ gridTemplateRows: "1fr", opacity: 1 }} exit={{ gridTemplateRows: "0fr", opacity: 0 }} transition={reduce ? { duration: 0 } : transition}>
      <div className="min-h-0 self-start">{children}</div>
    </motion.div>
  );
}

/** A whole number that counts from the last shown value to the new one, in place. */
function StepIcon({ status, reduce, held }: { status: RunStepStatus; reduce: boolean; held?: "paused" | "approval" }) {
  return (
    <AnimatePresence initial={false}>
      <motion.span
        key={held ?? status}
        initial={reduce ? { opacity: 0 } : { scale: 0.4, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        exit={reduce ? { opacity: 0 } : { scale: 0.4, opacity: 0 }}
        transition={{ type: "spring", stiffness: 560, damping: 24 }}
        className="relative z-10 grid size-5 place-items-center bg-transparent"
      >
        {status === "done" && (
          <>
            <DrawnCheck reduce={reduce} />
            <span className="sr-only">调用结束 </span>
          </>
        )}
        {status === "failed" && (
          <>
            <CircleX size={20} strokeWidth={1.5} className="text-destructive" />
            <span className="sr-only">失败 </span>
          </>
        )}
        {status === "stopped" && (
          <>
            <CircleStop size={20} strokeWidth={1.5} className="text-muted-foreground" />
            <span className="sr-only">已停止 </span>
          </>
        )}
        {held === "paused" && (
          <>
            <CirclePause size={20} strokeWidth={1.5} className="text-muted-foreground" />
            <span className="sr-only">已暂停 </span>
          </>
        )}
        {held === "approval" && (
          <>
            <CircleAlert size={20} strokeWidth={1.5} className="text-foreground" />
            <span className="sr-only">等待核对 </span>
          </>
        )}
        {status === "running" && !held && (
          <>
            <AiLoader reduce={reduce} size={20} />
            <span className="sr-only">执行中 </span>
          </>
        )}
        {status === "pending" && <span className="size-[18px] shrink-0 rounded-full shadow-[inset_0_0_0_1.5px_var(--fg-subtle)]" />}
      </motion.span>
    </AnimatePresence>
  );
}

/** A detail that reads like a tool call (`ledger.sync(account: 1010)`) is set in the mono face, as in Tool call. */
const isCall = (d: string) => /^[\w$]+(\.[\w$]+)+\(.*\)$/.test(d);
const ease = [0.4, 0, 0.2, 1] as const;
const ring = "outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--surface)]";

export function RunCard({ title, overline, steps, icon, status = "running", defaultOpen = true, className = "" }: RunCardProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [linesOpen, setLinesOpen] = useState(false);
  const reduce = useReduce();
  const still = reduce ? false : "position";
  const held = status === "paused" ? "paused" : status === "needs-approval" ? "approval" : undefined;
  // The white row under the step being worked on glides from step to step. It fades in where a run starts, and out where it ends.
  const running = steps.findIndex((s) => s.status === "running");
  const [mark, setMark] = useState({ at: running, on: running >= 0, run: 0, starts: false });
  if (running < 0 ? mark.on : !mark.on || running !== mark.at)
    setMark(running < 0 ? { ...mark, on: false } : { at: running, on: true, run: mark.on ? mark.run : mark.run + 1, starts: !mark.on });
  const root = useRef<HTMLDivElement>(null);
  const stepsId = useId();
  return (
    <div ref={root} className={`@container w-full max-w-[520px] rounded-[16px] bg-card p-3.5 shadow-[var(--assistant-shadow-card)] ${className}`}>
      {!reduce && <style href="run-card" precedence="default">{LOOPS}</style>}
      <div className="flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-[14px] bg-card shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--foreground)_10%,transparent)] text-foreground">{icon ?? <Bot size={20} strokeWidth={1.5} />}</span>
        <div className="min-w-0 flex-1 pt-0.5">
          {overline && <p className="text-[13px] font-medium text-muted-foreground">{overline}</p>}
          <p className="mt-0.5 text-[15px] font-medium leading-6 text-foreground">{title}</p>
        </div>
        <motion.button type="button" onClick={() => setOpen((o) => !o)} aria-label={open ? "收起执行过程" : "展开执行过程"} aria-expanded={open} aria-controls={open ? stepsId : undefined} whileTap={reduce ? undefined : { scale: 0.92 }} className={`grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground ${ring}`}>
          <motion.span className="flex" initial={false} animate={{ rotate: open ? 180 : 0 }} transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 600, damping: 26 }}>
            <ChevronDown size={16} strokeWidth={1.5} />
          </motion.span>
        </motion.button>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <Fold key="steps" reduce={reduce} transition={{ type: "spring", stiffness: 380, damping: 36 }}>
            <LayoutGroup id={stepsId}>
              <ol id={stepsId} className="@container mt-4 rounded-[18px] bg-muted p-2">
                {steps.map((s, i) => {
                  const last = i === steps.length - 1;
                  const hold = s.status === "running" ? held : undefined;
                  // The current step's reported lines open from its label.
                  const lines = i === running && s.lines?.length ? s.lines : undefined;
                  const under = "col-start-2 col-end-4 @[340px]:col-start-3 @[340px]:col-end-5";
                  return (
                    <li key={s.id} className="relative px-3 py-2.5">
                      {/* The active pill paints under every row's text (z-0 vs z-[1]), so it never covers a row it slides past. */}
                      {i === mark.at && (
                        <motion.span
                          key={mark.run}
                          layoutId={`run-card-active-${mark.run}`}
                          className="absolute inset-0 z-0 bg-card shadow-[var(--assistant-shadow-control)]"
                          style={{ borderRadius: 14, animation: mark.starts && !reduce ? "run-card-in 0.2s" : undefined }}
                          initial={false}
                          animate={{ opacity: mark.on ? 1 : 0 }}
                          transition={{ layout: reduce ? { duration: 0 } : { type: "spring", stiffness: 420, damping: 36 }, opacity: { duration: reduce ? 0 : 0.2 } }}
                        />
                      )}
                      {!last && <span className="absolute left-[21px] top-[34px] h-[calc(100%-22px)] w-px bg-track-strong" />}
                      {/* Narrow lists drop the step-icon column and let labels take two lines, so they don't truncate. */}
                      <div className="relative z-[1] grid grid-cols-[20px_1fr_auto] items-start gap-x-2.5 @[340px]:grid-cols-[20px_20px_1fr_auto]">
                        <span className="grid h-6 items-center [&>*]:col-start-1 [&>*]:row-start-1">
                          <StepIcon status={s.status} reduce={reduce} held={hold} />
                        </span>
                        <span className={`hidden h-6 items-center transition-colors duration-200 @[340px]:flex ${s.status === "pending" ? "text-muted-foreground" : "text-foreground"}`}>{s.icon}</span>
                        {/* The label keeps its element whatever its step does. While it opens the lines, the button lies over it. */}
                        <Grow reduce={reduce} className="relative">
                          <div id={`${stepsId}-${s.id}`} aria-hidden={lines ? true : undefined}>
                            <Turn id={words(s.label)} reduce={reduce}>
                              <span className="flex items-start gap-1">
                                <span className={`line-clamp-2 text-[15px] leading-6 transition-colors duration-200 ${s.status === "pending" ? "text-muted-foreground" : "text-foreground"}`} style={s.status === "running" && !hold && !reduce ? sweep : undefined}>
                                  {s.label}
                                </span>
                                <AnimatePresence initial={false}>
                                  {lines && (
                                    <motion.span key="open" className="flex h-6 shrink-0 items-center text-muted-foreground" initial={{ opacity: 0 }} animate={comes(reduce)} exit={goes(reduce)}>
                                      <ChevronDown size={16} strokeWidth={1.5} className={`transition-transform duration-[240ms] motion-reduce:transition-none ${linesOpen ? "rotate-180" : ""}`} />
                                    </motion.span>
                                  )}
                                </AnimatePresence>
                              </span>
                            </Turn>
                          </div>
                          {lines && (
                            <button
                              type="button"
                              aria-labelledby={`${stepsId}-${s.id}`}
                              aria-expanded={linesOpen}
                              aria-controls={linesOpen ? `${stepsId}-lines` : undefined}
                              onClick={() => setLinesOpen(!linesOpen)}
                              onKeyDown={(e) => {
                                if (e.key !== "Escape" || !linesOpen) return;
                                e.preventDefault();
                                setLinesOpen(false);
                              }}
                              className={`absolute -inset-x-1 inset-y-0 rounded-[8px] ${ring}`}
                            />
                          )}
                        </Grow>
                        {s.duration && <Turn id={s.duration} reduce={reduce} end className="text-[14px] leading-6 tabular-nums text-muted-foreground">
                          {s.duration}
                        </Turn>}
                        <Grow reduce={reduce} className={under}>
                          <Turn id={words(s.detail)} reduce={reduce}>
                            {s.detail && <span className={`mt-0.5 line-clamp-2 text-[13px] leading-5 text-muted-foreground [overflow-wrap:anywhere] ${isCall(s.detail) ? "font-mono" : ""}`}>{s.detail}</span>}
                          </Turn>
                        </Grow>
                        <AnimatePresence initial={false}>
                          {lines && linesOpen && (
                            <Fold key="lines" reduce={reduce} transition={{ duration: 0.24, ease }} className={under}>
                              <div id={`${stepsId}-lines`} className={`mt-2 rounded-[12px] px-3 py-2.5 ${s.status === "running" ? "bg-muted" : "bg-card"}`}>
                                <Grow reduce={reduce}>
                                  <ul className="flex flex-col gap-1">
                                    <AnimatePresence initial={false}>
                                      {lines.map((l, k) => (
                                        <motion.li key={k} layout={still} initial={{ opacity: 0 }} animate={comes(reduce)} exit={goes(reduce)} transition={{ layout: glide }} className={`text-[13px] leading-5 tabular-nums [overflow-wrap:anywhere] ${k ? "text-muted-foreground" : "text-foreground"} ${isCall(l) ? "font-mono" : ""}`}>
                                          {/* Parts joined by " · " wrap as whole parts. A dot that would start a line lies outside the box. */}
                                          <span className="block overflow-hidden">
                                            <span className="-ml-[11px] flex flex-wrap">
                                              {l.split(" · ").map((part, j) => (
                                                <span key={j} className="relative min-w-0 pl-[11px] before:absolute before:left-0 before:w-[11px] before:text-center before:content-['·']">
                                                  {part}
                                                </span>
                                              ))}
                                            </span>
                                          </span>
                                        </motion.li>
                                      ))}
                                    </AnimatePresence>
                                  </ul>
                                </Grow>
                              </div>
                            </Fold>
                          )}
                        </AnimatePresence>

                      </div>
                    </li>
                  );
                })}
              </ol>
            </LayoutGroup>
          </Fold>
        )}
      </AnimatePresence>
    </div>
  );
}
