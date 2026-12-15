import type { ReactNode } from 'react'
import { Inbox } from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'

/** 服务经理Bot 品牌标记；使用内联矢量，不依赖外部图形资产。onBrand 用于红色底上的反白版本。 */
export function Spike({ size = 30, className, onBrand = false }: { size?: number; className?: string; onBrand?: boolean }) {
  const ink = onBrand ? 'var(--primary)' : 'var(--primary-foreground)'
  return <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden className={cn('text-primary', className)}>
    <rect width="32" height="32" rx="9" fill={onBrand ? 'var(--primary-foreground)' : 'currentColor'} />
    <rect x="8" y="10" width="16" height="13" rx="4" stroke={ink} strokeWidth="1.7" />
    <path d="M16 7v3M12 16h.01M20 16h.01M12 19.5h8" stroke={ink} strokeWidth="1.7" strokeLinecap="round" />
  </svg>
}

export const Brand = ({ className, compact = false, inverse = false, onBrand = false, subtitle, iconSize }: {
  className?: string
  compact?: boolean
  inverse?: boolean
  onBrand?: boolean
  subtitle?: string
  iconSize?: number
}) =>
  <span className={cn('flex items-center gap-2.5 whitespace-nowrap', className)}>
    <Spike onBrand={onBrand} size={iconSize} />
    <span className="flex flex-col gap-1">
      <span className={cn('text-[16px] font-bold leading-none', inverse ? 'text-primary-foreground' : 'text-foreground')}>服务经理Bot</span>
      {!compact && <span className={cn('text-xs font-medium leading-none', inverse ? 'text-primary-foreground/50' : 'text-muted-foreground')}>{subtitle ?? '数字员工工作台'}</span>}
    </span>
  </span>

export function PageHead({ eyebrow, title, desc, right }: { eyebrow?: string; title: string; desc?: string; right?: ReactNode }) {
  return <div className="mb-5 flex min-h-14 flex-col justify-between gap-3 sm:flex-row sm:items-center">
    <div className="min-w-0">
      <div className="flex items-center gap-3">
        {eyebrow && <span className="shrink-0 text-xs font-medium text-primary">{eyebrow}</span>}
        <h1 className="truncate text-[26px] font-bold leading-8 tracking-[-0.02em]">{title}</h1>
      </div>
      {desc && <p className="mt-1.5 text-[13px] leading-5 text-muted-foreground">{desc}</p>}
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
  return <Empty className="min-h-40 gap-0 rounded-lg border border-border bg-card px-6 py-10 md:px-6 md:py-10">
    <EmptyHeader className="max-w-md gap-0">
      <EmptyMedia variant="icon" className="mb-3 size-9 rounded-full bg-secondary text-muted-foreground">{icon ?? <Inbox />}</EmptyMedia>
      <EmptyTitle className="text-sm font-bold">{title}</EmptyTitle>
      {desc && <EmptyDescription className="mt-1 text-xs leading-5">{desc}</EmptyDescription>}
    </EmptyHeader>
    {action && <EmptyContent className="mt-4 gap-0">{action}</EmptyContent>}
  </Empty>
}

export function Footer() {
  return <footer className="border-t bg-card px-6 py-4 text-xs text-muted-foreground"><span>服务经理Bot · 数字员工工作台</span></footer>
}

/** 代码窗口（JSON / 日志 / 原始记录）。 */
export function CodeWindow({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('max-w-full overflow-auto overscroll-contain rounded-lg border bg-code p-3 font-mono text-xs font-medium leading-relaxed text-code-foreground', className)}>{children}</div>
}
