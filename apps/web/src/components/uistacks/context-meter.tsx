// UI Stacks Pro · https://uistacks.dev/components/context-meter · localized for this application
"use client";

import { useSyncExternalStore } from "react";
import { motion, useReducedMotion, useReducedMotionConfig } from "motion/react";
import { Gauge } from "lucide-react";

const noSubscribe = () => () => {};
/** Reduced motion, read only after hydration so the server and the first client render match. */
function useReduce() {
  const reducedByConfig = useReducedMotionConfig();
  const prefers = Boolean(useReducedMotion() || reducedByConfig);
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);
  return hydrated && prefers;
}

export interface ContextPart {
  label: string;
  value: number;
}

// Parts are steps of one blue, light to dark, so the bar reads as one quantity.
const SHADES = [
  "bg-[color-mix(in_srgb,var(--series-1,var(--ring))_30%,transparent)]",
  "bg-[color-mix(in_srgb,var(--series-1,var(--ring))_48%,transparent)]",
  "bg-[color-mix(in_srgb,var(--series-1,var(--ring))_70%,transparent)]",
  "bg-[var(--series-1,var(--ring))]",
];
const fmt = (n: number) => n.toLocaleString("zh-CN");
/** Words for the warning and danger colours, for screen readers. */
const levelText = (pct: number) => (pct >= 100 ? "，已用尽" : pct >= 95 ? "，即将用尽" : pct >= 80 ? "，用量较高" : "");

export function ContextMeter({ parts, total, note }: { parts: ContextPart[]; total: number; note?: string }) {
  const reduce = useReduce();
  const used = parts.reduce((a, p) => a + p.value, 0);
  const pct = total > 0 ? used / total * 100 : 0;
  const level = pct >= 95 ? "text-destructive" : pct >= 80 ? "text-warning-foreground dark:text-warning" : "text-muted-foreground";
  return (
    <div className="min-w-0">
      <p className="flex items-center gap-2.5">
        <Gauge size={20} strokeWidth={1.5} className="text-foreground" />
        <span className="text-base font-medium text-foreground">上下文容量</span>
        <span className={`ml-auto text-[15px] tabular-nums ${level}`}>
          {pct > 0 && pct < 0.05 ? "<0.1" : +pct.toFixed(1)}%<span className="sr-only">{levelText(pct)}</span>
        </span>
      </p>
      <p className="mt-3 flex items-baseline gap-2">
        <span className="text-xl font-medium tabular-nums tracking-[-0.01em] text-foreground">{fmt(used)}</span>
        <span className="text-base text-muted-foreground">/ {fmt(total)} Token</span>
      </p>
      <div
        role="meter"
        aria-label="已用上下文"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(100, pct)}
        aria-valuetext={`${fmt(used)} / ${fmt(total)} Token`}
        className="mt-3 flex h-2 gap-[3px] overflow-hidden rounded-full bg-muted"
      >
        {parts.map((p, i) => (
          <motion.span
            key={p.label}
            className={`h-full first:rounded-l-full ${SHADES[i % SHADES.length]}`}
            initial={reduce ? false : { width: 0 }}
            animate={{ width: `${total > 0 ? (p.value / total) * 100 : 0}%` }}
            transition={reduce ? { duration: 0 } : { duration: 0.7, delay: 0.08 * i, ease: [0.22, 1, 0.36, 1] }}
          />
        ))}
      </div>
      <dl className="mt-3 grid grid-cols-1 gap-x-5 gap-y-2.5 text-[15px]">
        {parts.map((p, i) => (
          // The dot and the number never shrink; a long label ("Conversation") truncates instead of pushing the
          // number out of the card.
          <div key={p.label} className="flex min-w-0 items-center gap-2">
            <span className={`size-2 shrink-0 rounded-full ${SHADES[i % SHADES.length]}`} />
            <dt className="min-w-0 truncate text-muted-foreground">{p.label}</dt>
            <dd className="ml-auto shrink-0 pl-1 tabular-nums text-foreground">{used ? +(p.value / used * 100).toFixed(1) : 0}% · {fmt(p.value)}</dd>
          </div>
        ))}
      </dl>
      {note && <p className="mt-4 text-[15px] text-muted-foreground">{note}</p>}
    </div>
  );
}
