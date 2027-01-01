import { TeamName } from '@/lib/team-name'
import { PLATFORM_NAME } from '../../../smbot/src/branding'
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

/** 「合光」以圆点代表成员，四片弧面围绕同一中心协作。 */
export function PlatformMark({ className }: { className?: string }) {
  return (
    <svg width="30" height="30" className={cn('platform-mark shrink-0', className)} viewBox="-50 -50 100 100" aria-hidden>
      {['cyan', 'lilac', 'blue', 'ice'].map((tone, index) => (
        <g key={tone} transform={`rotate(${index * 90})`} fill={`var(--mark-${tone})`}>
          <path d="M3 -43 Q3 -46 6 -44.5 L32 -33.5 C43 -29 46 -24 46 -16 C46 -7 39 -2 30 -3 C14 -6 6 -14 3 -30 Z" />
        </g>
      ))}
      <circle r="8" fill="var(--mark-core)" />
      <path className="platform-spark" fill="var(--mark-core)" d="M0 -22 Q3 -3 22 0 Q3 3 0 22 Q-3 3 -22 0 Q-3 -3 0 -22 Z" />
    </svg>
  )
}

/** 机器人图标，保留用于会话和账户门禁。 */
export function Spike({ size = 30, className, onBrand = false }: { size?: number; className?: string; onBrand?: boolean }) {
  const ink = onBrand ? 'var(--primary)' : 'var(--primary-foreground)'
  return <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden className={cn('text-primary', className)}>
    <rect width="32" height="32" rx="9" fill={onBrand ? 'var(--primary-foreground)' : 'currentColor'} />
    <rect x="8" y="10" width="16" height="13" rx="4" stroke={ink} strokeWidth="1.7" />
    <path d="M16 7v3M12 16h.01M20 16h.01M12 19.5h8" stroke={ink} strokeWidth="1.7" strokeLinecap="round" />
  </svg>
}

/** 默认跟随团队名称，预览时传入草稿。compact 只留标题。 */
export const Brand = ({ className, mark, compact = false, inverse = false, onBrand = false, subtitle, iconSize, title }: {
  className?: string
  mark?: ReactNode
  compact?: boolean
  inverse?: boolean
  onBrand?: boolean
  subtitle?: string
  iconSize?: number
  title?: string
}) => {
  const name = useContext(TeamName)
  return <span title={title ?? name} className={cn('flex min-w-0 items-center gap-2', className)}>
    {mark ?? <Spike onBrand={onBrand} size={iconSize} />}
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
export function PageHead({ eyebrow, title, desc, right }: { eyebrow?: ReactNode; title: string; desc?: string; right?: ReactNode }) {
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
  return <footer className="border-t bg-card px-6 py-3 text-xs text-muted-foreground"><span>{PLATFORM_NAME} · 数字员工工作台</span></footer>
}

/** 代码窗口（JSON / 日志 / 原始记录）。 */
export function CodeWindow({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('max-w-full overflow-auto overscroll-contain rounded-lg border bg-code p-3 font-mono text-xs leading-relaxed break-all text-code-foreground select-all', className)}>{children}</div>
}
