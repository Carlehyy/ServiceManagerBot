import type { ReactNode } from 'react'
import { Inbox } from 'lucide-react'
import { cn } from '@/lib/utils'

/** 服务经理Bot 品牌标记；不使用任何社区参考站点的名称或图形资产。 */
export function Spike({ size = 30, className }: { size?: number; className?: string }) {
  return <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden className={className}>
    <rect width="32" height="32" rx="8" fill="#30a83c" />
    <path d="M16 7.5v17M7.5 16h17M10 10l12 12M22 10 10 22" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" />
    <circle cx="16" cy="16" r="3.2" fill="#fff" />
  </svg>
}

export const Brand = ({ className, compact = false }: { className?: string; compact?: boolean }) =>
  <span className={cn('flex items-center gap-2.5 whitespace-nowrap', className)}>
    <Spike />
    <span className="flex flex-col gap-1">
      <span className="text-[16px] font-bold leading-none">服务经理Bot</span>
      {!compact && <span className="text-xs font-medium leading-none text-muted-foreground">数字员工工作台</span>}
    </span>
  </span>

export function PageHead({ eyebrow, title, desc, right }: { eyebrow?: string; title: string; desc?: string; right?: ReactNode }) {
  return <div className="mb-4 flex min-h-10 flex-col justify-between gap-3 sm:flex-row sm:items-center">
    <div className="flex min-w-0 items-baseline gap-3">
      {eyebrow && <span className="shrink-0 text-xs font-bold text-green-strong">{eyebrow}</span>}
      <h1 className="truncate text-2xl font-bold leading-8">{title}</h1>
      {desc && <p className="hidden truncate text-xs text-muted-foreground xl:block">{desc}</p>}
    </div>
    {right && <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2">{right}</div>}
  </div>
}

export function SectionHead({ title, desc, action, id }: { title: string; desc?: string; action?: ReactNode; id?: string }) {
  return <div className="flex flex-wrap items-center justify-between gap-3">
    <div className="min-w-0">
      <h2 id={id} className="text-[15px] font-bold leading-6">{title}</h2>
      {desc && <p className="mt-1 max-w-4xl text-xs leading-5 text-muted-foreground">{desc}</p>}
    </div>
    {action}
  </div>
}

export function EmptyState({ title, desc, action, icon }: { title: string; desc?: string; action?: ReactNode; icon?: ReactNode }) {
  return <div className="flex min-h-40 flex-col items-center justify-center rounded-lg border border-border bg-card px-6 py-10 text-center">
    <div className="mb-3 flex size-9 items-center justify-center rounded-full bg-secondary text-muted-foreground">{icon ?? <Inbox className="size-4" />}</div>
    <p className="text-sm font-bold">{title}</p>
    {desc && <p className="mt-1 max-w-md text-xs leading-5 text-muted-foreground">{desc}</p>}
    {action && <div className="mt-4">{action}</div>}
  </div>
}

export function Footer() {
  return <footer className="border-t bg-card px-6 py-4 text-xs text-muted-foreground"><span>服务经理Bot · 数字员工工作台</span></footer>
}

/** 代码窗口（JSON / 日志 / 原始记录）。 */
export function CodeWindow({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('max-w-full overflow-auto overscroll-contain rounded-lg border bg-code p-3 font-mono text-xs font-medium leading-relaxed text-code-foreground', className)}>{children}</div>
}
