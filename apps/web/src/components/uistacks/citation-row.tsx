// UI Stacks Pro · https://uistacks.dev/components/citation-row · localized for this application
"use client";

import { useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion, useReducedMotionConfig } from "motion/react";
import { ChevronDown } from "lucide-react";

const noSubscribe = () => () => {};
/** The logos come in when the row turns up later, under a new answer for example. In a page that opens with it, they are simply there. */
const useArrived = () => useSyncExternalStore(noSubscribe, () => true, () => false);
/** Reduced motion, read only after hydration so the server and the first client render match. */
function useReduce() {
  const prefers = useCalm();
  const hydrated = useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
  return hydrated && prefers;
}

/** The same setting from the first browser render on, for what neither the server nor the first render draws: how long an entrance takes. */
function useCalm() {
  const reducedByConfig = useReducedMotionConfig();
  return Boolean(useReducedMotion() || reducedByConfig);
}

const focusRing = "outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--background)]";
const spring = { type: "spring", stiffness: 420, damping: 34 } as const;

// Keep the source trigger and disclosure, but let the host render authenticated source details.
export function CitationRow({ icons, label: text, children }: { icons: ReactNode[]; label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const id = useId();
  const reduce = useReduce();
  const calm = useCalm();
  const arrived = useArrived();
  return (
    <div data-sources-open={open} className="flex min-w-0 flex-col items-start"
      // Escape closes the list from the chip too, not only from inside the list. A key that is held down presses once.
      onKeyDown={(e) => {
        if (e.repeat && e.key === "Enter") return e.preventDefault();
        if (e.key !== "Escape" || !open) return;
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }}
    >
      <motion.button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-controls={open ? `${id}-list` : undefined}
        onClick={() => setOpen(!open)}
        whileTap={{ scale: reduce ? 1 : 0.97 }}
        className={`group inline-flex h-8 items-center gap-2 rounded-full pl-1 pr-2.5 text-[13px] leading-5 transition-colors ${focusRing} ${
          open ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground"
        }`}
      >
        <span className="flex items-center pl-0.5">
          {icons.map((icon, i) => (
            <motion.span
              key={i}
              className="flex"
              style={{ marginLeft: i === 0 ? 0 : 4 }}
              initial={arrived && !reduce && { opacity: 0, x: -4 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ ...spring, delay: reduce ? 0 : i * 0.04 }}
            >
              {icon}
            </motion.span>
          ))}
        </span>
        <span className="whitespace-nowrap">{text}</span>
        <motion.span className="flex text-muted-foreground" animate={{ rotate: open ? 180 : 0 }} transition={calm ? { duration: 0 } : spring}>
          <ChevronDown size={16} strokeWidth={1.5} />
        </motion.span>
      </motion.button>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="list"
            id={`${id}-list`}
            // A share of a grid row, not a measured height, so the page holds still when this closes above what is being read.
            initial={{ gridTemplateRows: reduce ? "1fr" : "0fr" }}
            animate={{ gridTemplateRows: "1fr" }}
            exit={{ gridTemplateRows: reduce ? "1fr" : "0fr" }}
            transition={{ duration: reduce ? 0 : 0.2 }}
            className="grid w-full grid-cols-[minmax(0,1fr)] overflow-hidden"
          >
            <div className="flex min-h-0 flex-col gap-2 p-1">{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
