// UI Stacks Pro · https://uistacks.dev/components/file-intake · localized for this application

"use client";

import { useId, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { AnimatePresence, motion, useInView, useReducedMotion, useReducedMotionConfig } from "motion/react";
import { CircleAlert as AlertCircle, TriangleAlert as AlertTriangle, CircleCheck as CheckCircle, FileText as Documentation, Lock, RefreshCw as Refresh } from "lucide-react";

/** How a page was taken in. full: text, charts and images. text: text only (past the image limit). ocr: a scanned page, its text read with OCR. unreadable: nothing usable came out. */
export type PageKind = "full" | "text" | "ocr" | "unreadable";
/** What a cell shows: a settled kind, the page being read now, or a page not reached yet. */
export type PageState = PageKind | "current" | "pending";
export type IntakeStatus = "parsing" | "done" | "failed";

export interface PageRange {
  /** First and last page, 1-based and inclusive. */
  from: number;
  to: number;
  kind: PageKind;
}

export interface FileIntakeProps {
  /** The file name, e.g. "Outdoor gear 2026 annual report.pdf". */
  name: string;
  /** How many pages the file has: one cell each. */
  pages: number;
  /** How each page was read. Where ranges overlap, the later one wins; a page no range covers counts as not read. */
  ranges: PageRange[];
  status?: IntakeStatus;
  /** While parsing: the page being read now. Pages before it are settled; pages after it are not read yet. */
  progress?: number;
  /** The last page whose charts and images are read; past it, pages are read as text only. Said while parsing and in page notes. */
  imageLimit?: number;
  /** One muted line before the page count, e.g. "PDF · 18.4 MB". */
  meta?: string;
  /** A note for a page, shown when it is picked. Pages without one get a plain line from their kind. */
  notes?: { page: number; text: string }[];
  /** For status "failed": why the file couldn't be opened. */
  failure?: { kind: "password" | "damaged"; detail?: string };
  /** The page whose note shows. */
  selectedPage?: number | null;
  defaultSelectedPage?: number | null;
  onSelectPage?: (page: number | null) => void;
  /** Shows "Split at page N" once the file is read and some pages were text only. N is the page before the first text-only page. */
  onSplit?: (atPage: number) => void;
  /** Shows "重试本页" on a picked unreadable page. */
  onRetryPage?: (page: number) => void;
  /** Shows Unlock on a password-protected file. */
  onUnlock?: () => void;
  /** The footer line, e.g. "Updated 2 min ago". */
  source?: string;
  className?: string;
}

/** Kind colours from the flat palette, the text-only grey and the working violet, per theme. */
const THEME = "[--fi-full:var(--primary)] [--fi-ocr:var(--warning)] [--fi-bad:var(--destructive)] [--fi-grey:var(--muted)] [--fi-hatch:var(--muted-foreground)] [--fi-ai:var(--foreground)] [--fi-ai-dot:var(--primary)] [--fi-ai-soft:var(--muted)]";
/** Past a limit: 135deg, 1 px lines every 4 px, over the soft grey. */
const HATCH = "repeating-linear-gradient(135deg, var(--fi-hatch) 0 1px, transparent 1px 4px)";
const ring = "outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--card)]";
const btnBase = `inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-3.5 text-[13px] font-medium leading-5 ${ring}`;
const secondary = `${btnBase} bg-muted text-foreground`;
const primary = `${btnBase} bg-[var(--primary)] text-[var(--primary-foreground)] shadow-[var(--assistant-shadow-btn-primary)]`;
const ease = [0.4, 0, 0.2, 1] as const;
// Plain CSS loops: they stop with the element, off screen and under reduced motion.
const KEYFRAMES = "@keyframes fi-spin{to{transform:rotate(360deg)}}@keyframes fi-beat{0%,100%{opacity:1}50%{opacity:.45}}";

const noSubscribe = () => () => {};
/** Reduced motion, read only after hydration so the server and the first client render match. */
function useReduce() {
  const reducedByConfig = useReducedMotionConfig();
  const prefers = Boolean(useReducedMotion() || reducedByConfig);
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);
  return hydrated && prefers;
}

const fmt = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, _one: string) => fmt(n) + " 页";
const KINDS: PageKind[] = ["full", "text", "ocr", "unreadable"];
export const KIND_LABEL: Record<PageKind, string> = {
  full: "图文",
  text: "可读取文字",
  ocr: "已识别",
  unreadable: "未提取文字",
};

/** Consecutive pages as "1–100, 187–192"; one page stays "47". */
export function pageRuns(list: number[]) {
  const out: [number, number][] = [];
  for (const p of list) {
    const last = out[out.length - 1];
    if (last && p === last[1] + 1) last[1] = p;
    else out.push([p, p]);
  }
  return out.map(([a, b]) => (a === b ? fmt(a) : `${fmt(a)}–${fmt(b)}`)).join(", ");
}

/** Every number the card shows, from the pages and ranges: each page's state, the pages per kind, and where text only starts. */
export function intakeSummary(pages: number, ranges: PageRange[], status: IntakeStatus = "done", progress = pages) {
  const kinds: (PageKind | undefined)[] = Array(pages).fill(undefined);
  for (const r of ranges) for (let p = Math.max(1, r.from); p <= Math.min(pages, r.to); p++) kinds[p - 1] = r.kind;
  const at = status === "parsing" ? Math.min(pages, Math.max(1, progress)) : pages + 1;
  const states: PageState[] = kinds.map((k, i) => {
    const p = i + 1;
    if (status === "failed" || p > at) return "pending";
    if (p === at) return "current";
    return k ?? "pending";
  });
  const byKind: Record<PageKind, number[]> = { full: [], text: [], ocr: [], unreadable: [] };
  states.forEach((st, i) => {
    if (st !== "current" && st !== "pending") byKind[st].push(i + 1);
  });
  const settled = KINDS.reduce((a, k) => a + byKind[k].length, 0);
  const read = settled - byKind.unreadable.length;
  const firstText: number | undefined = byKind.text[0];
  const lastFull: number | undefined = byKind.full[byKind.full.length - 1];
  // A page limit: every page with its charts read comes before every text-only page.
  const limitPattern = firstText !== undefined && lastFull !== undefined && lastFull < firstText;
  return { kinds, states, byKind, settled, read, firstText, lastFull, limitPattern, current: status === "parsing" ? at : undefined };
}

/** The violet working mark: a soft disc with one turning arc. Still off screen and under reduced motion. */
function WorkingMark({ play }: { play: boolean }) {
  return (
    <span aria-hidden className="-ml-1.5 grid size-5 shrink-0 place-items-center rounded-full bg-[var(--fi-ai-soft)]">
      <svg width={20} height={20} viewBox="0 0 20 20" fill="none" style={play ? { animation: "fi-spin 0.9s linear infinite" } : undefined}>
        <circle cx="10" cy="10" r="5.5" stroke="var(--fi-ai)" strokeOpacity="0.22" strokeWidth="2" />
        <circle cx="10" cy="10" r="5.5" stroke="var(--fi-ai)" strokeWidth="2" strokeLinecap="round" strokeDasharray="9 26" />
      </svg>
    </span>
  );
}

/** A cell's fill: the same look on the map, in the legend and in the note. */
function cellStyle(s: PageState) {
  switch (s) {
    case "full":
      return { background: "var(--fi-full)" };
    case "ocr":
      return { background: "var(--fi-ocr)" };
    case "unreadable":
      return { background: "var(--fi-bad)" };
    case "text":
      return { backgroundColor: "var(--fi-grey)", backgroundImage: HATCH };
    case "current":
      return { background: "var(--fi-ai-dot)" };
    default:
      return { background: "transparent", boxShadow: "inset 0 0 0 1px var(--border)" };
  }
}

function Swatch({ s, size = 12 }: { s: PageState; size?: number }) {
  return <span aria-hidden className="shrink-0 rounded-[3px]" style={{ width: size, height: size, ...cellStyle(s) }} />;
}

/** The note for a page: the host's, else a plain line from its state. */
function noteFor(page: number, s: PageState, imageLimit: number | undefined, notes?: { page: number; text: string }[]) {
  const own = notes?.find((n) => n.page === page)?.text;
  if (own && s !== "pending" && s !== "current") return own;
  return s === "unreadable" ? "未提取到文字，可预览原页。" : s === "text" ? "已提取文字" : s === "current" ? "正在读取" : "尚未读取";
}

const STATE_WORD: Record<PageState, string> = { ...KIND_LABEL, current: "正在读取", pending: "尚未读取" };

export function FileIntake({
  name,
  pages,
  ranges,
  status = "done",
  progress,
  imageLimit,
  meta,
  notes,
  failure,
  selectedPage: selectedProp,
  defaultSelectedPage = null,
  onSelectPage,
  onSplit,
  onRetryPage,
  onUnlock,
  source,
  className = "",
}: FileIntakeProps) {
  const uid = useId().replace(/[^\w-]/g, "");
  const reduce = useReduce();
  const rootRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const inView = useInView(rootRef);
  const play = !reduce && inView;

  const [selState, setSelState] = useState<number | null>(defaultSelectedPage);
  const selected = selectedProp !== undefined ? selectedProp : selState;
  const pick = (p: number | null) => {
    setSelState(p);
    onSelectPage?.(p);
  };

  const failed = status === "failed";
  const parsing = status === "parsing";
  const s = intakeSummary(pages, ranges, status, progress ?? 1);
  const { states, byKind } = s;
  const nText = byKind.text.length;
  const nBad = byKind.unreadable.length;
  const nOcr = byKind.ocr.length;
  const splitAt = s.firstText !== undefined ? s.firstText - 1 : undefined;
  const limit = imageLimit ?? (s.limitPattern ? s.lastFull : undefined);
  const curKind = s.current ? s.kinds[s.current - 1] : undefined;
  const sel = selected && selected >= 1 && selected <= pages && !failed ? selected : null;
  const selKind: PageState | null = sel ? states[sel - 1] : null;

  const hasVisuals = byKind.full.length > 0;
  const headline = parsing ? "正在读取第 " + fmt(s.current ?? 1) + " 页"
    : hasVisuals ? "可读取 " + fmt(s.read) + " / " + fmt(pages) + " 页"
    : "已提取 " + fmt(s.read) + " / " + fmt(pages) + " 页文字";
  const sub = parsing ? "正在检查页面内容" : hasVisuals
    ? "含 " + fmt(byKind.full.length) + " 页图像" + (nText ? " · " + fmt(nText) + " 页仅文字" : "")
    : "仅提取文字，不包含图像与图表";
  const partly = s.read < pages;
  const pill: { label: string; cls: string; icon: ReactNode } = failed
    ? failure?.kind === "damaged"
      ? { label: "读取失败", cls: "bg-muted text-destructive", icon: <AlertCircle size={20} aria-hidden className="-ml-1.5 shrink-0" /> }
      : { label: "文件已加密", cls: "bg-muted text-destructive", icon: <Lock size={20} aria-hidden className="-ml-1.5 shrink-0" /> }
    : parsing
      ? { label: "读取中", cls: "bg-[var(--fi-ai-soft)] text-[var(--fi-ai)]", icon: <WorkingMark play={play} /> }
      : partly
        ? { label: "部分可读", cls: "bg-muted text-foreground", icon: <AlertTriangle size={20} aria-hidden className="-ml-1.5 shrink-0" /> }
        : { label: hasVisuals ? "图像就绪" : "文字就绪", cls: "bg-muted text-foreground", icon: <CheckCircle size={20} aria-hidden className="-ml-1.5 shrink-0" /> };

  const announce = headline;
  // The map is one tab stop. Arrows move the picked page (Up and Down by a row), Home and End go to the ends, Escape clears.
  const cols = () => {
    const g = gridRef.current;
    return g ? getComputedStyle(g).gridTemplateColumns.split(" ").length : 50;
  };
  const onKey = (e: KeyboardEvent) => {
    let n: number | null = null;
    if (e.key === "ArrowRight") n = sel ? sel + 1 : 1;
    else if (e.key === "ArrowLeft") n = sel ? sel - 1 : 1;
    else if (e.key === "ArrowDown") n = sel ? sel + cols() : 1;
    else if (e.key === "ArrowUp") n = sel ? sel - cols() : 1;
    else if (e.key === "Home") n = 1;
    else if (e.key === "End") n = pages;
    else if (e.key === "Escape") {
      if (sel) {
        e.preventDefault();
        pick(null);
      }
      return;
    } else return;
    e.preventDefault();
    if (n >= 1 && n <= pages) pick(n);
  };
  const onClick = (e: MouseEvent) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-page]");
    if (!el) return;
    const p = Number(el.dataset.page);
    pick(p === sel ? null : p);
  };

  const rowStarts = (n: number) => Array.from({ length: Math.ceil(pages / n) }, (_, i) => i * n + 1);

  return (
    <div ref={rootRef} className={`@container flex w-full min-w-0 flex-col rounded-[20px] bg-card p-5 shadow-[var(--assistant-shadow-card)] ${THEME} ${className}`}>
      {!reduce && <style>{KEYFRAMES}</style>}

      {/* The file: its glyph, name and size, and how far the model got. */}
      <div className="grid grid-cols-[40px_minmax(0,1fr)_auto] items-start gap-x-3 @max-[28rem]:grid-cols-[40px_minmax(0,1fr)]">
        <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-[12px] bg-muted text-muted-foreground">
          <Documentation size={20} />
        </span>
        <div className="min-w-0">
          <p className="text-[15px] font-medium leading-5 tracking-[-0.01em] text-foreground [overflow-wrap:anywhere]">{name}</p>
          <p className="mt-0.5 text-[13px] leading-5 text-muted-foreground tabular-nums">
            {meta && <span className="whitespace-nowrap">{meta} · </span>}
            <span className="whitespace-nowrap">{plural(pages, "page")}</span>
          </p>
        </div>
        <span className="flex @max-[28rem]:col-start-2 @max-[28rem]:mt-2">
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span
              key={pill.label}
              initial={reduce ? false : { opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduce ? undefined : { opacity: 0, y: -4 }}
              transition={{ duration: 0.16, ease }}
              className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium leading-4 ${pill.cls}`}
            >
              {pill.icon}
              {pill.label}
            </motion.span>
          </AnimatePresence>
        </span>
      </div>

      <p className="mt-4 text-[20px] font-medium leading-7 tracking-[-0.015em] text-foreground tabular-nums [overflow-wrap:anywhere]">{headline}</p>
      <p className="mt-0.5 text-[13px] leading-5 text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
        {/* Each part stays whole; a wrapped line starts with its "·". */}
        {sub.split(" · ").map((part, i) => (
          <span key={i}>
            {i > 0 && " "}
            <span className="whitespace-nowrap @max-[20rem]:whitespace-normal">
              {i > 0 ? "· " : ""}
              {part}
            </span>
          </span>
        ))}
      </p>

      {failed ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-[12px] px-3 py-3 shadow-[inset_0_0_0_1px_var(--border)]">
          <p className="flex min-w-0 flex-1 basis-[15rem] items-start gap-2.5 text-[13px] leading-5 text-muted-foreground">
            {failure?.kind === "damaged" ? (
              <AlertCircle size={20} aria-hidden className="shrink-0 text-destructive" />
            ) : (
              <Lock size={20} aria-hidden className="shrink-0 text-muted-foreground" />
            )}
            <span className="min-w-0">
              {failure?.kind === "damaged" ? (
                <>
                  <span className="font-medium text-foreground">无法找到文档页。</span> 请重新导出文档后再上传。
                </>
              ) : (
                <>
                  <span className="font-medium text-foreground">文件已加密。</span> 请先解密再重新上传。
                </>
              )}
            </span>
          </p>
          {failure?.kind !== "damaged" && onUnlock && (
            <button type="button" onClick={onUnlock} className={`${primary} ml-auto`}>
              <Lock size={20} aria-hidden className="-ml-1 shrink-0" />
              解密
            </button>
          )}
        </div>
      ) : (
        <>
          {/* The page map: one cell per page, filled by how it was read. Row labels give each row's first page. */}
          <div className="mt-4 flex gap-1">
            <div aria-hidden className="w-7 shrink-0 py-1 text-right text-xs leading-none text-muted-foreground tabular-nums">
              {[50, 20].map((n) => (
                <div
                  key={n}
                  className={`h-full grid-cols-1 ${n === 50 ? "grid @max-[28rem]:hidden" : "hidden @max-[28rem]:grid"}`}
                  style={{ gridTemplateRows: `repeat(${Math.ceil(pages / n)}, minmax(0, 1fr))` }}
                >
                  {rowStarts(n).map((p) => (
                    <span key={p} className="flex items-center justify-end">
                      {p}
                    </span>
                  ))}
                </div>
              ))}
            </div>
            <div
              role="group"
              tabIndex={0}
              aria-label="选择页码，方向键切换，Esc 取消选择"
              aria-describedby={`${uid}-ranges`}
              onKeyDown={onKey}
              onClick={onClick}
              className={`min-w-0 flex-1 rounded-[8px] p-1 ${ring}`}
            >
              <div ref={gridRef} style={pages <= 8 ? { gridTemplateColumns: "repeat(" + pages + ",minmax(0, 2rem))" } : undefined} className="grid grid-cols-[repeat(50,minmax(0,1fr))] gap-[2px] @max-[28rem]:grid-cols-[repeat(20,minmax(0,1fr))] @max-[28rem]:gap-[3px]">
                {states.map((st, i) => {
                  const p = i + 1;
                  const on = p === sel;
                  return (
                    <span
                      key={p}
                      data-page={p}
                      className={`relative aspect-square cursor-pointer rounded-[2px] transition-[background-color,box-shadow] duration-150 @max-[28rem]:rounded-[3px] ${on ? "z-10" : ""}`}
                      style={{
                        ...cellStyle(st),
                        ...(on ? { boxShadow: "0 0 0 1.5px var(--surface), 0 0 0 3px var(--ring)" } : null),
                        ...(st === "current" && play ? { animation: "fi-beat 0.9s ease-in-out infinite" } : null),
                      }}
                    />
                  );
                })}
              </div>
            </div>
          </div>

          {/* The picked page's note, on a held line so picking never moves the card. */}
          <div className="mt-1 flex min-h-10 flex-wrap @max-[28rem]:min-h-[60px] items-center justify-between gap-x-3 gap-y-1.5 pl-8">
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.p
                key={sel ?? "none"}
                initial={reduce ? false : { opacity: 0, y: 3 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduce ? undefined : { opacity: 0 }}
                transition={{ duration: 0.16, ease }}
                className="flex min-w-0 flex-1 basis-[14rem] items-start gap-2 text-[12px] leading-5 tabular-nums"
              >
                {sel && selKind ? (
                  <>
                    <span className="grid h-5 shrink-0 place-items-center">
                      <Swatch s={selKind} size={10} />
                    </span>
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      <span className="font-medium text-foreground">第 {fmt(sel)} 页</span>
                      <span className="text-muted-foreground"> · {STATE_WORD[selKind]} · </span>
                      <span className="text-foreground">{noteFor(sel, selKind, limit, notes)}</span>
                    </span>
                  </>
                ) : (
                  <span className="text-muted-foreground">点选色块查看页面内容与读取方式</span>
                )}
              </motion.p>
            </AnimatePresence>
            {sel && selKind === "unreadable" && onRetryPage && (
              <button type="button" onClick={() => onRetryPage(sel)} className={`${secondary} ml-auto`}>
                <Refresh size={20} aria-hidden className="-ml-1 shrink-0" />
                重新读取此页
              </button>
            )}
          </div>

          {/* Pages by kind, counted from the map. */}
          <ul aria-label="各页读取情况" className="mt-2 flex flex-col">
            {KINDS.filter((k) => byKind[k].length).map((k) => {
              const list = byKind[k];
              const n = list.length;
              return (
                <li
                  key={k}
                  className="grid grid-cols-[12px_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0 border-t border-[var(--border)] py-2 text-[13px] leading-5 tabular-nums @min-[28rem]:grid-cols-[12px_minmax(0,1fr)_minmax(0,14rem)_2.5rem]"
                >
                  <Swatch s={k} />
                  <span className={n ? "text-foreground" : "text-muted-foreground"}>{KIND_LABEL[k]}</span>
                  <span className="col-start-2 row-start-2 text-[12px] text-muted-foreground [overflow-wrap:anywhere] @min-[28rem]:col-start-3 @min-[28rem]:row-start-1 @min-[28rem]:text-right">
                    第 {pageRuns(list)} 页
                  </span>
                  <span className={`col-start-3 row-start-1 text-right font-medium @min-[28rem]:col-start-4 ${n ? "text-foreground" : "text-muted-foreground"}`}>{fmt(n)}</span>
                </li>
              );
            })}
          </ul>

          {/* One slot for the limit: while reading it says where the limit is; once read, what was missed and how to get it. */}

        </>
      )}

      {source && (
        <div className="mt-auto pt-4">
          <p className="flex items-center gap-1.5 border-t border-[var(--border)] pt-3 text-[12px] leading-4 text-muted-foreground">
            <span
              aria-hidden
              className="size-1.5 shrink-0 rounded-full"
              style={{ background: failed ? "var(--destructive)" : parsing ? "var(--fi-ai-dot)" : partly ? "var(--warning)" : "var(--success)" }}
            />
            {source}
          </p>
        </div>
      )}

      <ul id={`${uid}-ranges`} className="sr-only">
        {KINDS.filter((k) => byKind[k].length).map((k) => (
          <li key={k}>
            {KIND_LABEL[k]}: {plural(byKind[k].length, "page")}，页码 {pageRuns(byKind[k])}
          </li>
        ))}
        {parsing && <li>正在读取第 {s.current} 页</li>}
      </ul>
      <p role="status" className="sr-only">
        {sel && selKind ? `第 ${sel} 页 ${STATE_WORD[selKind]}. ${noteFor(sel, selKind, limit, notes)}` : announce}
      </p>
    </div>
  );
}
