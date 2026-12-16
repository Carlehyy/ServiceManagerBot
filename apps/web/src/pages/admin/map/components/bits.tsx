import { Fragment, type ReactNode } from 'react'
import { BookMarked, Info, TriangleAlert, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Separator } from '@/components/ui/separator'
import type { SourceRef } from '../data/types'
import { splitByTerms } from '../filter'
import { sourceLabel, type SubcategoryRef } from '../links'

/** 深链落点的短暂高亮：品牌色描边，两秒左右淡出。 */
export const FLASH_CLASS = 'bg-accent ring-2 ring-primary ring-offset-2 ring-offset-background'

/** 分区标题：带品牌色图标块，比卡片标题高一级。 */
export function SectionHeader({ id, title, desc, action, icon: Icon }: {
  id: string
  title: string
  desc?: string
  action?: ReactNode
  icon: LucideIcon
}) {
  return <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
    <div className="min-w-0">
      <h2 id={id} className="flex items-center gap-2.5 text-[20px] font-bold leading-7 tracking-[-0.01em]">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-mint text-primary"><Icon className="size-4" aria-hidden /></span>
        {title}
      </h2>
      {desc && <p className="mt-1.5 max-w-3xl text-[13px] leading-5 text-muted-foreground">{desc}</p>}
    </div>
    {action && <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div>}
  </div>
}

export function SourceRefs({ sources, className }: { sources: SourceRef[]; className?: string }) {
  if (sources.length === 0) return null
  return <span className={cn('flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] leading-4 text-muted-foreground', className)}>
    <BookMarked className="size-3 shrink-0" aria-hidden />
    {sources.map(ref => <span key={sourceLabel(ref)}>{sourceLabel(ref)}</span>)}
  </span>
}

export function RefChip({ href, icon: Icon, title, children }: { href: string; icon?: LucideIcon; title?: string; children: ReactNode }) {
  return <a href={href} title={title}
    className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-xs font-medium leading-5 text-foreground transition-colors hover:border-primary hover:text-primary"
  >
    {Icon && <Icon className="size-3 shrink-0 text-muted-foreground" aria-hidden />}
    {children}
  </a>
}

/** 跳到某个工作小类的链接片。 */
export function WorkRefChip({ inner }: { inner: SubcategoryRef }) {
  return <RefChip href={`#${inner.sub.id}`} title={`${inner.category.title} · ${inner.sub.summary}`}>
    <span className="font-numeric text-[11px] text-muted-foreground">{inner.sub.index}</span>
    {inner.sub.title}
  </RefChip>
}

/**
 * 材料未定论（口径待确认）或尚未核实（待补充）的提示。
 * 「待补充」只让图标与底色用冷色，文字用正文色，保证浅色主题下也读得清。
 */
export function PendingNote({ text, tone = 'pending', className }: { text: string; tone?: 'pending' | 'todo'; className?: string }) {
  const pending = tone === 'pending'
  return <p className={cn('flex items-start gap-1.5 rounded-lg px-2.5 py-1.5 text-xs leading-5', pending ? 'bg-warning-surface text-warning' : 'bg-cold/10 text-foreground', className)}>
    {pending
      ? <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      : <Info className="mt-0.5 size-3.5 shrink-0 text-cold" aria-hidden />}
    <span><span className="font-semibold">{pending ? '口径待确认' : '待补充'}</span>：{text}</span>
  </p>
}

/** 筛选时高亮命中的词。 */
export function Highlight({ text, query }: { text: string; query: string }) {
  if (!query.trim()) return <>{text}</>
  return <>{splitByTerms(text, query).map((part, index) => part.hit
    ? <mark key={index} className="rounded-sm bg-accent px-0.5 text-accent-foreground">{part.text}</mark>
    : <Fragment key={index}>{part.text}</Fragment>)}</>
}

export { Separator }
