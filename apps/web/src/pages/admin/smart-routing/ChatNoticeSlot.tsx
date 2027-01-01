import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

export type NoticeTarget = (node: HTMLDivElement | null) => void

// Give the transcript three shares and the notice at most two of the space
// remaining after the header and composer. A short card gives unused space back.
export const transcriptSpace = 'min-h-16 flex-[3]'

export function ChatNoticeSlot({ register, className, welcome, children }: {
  children?: ReactNode
  register: NoticeTarget
  className?: string
  welcome?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const slot = ref.current!
    // The mobile roster and assistant side panes hide the conversation with CSS.
    // Observe the conversation itself because the empty slot has no dimensions.
    const conversation = slot.parentElement!
    const update = () => register(conversation.clientWidth ? slot : null)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(conversation)
    return () => {
      observer.disconnect()
      register(null)
    }
  }, [register])
  return <div ref={ref} data-chat-notices="" className={cn(
    'min-w-0 overflow-y-auto overscroll-contain empty:hidden',
    welcome ? 'max-h-[27%] shrink-0' : 'min-h-14 max-h-fit flex-[2]',
    className,
  )}>{children}</div>
}
