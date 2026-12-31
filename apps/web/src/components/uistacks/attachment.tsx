// UI Stacks Pro · https://uistacks.dev/components/attachment · localized for this application

"use client";

import { useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { AnimatePresence, motion, useIsPresent, useReducedMotion, useReducedMotionConfig } from "motion/react";
import { CircleAlert, LoaderCircle, X } from "lucide-react";

export type FileKind = "pdf" | "doc" | "xls" | "csv" | "png" | "zip" | "json";

export interface AttachmentProps {
  name: string;
  kind?: FileKind;
  /** An image URL: shows a thumbnail instead of the file glyph. */
  thumbnail?: string;
  status?: "default" | "uploading" | "error";
  /** 0–100 while uploading. */
  progress?: number;
  /** Without it, the × removes the chip by itself. */
  onRemove?: () => void;
  /** Shows Retry on a failed upload. */
  onRetry?: () => void;
  className?: string;
}

const noSubscribe = () => () => {};
/** Reduced motion, read only after hydration so the server and the first client render match. */
function useReduce() {
  const reducedByConfig = useReducedMotionConfig();
  const prefers = Boolean(useReducedMotion() || reducedByConfig);
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);
  return hydrated && prefers;
}

const ring = "outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--background)]";

// File-type hues are the one place colour labels a kind (as in the Figma kit). Dark gets lighter tints so the glyph
// keeps its colour on the Dark surface. The label is the glyph's tooltip: at 16 px it can't be drawn legibly.
const KIND: Record<FileKind, { label: string; tone: string }> = {
  pdf: { label: "PDF", tone: "text-[#dd2631] dark:text-[#f87171]" },
  doc: { label: "DOC", tone: "text-[#1e6af1] dark:text-[#6ea8ff]" },
  xls: { label: "XLS", tone: "text-[#008437] dark:text-[#4cc77f]" },
  csv: { label: "CSV", tone: "text-[#0f766e] dark:text-[#2dd4bf]" },
  png: { label: "PNG", tone: "text-[#d6338a] dark:text-[#f472b6]" },
  zip: { label: "ZIP", tone: "text-[#b45309] dark:text-[#f0b232]" },
  json: { label: "JSON", tone: "text-[#0e7490] dark:text-[#38bdf8]" },
};

function Glyph({ kind }: { kind: FileKind }) {
  const k = KIND[kind];
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden className={k.tone}>
      <title>{k.label}</title>
      <path d="M4.5 1.5h4.8l3.2 3.2v8.3a1.5 1.5 0 0 1-1.5 1.5h-6.5A1.5 1.5 0 0 1 3 13V3a1.5 1.5 0 0 1 1.5-1.5Z" fill="currentColor" fillOpacity=".12" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
      <path d="M9.3 1.5v3.2h3.2" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
      <rect x="5.25" y="9" width="5.5" height="2.5" rx="1" fill="currentColor" />
    </svg>
  );
}

/** Two things that take turns: the old one is gone before the new one can be read, and it takes no press on its way out. */
const comes = (reduce: boolean) => ({ opacity: 1, pointerEvents: "inherit" as const, transition: reduce ? { duration: 0 } : { duration: 0.16, delay: 0.08 } });
const goes = (reduce: boolean) => ({ opacity: 0, pointerEvents: "none" as const, transition: { duration: reduce ? 0 : 0.1 } });

/** Room for the percent or for Retry: the new one comes when the old one is gone, and the chip eases to its width. */
function Slot({ id, reduce, children }: { id: string; reduce: boolean; children: ReactNode }) {
  const inside = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState<number>();
  useLayoutEffect(() => {
    const el = inside.current;
    if (!el) return;
    // Without an offsetParent the chip is hidden, so the last width stays.
    const look = new ResizeObserver(([e]) => el.offsetParent && setWidth(e.contentRect.width));
    look.observe(el);
    return () => look.disconnect();
  }, []);
  return (
    // The gap in front of it belongs to the room, so an empty one leaves none. Around it there is place for the focus ring.
    <span className={`-ml-2 flex shrink-0 [clip-path:inset(-4px)] ${reduce ? "" : "transition-[width] duration-[240ms] ease-[cubic-bezier(0.4,0,0.1,1)]"}`} style={{ width }}>
      <span ref={inside} className="grid w-max shrink-0 items-center">
        <AnimatePresence initial={false}>
          {children && (
            <motion.span key={id} className="col-start-1 row-start-1 flex pl-2" initial={{ opacity: 0 }} animate={comes(reduce)} exit={goes(reduce)}>
              {children}
            </motion.span>
          )}
        </AnimatePresence>
      </span>
    </span>
  );
}

export function Attachment({ name, kind = "pdf", thumbnail, status = "default", progress = 0, onRemove, onRetry, className = "" }: AttachmentProps) {
  const failed = status === "error";
  const uploading = status === "uploading";
  const pct = Math.min(100, Math.max(0, progress));
  const reduce = useReduce();
  const here = useIsPresent();
  // Announce the start and the end of an upload (never each percent).
  const [prevStatus, setPrevStatus] = useState(status);
  const [announce, setAnnounce] = useState("");
  const box = useRef<HTMLSpanElement>(null);
  // Set while the chip closes up by itself: the gap that has to go with it.
  const [closing, setClosing] = useState<number>();
  const [removed, setRemoved] = useState(false);
  const remove = (e: MouseEvent) => {
    // The second half of a double click: by now the next chip can stand under the pointer.
    if (e.detail > 1) return;
    if (onRemove) return onRemove();
    const el = box.current!;
    if (el.contains(document.activeElement)) {
      // To the chip beside it, or to a button that stands there.
      const near = [el.nextElementSibling, el.previousElementSibling].map((x) => (x?.matches("button") ? (x as HTMLElement) : x?.querySelector<HTMLElement>("[data-remove]"))).find(Boolean);
      near?.focus({ preventScroll: true });
    }
    setClosing(parseFloat(getComputedStyle(el.parentElement!).columnGap) || 0);
  };
  if (prevStatus !== status) {
    setPrevStatus(status);
    setAnnounce(status === "uploading" ? `正在上传 ${name}` : status === "error" ? `${name} 上传失败` : prevStatus === "uploading" ? `${name} 已上传` : "");
  }
  // Retry goes once the upload runs again, so the chip takes the keyboard focus. Not its ×, which a second Enter would press.
  const retry = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!retry.current) return;
    if (!failed && retry.current === document.activeElement) box.current?.focus({ preventScroll: true });
    retry.current.inert = !failed;
  }, [failed]);
  // The second half of a double press doesn't upload it twice when the app answers late.
  const tried = useRef(-Infinity);
  const again = (e: MouseEvent) => {
    if (e.detail && e.timeStamp - tried.current < 500) return;
    tried.current = e.timeStamp;
    onRetry?.();
  };
  if (removed) return null;
  return (
    <motion.span
      ref={box}
      tabIndex={-1}
      layout={reduce ? false : "position"}
      inert={!here || closing !== undefined}
      initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.94 }}
      // Closing up, it fades first and then gives its room and its gap to the chips beside it.
      animate={closing === undefined ? { opacity: 1, scale: 1 } : { opacity: 0, width: 0, paddingLeft: 0, paddingRight: 0, marginRight: -closing }}
      // Taken out by the app, it is gone before the chips beside it glide together.
      exit={{ opacity: 0, scale: reduce ? 1 : 0.94, transition: { duration: reduce ? 0 : 0.1 } }}
      transition={closing === undefined ? { type: "spring", stiffness: 520, damping: 32 } : reduce ? { duration: 0 } : { duration: 0.2, delay: 0.08, ease: [0.4, 0, 0.1, 1], opacity: { duration: 0.1 } }}
      onAnimationComplete={() => closing !== undefined && setRemoved(true)}
      className={`relative isolate inline-flex h-8 max-w-full items-center gap-2 rounded-full bg-card pl-2 pr-1 text-sm outline-none transition-[box-shadow] ${
        failed ? "shadow-[0_0_0_1px_color-mix(in_srgb,var(--destructive)_45%,transparent)]" : "shadow-[var(--assistant-shadow-control)]"
      } ${closing === undefined ? "" : "overflow-hidden"} ${className}`}
    >
      {/* The upload bar: a quiet fill behind the name that springs to the percent. */}
      <AnimatePresence initial={false}>
        {uploading && (
          <motion.span key="bar" aria-hidden initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-full">
            <motion.span
              className="absolute inset-0 origin-left bg-muted"
              initial={false}
              animate={{ scaleX: pct / 100 }}
              transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 160, damping: 26 }}
            />
          </motion.span>
        )}
      </AnimatePresence>
      <span className="grid size-5 shrink-0 [&>*]:col-start-1 [&>*]:row-start-1">
        <AnimatePresence initial={false}>
          <motion.span
            key={status}
            initial={reduce ? { opacity: 0 } : { scale: 0.5, opacity: 0 }}
            animate={{ scale: 1, ...comes(reduce) }}
            exit={{ scale: reduce ? 1 : 0.5, ...goes(reduce) }}
            className="grid size-5 place-items-center"
          >
            {uploading ? (
              <LoaderCircle size={16} strokeWidth={1.75} className="motion-safe:animate-spin text-foreground" />
            ) : failed ? (
              <CircleAlert size={16} strokeWidth={1.5} className="text-destructive" />
            ) : thumbnail ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={thumbnail} alt="" className="size-5 rounded-[5px] object-cover" />
            ) : (
              <Glyph kind={kind} />
            )}
          </motion.span>
        </AnimatePresence>
      </span>
      <span className={`truncate transition-colors ${uploading ? "text-muted-foreground" : "text-foreground"}`}>
        {name}
        {uploading && <span className="sr-only">，正在上传</span>}
        {failed && <span className="sr-only">，上传失败</span>}
      </span>
      <Slot id={status} reduce={reduce}>
        {uploading ? (
          <span
            role="progressbar"
            aria-label={`正在上传 ${name}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct ? Math.round(pct) : undefined}
            className="shrink-0 text-[13px] tabular-nums text-muted-foreground"
          >
            {pct ? Math.round(pct) + "%" : "上传中"}
          </span>
        ) : failed && onRetry ? (
          <button ref={retry} type="button" onClick={again} onKeyDown={(e) => e.repeat && e.key === "Enter" && e.preventDefault()} className={`h-6 shrink-0 rounded-full bg-muted px-2 text-[13px] font-medium text-foreground transition-colors hover:bg-track ${ring}`}>
            重试
          </button>
        ) : null}
      </Slot>
      <button type="button" hidden={!onRemove} disabled={!onRemove} data-remove="" onClick={remove} onKeyDown={(e) => e.repeat && e.key === "Enter" && e.preventDefault()} aria-label={`移除附件${name}`} className={`grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground ${ring}`}>
        <X size={16} strokeWidth={1.5} />
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {announce}
      </span>
    </motion.span>
  );
}
