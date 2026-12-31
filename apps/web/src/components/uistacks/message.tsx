// UI Stacks Pro · https://uistacks.dev/components/message · localized for this application
"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { motion, useReducedMotion, useReducedMotionConfig } from "motion/react";

const noSubscribe = () => () => {};
/** A message that turns up in the chat comes in. In a page that opens with it, it is simply there. */
const useArrived = () => useSyncExternalStore(noSubscribe, () => true, () => false);

// The host renders rich answers and actions. Keep the original user text, including line breaks.
export function Message({ role, content, avatar, name, className = "" }: {
  role: "user" | "assistant"; content: ReactNode; avatar?: ReactNode; name?: string; className?: string;
}) {
  const reducedByConfig = useReducedMotionConfig();
  const reduce = Boolean(useReducedMotion() || reducedByConfig);
  const arrived = useArrived();
  if (role === "user") {
    return (
      <motion.div
        initial={arrived && !reduce && { opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: "spring", stiffness: 420, damping: 34 }}
        className={`flex items-start justify-end gap-2.5 ${className}`}
      >
        <div className="flex min-w-0 max-w-[80%] flex-col items-end gap-2">
          {content && <p className="max-w-full whitespace-pre-wrap wrap-anywhere rounded-[20px] bg-muted px-4 py-2.5 assistant-question text-foreground">{content}</p>}
        </div>
        {avatar && <span className="flex shrink-0">{avatar}</span>}
      </motion.div>
    );
  }
  return (
    <div className={`flex min-w-0 flex-col gap-2.5 ${className}`}>
      {(avatar || name) && <div className="flex items-center gap-2.5">
        {avatar}
        {name && <span className="text-[15px] font-medium text-foreground">{name}</span>}
      </div>}
      {content}
    </div>
  );
}
