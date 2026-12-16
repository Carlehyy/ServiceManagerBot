import { Fragment, type ReactNode } from 'react'
import { BookMarked, Info, TriangleAlert, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { SourceRef } from '../data/types'
import { splitByTerms } from '../filter'
import { sourceLabel } from '../links'

/** 深链落点的短暂高亮：地图主色描边，两秒左右消失。 */
export const FLASH_CLASS = 'ring-2 ring-map-accent ring-offset-2 ring-offset-background'

export function SourceRefs({ sources, className }: { sources: SourceRef[]; className?: string }) {
  if (sources.length === 0) return null
  return <span className={cn('flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs leading-5 text-muted-foreground', className)}>
    <BookMarked className="size-3 shrink-0" aria-hidden />
    {sources.map((ref, index) => <span key={`${ref.doc}-${index}`}>{sourceLabel(ref)}</span>)}
  </span>
}

/** 详情面板里跳到另一条内容（或另一块模块）的链接片：名称可能较长，允许在片内折行，完整文字始终可见。 */
export function RefChip({ onJump, icon: Icon, children }: { onJump: () => void; icon?: LucideIcon; children: ReactNode }) {
  return <Button type="button" variant="outline" size="xs" onClick={onJump}
    className="h-auto max-w-full min-h-6 min-w-0 justify-start py-0.5 text-left leading-5 whitespace-normal"
  >
    {Icon && <Icon aria-hidden />}
    {children}
  </Button>
}

/**
 * 材料未定论（口径待确认）或尚未核实（待补充）的提示。
 * 「待补充」只让图标与底色用信息色，文字用正文色，保证两种主题下都读得清。
 */
export function PendingNote({ text, tone = 'pending', className }: { text: string; tone?: 'pending' | 'todo'; className?: string }) {
  const pending = tone === 'pending'
  return <p className={cn('flex items-start gap-1.5 rounded-lg px-2.5 py-1.5 text-xs leading-5 text-pretty', pending ? 'bg-warning/10 text-warning-foreground dark:text-warning' : 'bg-info/10 text-foreground', className)}>
    {pending
      ? <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      : <Info className="mt-0.5 size-3.5 shrink-0 text-info-foreground dark:text-info" aria-hidden />}
    <span><span className="font-medium">{pending ? '口径待确认' : '待补充'}</span>：{text}</span>
  </p>
}

/** 筛选时高亮命中的词。 */
export function Highlight({ text, query }: { text: string; query: string }) {
  if (!query.trim()) return <>{text}</>
  return <>{splitByTerms(text, query).map((part, index) => part.hit
    ? <mark key={index} className="rounded-sm bg-map-accent/25 text-inherit">{part.text}</mark>
    : <Fragment key={index}>{part.text}</Fragment>)}</>
}
