import { TeamName } from '@/lib/team-name'
import { useContext, type ReactNode } from 'react'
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

/** 服务经理智能团队 品牌标记；使用内联矢量，不依赖外部图形资产。onBrand 用于红色底上的反白版本。 */
export function Spike({ size = 30, className, onBrand = false }: { size?: number; className?: string; onBrand?: boolean }) {
  const ink = onBrand ? 'var(--primary)' : 'var(--primary-foreground)'
  return <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden className={cn('text-primary', className)}>
    <rect width="32" height="32" rx="9" fill={onBrand ? 'var(--primary-foreground)' : 'currentColor'} />
    <rect x="8" y="10" width="16" height="13" rx="4" stroke={ink} strokeWidth="1.7" />
    <path d="M16 7v3M12 16h.01M20 16h.01M12 19.5h8" stroke={ink} strokeWidth="1.7" strokeLinecap="round" />
  </svg>
}

/** 默认跟随团队名称，预览时传入草稿。compact 只留标题。 */
export const Brand = ({ className, compact = false, inverse = false, onBrand = false, subtitle, iconSize, title }: {
  className?: string
  compact?: boolean
  inverse?: boolean
  onBrand?: boolean
  subtitle?: string
  iconSize?: number
  title?: string
}) => {
  const name = useContext(TeamName)
  return <span title={title ?? name} className={cn('flex min-w-0 items-center gap-2', className)}>
    <Spike onBrand={onBrand} size={iconSize} />
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className={cn('text-base leading-tight font-semibold tracking-tight [overflow-wrap:anywhere]', inverse ? 'text-primary-foreground' : 'text-foreground')}>{title ?? name}</span>
      {!compact && <span className={cn('text-xs leading-none font-medium', inverse ? 'text-primary-foreground/50' : 'text-muted-foreground')}>{subtitle ?? '数字员工工作台'}</span>}
    </span>
  </span>
}

/**
 * 页头：标题与一句话说明在左，动作在右（1 个主操作，其余 outline）。
 * 自身不带外边距，页面根元素用 flex flex-col gap-* 负责它与下方内容的间距。
 */
export function PageHead({ eyebrow, title, desc, right }: { eyebrow?: string; title: string; desc?: string; right?: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
    <div className="flex min-w-0 flex-col gap-0.5">
      {eyebrow && <span className="text-xs font-medium text-primary">{eyebrow}</span>}
      <h1 className="truncate text-lg font-semibold tracking-tight">{title}</h1>
      {desc && <p className="text-sm text-muted-foreground">{desc}</p>}
    </div>
    {right && <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2">{right}</div>}
  </div>
}

/** 一组区块的小标题：标题、一句话说明，右侧可放该组的动作。 */
export function SectionHead({ title, desc, action, id }: { title: string; desc?: string; action?: ReactNode; id?: string }) {
  return <div className="flex flex-wrap items-center justify-between gap-3">
    <div className="flex min-w-0 flex-col gap-0.5">
      <h2 id={id} className="text-base font-semibold tracking-tight">{title}</h2>
      {desc && <p className="max-w-4xl text-sm text-muted-foreground">{desc}</p>}
    </div>
    {action}
  </div>
}

/** 空状态：一个图标、一句标题、一行说明、一个主操作。 */
export function EmptyState({ title, desc, action, icon }: { title: string; desc?: string; action?: ReactNode; icon?: ReactNode }) {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia variant="icon">{icon ?? <Inbox />}</EmptyMedia>
      <EmptyTitle>{title}</EmptyTitle>
      {desc && <EmptyDescription>{desc}</EmptyDescription>}
    </EmptyHeader>
    {action && <EmptyContent>{action}</EmptyContent>}
  </Empty>
}

export function Footer() {
  return <footer className="border-t bg-card px-6 py-3 text-xs text-muted-foreground"><span>服务经理智能团队 · 数字员工工作台</span></footer>
}

/** 代码窗口（JSON / 日志 / 原始记录）。 */
export function CodeWindow({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('max-w-full overflow-auto overscroll-contain rounded-lg border bg-code p-3 font-mono text-xs leading-relaxed break-all text-code-foreground select-all', className)}>{children}</div>
}
