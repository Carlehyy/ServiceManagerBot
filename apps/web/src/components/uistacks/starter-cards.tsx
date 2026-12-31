// UI Stacks Pro · https://uistacks.dev/components/starter-cards · localized for this application
"use client";

import { useRef, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { motion, useReducedMotion, useReducedMotionConfig } from "motion/react";

/* The AI mark: an outlined 4-point star, a small filled star and a dot, in violet. */
function AiSparkle({ size = 20, className = "", tone = "text-primary" }: { size?: number; className?: string; tone?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden className={`shrink-0 ${tone} ${className}`}>
      <path
        d="M8.88033 4.82409C9.43217 8.42571 11.509 10.5025 15.1106 11.0544C11.509 11.6062 9.43217 13.683 8.88033 17.2846C8.32849 13.683 6.25168 11.6062 2.65007 11.0544C6.25168 10.5025 8.32849 8.42571 8.88033 4.82409Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M15.6334 2.03572C15.8658 3.40089 16.6645 4.19958 18.0297 4.43198C16.6645 4.66437 15.8658 5.46306 15.6334 6.82823C15.401 5.46306 14.6023 4.66437 13.2372 4.43198C14.6023 4.19958 15.401 3.40089 15.6334 2.03572Z"
        fill="currentColor"
      />
      <circle cx="16.2434" cy="14.3655" r="0.915" fill="currentColor" />
    </svg>
  );
}

const noSubscribe = () => () => {};
/** Reduced motion, read only after hydration so the server and the first client render match. */
function useReduce() {
  const prefers = useCalm();
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);
  return hydrated && prefers;
}
/** The same setting from the first browser render on, for what neither the server nor the first render draws: how long an entrance takes. */
function useCalm() {
  const reducedByConfig = useReducedMotionConfig();
  return Boolean(useReducedMotion() || reducedByConfig);
}

export interface StarterItem {
  id: string;
  /** The prompt the card sends, e.g. "Summarize yesterday's Zoom calls". */
  prompt: string;
  /** The app it uses, under the prompt on cards. */
  app?: string;
  /** A 20 px glyph or app mark, shown bare in the 32 px tile (the tile draws the background). */
  icon?: ReactNode;
}

export interface StarterCardsProps {
  items: StarterItem[];
  /** Two columns in the workspace, compact rows in the floating window. */
  layout?: "card" | "row";
  onSelect?: (item: StarterItem) => void;
  disabled?: boolean;
  className?: string;
}

const focusRing = "outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--background)]";
const spring = { type: "spring", stiffness: 420, damping: 34 } as const;

export function StarterCards({ items, layout = "card", onSelect, disabled = false, className = "" }: StarterCardsProps) {
  const reduce = Boolean(useReduce());
  const calm = useCalm();
  const ref = useRef<HTMLDivElement>(null);
  const card = layout === "card";

  // Arrow keys move between the starters; in the grid, up and down jump a row.
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(ref.current?.querySelectorAll<HTMLElement>("[data-starter]") ?? []);
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    let cols = 1;
    if (card && items.length > 1) {
      const top = items[0].offsetTop;
      cols = items.filter((el) => el.offsetTop === top).length;
    }
    const moves: Record<string, number> = card
      ? { ArrowRight: at + 1, ArrowLeft: at - 1, ArrowDown: at + cols, ArrowUp: at - cols, Home: 0, End: items.length - 1 }
      : { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 };
    const to = moves[e.key];
    if (to === undefined) return;
    e.preventDefault();
    items[Math.max(0, Math.min(items.length - 1, to))]?.focus();
  };

  return (
    <div
      ref={ref}
      role="group"
      aria-label="试试这样问"
      onKeyDown={onKey}
      className={card ? `@container mx-auto grid w-full max-w-[964px] grid-cols-2 gap-3 ${className}` : `flex w-full flex-col gap-1 ${className}`}
    >
      {items.map((it, i) => (
        <motion.button
          key={it.id}
          type="button"
          data-starter
          disabled={disabled}
          onClick={() => onSelect?.(it)}
          initial={{ opacity: 0, y: reduce ? 0 : 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={calm ? { duration: 0 } : { ...spring, delay: i * 0.05 }}
          whileHover={reduce || !card ? undefined : { y: -2 }}
          whileTap={reduce ? undefined : { scale: 0.97 }}
          className={`text-left transition-colors disabled:pointer-events-none disabled:opacity-50 ${focusRing} ${
            card
              ? "flex min-h-[108px] flex-col rounded-[20px] @max-[400px]:min-h-0 bg-card p-4 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--foreground)_10%,transparent)] hover:bg-muted in-data-[look=glass]:bg-transparent in-data-[look=glass]:hover:bg-transparent"
              : "flex min-h-11 items-center gap-3 rounded-[12px] px-2 py-1.5 hover:bg-muted"
          }`}
        >
          {/* White tile with a hairline for an app glyph (no grey fill); the soft violet AI tile only for the sparkle fallback. */}
          <span
            className={`grid size-8 shrink-0 place-items-center rounded-[10px] [&_svg]:size-5 ${
              it.icon ? "bg-card text-foreground shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--foreground)_10%,transparent)]" : "bg-accent text-accent-foreground"
            }`}
          >
            {it.icon ?? <AiSparkle size={20} />}
          </span>
          {card ? (
            <>
              <span className="mt-3 text-balance wrap-anywhere text-[14px] leading-5 text-foreground">{it.prompt}</span>
              {it.app && <span className="mt-auto truncate pt-3 text-[12px] leading-4 text-muted-foreground">{it.app}</span>}
            </>
          ) : (
            <>
              <span className="min-w-0 flex-1 text-balance text-[14px] leading-5 text-foreground">{it.prompt}</span>
              {it.app && <span className="shrink-0 text-[12px] leading-4 text-muted-foreground">{it.app}</span>}
            </>
          )}
        </motion.button>
      ))}
    </div>
  );
}
