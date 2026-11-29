import type { ReactNode } from 'react'
import { Inbox } from 'lucide-react'
import { cn } from '@/lib/utils'

/** 品牌标记：墨绿方块中的四向服务星芒。 */
export function Spike({ size = 30, className }: { size?: number; className?: string }) {
  return <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden className={className}>
    <rect width="32" height="32" rx="9" fill="#176b52" />
    <path d="M16 7.5v17M7.5 16h17M10 10l12 12M22 10 10 22" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
    <circle cx="16" cy="16" r="3.2" fill="#fff" />
  </svg>
}

export const Brand = ({ className, compact = false }: { className?: string; compact?: boolean }) =>
  <span className={cn('flex items-center gap-2.5 whitespace-nowrap', className)}>
    <Spike />
    <span className="flex flex-col gap-0.5">
      <span className="text-[16px] font-semibold leading-none tracking-[-0.02em]">服务经理Bot</span>
      {!compact && <span className="text-[10px] font-medium uppercase tracking-[0.18em] text-muted-foreground">管理控制台</span>}
    </span>
  </span>

export function PageHead({ eyebrow, title, desc, right }: { eyebrow?: string; title: string; desc?: string; right?: ReactNode }) {
  return <div className="mb-6 flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
    <div className="min-w-0">
      {eyebrow && <div className="mb-1.5 text-xs font-medium text-primary">{eyebrow}</div>}
      <h1 className="text-[26px] font-semibold leading-tight tracking-[-0.025em]">{title}</h1>
      {desc && <p className="mt-2 max-w-4xl text-[13px] leading-6 text-muted-foreground">{desc}</p>}
    </div>
    {right && <div className="flex shrink-0 flex-wrap items-center gap-2 sm:pt-1">{right}</div>}
  </div>
}

export function SectionHead({ title, desc, action, id }: { title: string; desc?: string; action?: ReactNode; id?: string }) {
  return <div className="flex flex-wrap items-start justify-between gap-3">
    <div>
      <h2 id={id} className="text-[16px] font-semibold leading-6">{title}</h2>
      {desc && <p className="mt-1 max-w-4xl text-[13px] leading-5 text-muted-foreground">{desc}</p>}
    </div>
    {action}
  </div>
}

export function EmptyState({ title, desc, action, icon }: { title: string; desc?: string; action?: ReactNode; icon?: ReactNode }) {
  return <div className="flex min-h-40 flex-col items-center justify-center rounded-lg border border-dashed bg-muted/25 px-6 py-10 text-center">
    <div className="mb-3 flex size-9 items-center justify-center rounded-lg border bg-card text-muted-foreground">{icon ?? <Inbox className="size-4" />}</div>
    <p className="text-sm font-medium">{title}</p>
    {desc && <p className="mt-1 max-w-md text-xs leading-5 text-muted-foreground">{desc}</p>}
    {action && <div className="mt-4">{action}</div>}
  </div>
}

export function Footer() {
  return <footer className="border-t px-6 py-5 text-xs text-muted-foreground">
    <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-4">
      <span>服务经理Bot · 团队服务管理</span>
      <span>让每一次服务有据可循</span>
    </div>
  </footer>
}

/** 代码窗口（JSON / 日志 / 原始记录）。 */
export function CodeWindow({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('overflow-auto rounded-lg border bg-code p-3 font-mono text-xs leading-relaxed text-code-foreground', className)}>{children}</div>
}
