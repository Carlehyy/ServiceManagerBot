// UI Stacks Pro · https://uistacks.dev/components/jump-to-latest · localized for this application

"use client";

import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from "react";
import { AnimatePresence, motion, useReducedMotion, useReducedMotionConfig } from "motion/react";
import { ArrowDown } from "lucide-react";

const noSubscribe = () => () => {};
/** Reduced motion, read only after hydration so the server and the first client render match. */
function useReduce() {
  const reducedByConfig = useReducedMotionConfig();
  const prefers = Boolean(useReducedMotion() || reducedByConfig);
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);
  return hydrated && prefers;
}

export interface JumpToLatestProps {
  /** The messages. The area watches its own height, so a streaming answer needs no extra calls. */
  children: ReactNode;
  /** Restore a reading position. User sends explicitly resume following. */
  initialTop?: number;
  jumpKey?: number;
  replyKey?: string;
  remember?: (top: number | undefined) => void;
  /** Height of the scroll area. Default 360. */
  height?: number | string;
  /** Px from the bottom where scrolling back down picks the stream up again. Default 48. */
  threshold?: number;
  /** Fires when the area stops following the newest text (you scrolled up) or starts again. */
  onFollowingChange?: (following: boolean) => void;
  /** The scrolling element, for your own scroll calls. */
  viewportRef?: Ref<HTMLDivElement>;
  labels?: { jump?: string; newReply?: string };
  /** Label of the scroll region for screen readers. Default "Conversation". */
  "aria-label"?: string;
  className?: string;
}

const ring = "outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--background)]";
const bouncy = { type: "spring", stiffness: 600, damping: 26 } as const;

/* The AI mark, small: a 4-point star and a dot, in violet. */
function AiSparkle({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden className="shrink-0 text-primary">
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

/**
 * A chat scroll area that follows a streaming answer: it glides to the newest line, lets go the moment you scroll
 * up, and offers a Jump to latest button that stretches into a "New reply" pill when more text arrives below.
 */
export function JumpToLatest({ children, initialTop, jumpKey, replyKey, remember, height = 360, threshold = 48, onFollowingChange, viewportRef, labels, "aria-label": ariaLabel = "助理消息", className = "" }: JumpToLatestProps) {
  const reduce = useReduce();
  const box = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(initialTop === undefined);
  const [unseen, setUnseen] = useState(false);
  const live = useRef({ following: initialTop === undefined, lastTop: 0, raf: 0, reduce: false });
  const touchY = useRef(0);
  // A reflow can clamp scrollTop before ResizeObserver runs, then grow the range
  // again in the same frame. That first scroll event is not a reader scrolling up.
  const lastRange = useRef(0);
  // An image, expanded receipt or preview reflow is not a new message.
  const previousReply = useRef(replyKey);
  useLayoutEffect(() => {
    if (replyKey !== previousReply.current && !live.current.following) setUnseen(true);
    previousReply.current = replyKey;
  }, [replyKey]);
  const notify = useRef(onFollowingChange);
  useEffect(() => {
    notify.current = onFollowingChange;
    live.current.reduce = reduce;
  });
  const copy = { jump: "回到最新消息", newReply: "有新回复", ...labels };

  // Share the scrolling element with the caller's ref.
  useImperativeHandle(viewportRef, () => box.current as HTMLDivElement, []);

  const follow = (on: boolean) => {
    const s = live.current;
    if (s.following === on) return;
    s.following = on;
    setFollowing(on);
    if (on) setUnseen(false);
    notify.current?.(on);
  };

  /** Glide to the bottom: each frame closes part of the gap, so streamed lines arrive without jumps. */
  const glide = (instant = false) => {
    const el = box.current;
    const s = live.current;
    if (!el) return;
    cancelAnimationFrame(s.raf);
    if (instant || s.reduce) {
      el.scrollTop = el.scrollHeight;
      s.lastTop = el.scrollTop;
      return;
    }
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const target = el.scrollHeight - el.clientHeight;
      const gap = target - el.scrollTop;
      if (!s.following || gap < 0.5) return;
      const before = el.scrollTop;
      el.scrollTop += Math.max(1, gap * (1 - Math.exp(-dt * 14)));
      if (before === el.scrollTop) return;
      s.lastTop = el.scrollTop;
      s.raf = requestAnimationFrame(step);
    };
    s.raf = requestAnimationFrame(step);
  };

  const lastJump = useRef(jumpKey);
  useLayoutEffect(() => {
    if (lastJump.current === jumpKey) return;
    lastJump.current = jumpKey;
    follow(true);
    glide(true);
  }, [jumpKey]);

  useLayoutEffect(() => {
    const el = box.current;
    const inner = content.current;
    if (!el || !inner) return;
    const s = live.current;
    el.scrollTop = initialTop ?? el.scrollHeight;
    s.lastTop = el.scrollTop;
    lastRange.current = el.scrollHeight - el.clientHeight;
    const ro = new ResizeObserver((entries) => {
      if (!inner.offsetWidth || !el.clientHeight) return;
      const range = el.scrollHeight - el.clientHeight;
      const resized = entries.some(entry => entry.target === el);
      const clamped = el.scrollTop < s.lastTop - 1;
      const grew = range > lastRange.current;
      lastRange.current = range;
      if (!s.following) return;
      // Snap for viewport changes and clamping, animate incoming content only.
      glide(resized || clamped || !grew);
    });
    ro.observe(inner);
    ro.observe(el);
    return () => {
      remember?.(s.following ? undefined : s.lastTop);
      ro.disconnect();
      cancelAnimationFrame(s.raf);
    };
  }, []);

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    const s = live.current;
    if (!el.clientHeight) return;
    const range = el.scrollHeight - el.clientHeight;
    const gap = range - el.scrollTop;
    if (s.following && range !== lastRange.current && el.scrollTop < s.lastTop - 1) {
      lastRange.current = range;
      glide(true);
      return;
    }
    // Moving up (by wheel, touch, keys or the scrollbar) lets go; coming back near the bottom follows again.
    if (el.scrollTop < s.lastTop - 1 && gap > 4) {
      cancelAnimationFrame(s.raf);
      follow(false);
    } else if ((el.scrollTop > s.lastTop || gap <= 2) && gap <= threshold) follow(true);
    s.lastTop = el.scrollTop;
  };

  // Intent to read back up lets go at once, before the scroll lands, so the glide never pulls against the reader.
  const letGo = () => {
    cancelAnimationFrame(live.current.raf);
    const el = box.current;
    if (el && el.scrollTop > 0 && el.scrollHeight - el.clientHeight > 4) follow(false);
  };

  const jump = () => {
    const el = box.current;
    if (!el) return;
    live.current.following = true;
    setFollowing(true);
    setUnseen(false);
    notify.current?.(true);
    glide(reduce);
  };

  return (
    <div className={`relative w-full ${className}`}>
      <div
        ref={box}
        onScroll={onScroll}
        onWheel={(e) => {
          if (e.deltaY < 0) letGo();
        }}
        onTouchStart={(e) => {
          touchY.current = e.touches[0]?.clientY ?? 0;
        }}
        onTouchMove={(e) => {
          const y = e.touches[0]?.clientY ?? 0;
          // A finger moving down drags the content down: that is reading back up.
          if (y > touchY.current + 2) letGo();
          touchY.current = y;
        }}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && ["ArrowUp", "PageUp", "Home"].includes(e.key)) letGo();
        }}
        role="log"
        aria-label={ariaLabel}
        aria-live="off"
        tabIndex={0}
        // relative: absolutely placed bits inside messages (screen-reader text) stay in this scroller, not the page around it.
        className={`relative overflow-y-auto overscroll-contain rounded-[inherit] [scrollbar-width:thin] ${ring}`}
        style={{ height, overflowAnchor: following ? "none" : "auto" }}
      >
        <div ref={content}>{children}</div>
      </div>

      {/* The button sits outside the scroller, so its shadow and spring are never clipped. */}
      <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
        <AnimatePresence>
          {!following && (
            <motion.button
              type="button"
              layout={!reduce}
              onClick={jump}
              aria-label={unseen ? `${copy.newReply}. ${copy.jump}` : copy.jump}
              initial={reduce ? { opacity: 0 } : { opacity: 0, y: 18, scale: 0.6 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={reduce ? { opacity: 0 } : { opacity: 0, y: 14, scale: 0.7, transition: { duration: 0.16 } }}
              transition={reduce ? { duration: 0.12 } : bouncy}
              whileTap={reduce ? undefined : { scale: 0.94 }}
              // A hairline ring and a soft lift (in every look, including flat ones), so it reads over the text it floats on.
              style={{ borderRadius: 999, boxShadow: "0 0 0 1px color-mix(in srgb, var(--foreground) 10%, transparent), 0 1px 2px rgb(0 0 0 / 0.06), 0 8px 20px -6px rgb(0 0 0 / 0.2)" }}
              className={`pointer-events-auto relative isolate flex h-9 items-center overflow-hidden bg-card text-[14px] font-medium text-foreground before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:bg-foreground before:opacity-0 before:transition-opacity active:before:opacity-[0.08] ${unseen ? "gap-2 pl-3 pr-3.5" : "w-9 justify-center"} ${ring}`}
            >
              <AnimatePresence initial={false} mode="popLayout">
                {unseen ? (
                  <motion.span
                    key="new"
                    layout={reduce ? false : "position"}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0, transition: { duration: 0.1 } }}
                    transition={{ duration: 0.25, delay: 0.06 }}
                    className="flex items-center gap-2 whitespace-nowrap"
                  >
                    <AiSparkle />
                    {copy.newReply}
                    <span aria-hidden className="text-muted-foreground">
                      ·
                    </span>
                    <span className="text-muted-foreground">{copy.jump}</span>
                  </motion.span>
                ) : null}
              </AnimatePresence>
              <motion.span layout={reduce ? false : "position"} className="grid place-items-center">
                <motion.span
                  className="grid"
                  animate={unseen && !reduce ? { y: [0, 2.5, 0] } : { y: 0 }}
                  transition={unseen && !reduce ? { duration: 1.1, repeat: 2, ease: "easeInOut" } : { duration: 0.2 }}
                >
                  <ArrowDown size={16} strokeWidth={1.75} className={unseen ? "text-muted-foreground" : "text-foreground"} />
                </motion.span>
              </motion.span>
            </motion.button>
          )}
        </AnimatePresence>
      </div>

      <span className="sr-only" role="status" aria-live="polite">
        {!following && unseen ? copy.newReply : ""}
      </span>
    </div>
  );
}
