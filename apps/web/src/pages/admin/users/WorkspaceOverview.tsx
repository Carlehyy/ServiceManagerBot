import { createContext, useRef, useState, type ComponentProps, type ReactElement, type ReactNode } from 'react'
import { Spinner } from '@/components/ui/spinner'
import { RefreshCw, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

// 仅从概览进入筛选时移动焦点，列表内搜索和后台轮询不打断用户。
export function useResultList() {
  const target = useRef<HTMLDivElement>(null)
  function reveal() {
    requestAnimationFrame(() => {
      const list = target.current
      if (!list) return
      list.focus({ preventScroll: true })
      const top = list.getBoundingClientRect().top
      if (top < 64 || top > window.innerHeight / 2) list.scrollIntoView({ block: 'start' })
    })
  }
  return { target, reveal }
}

export function OverviewPanel({ title, controls, children }: {
  title: string; controls?: ReactNode; children: ReactNode
}) {
  return <Card className="min-w-0" aria-label={title}>
    <CardHeader className="border-b">
      <div className="flex flex-wrap items-center gap-2">
        <CardTitle>{title}</CardTitle>
        {controls}
      </div>
    </CardHeader>
    <CardContent className="flex min-w-0 flex-1 flex-col gap-3">{children}</CardContent>
  </Card>
}

export function Stripe({ id, color }: { id: string; color: string }) {
  return <pattern id={id} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
    <rect width="5" height="5" fill={color} fillOpacity={0.32} />
    <path d="M0 0V5" stroke={color} strokeWidth="4" />
  </pattern>
}

// 只传递当前页面内的导航目标，不把资源 ID、搜索词或草稿写入地址栏。
export const AssistantLink = createContext<((id: string, name: string) => ReactNode) | null>(null)
export const HostFocus = createContext<{ id: string; clear: () => void; back?: () => void } | null>(null)

export function RefreshButton({ label, run, busy, disabled, size = 'icon-sm' }: {
  label: string; run: () => void | Promise<void>; busy?: boolean; disabled?: boolean; size?: 'icon' | 'icon-sm'
}) {
  const [waiting, setWaiting] = useState(false)
  const pending = waiting || busy
  return <Button type="button" variant="ghost" size={size} aria-label={label} aria-busy={pending}
    disabled={disabled || pending} onClick={async () => {
      setWaiting(true)
      try { await run() } finally { setWaiting(false) }
    }}>
    {pending ? <Spinner aria-label="刷新中" /> : <RefreshCw />}
  </Button>
}

export function RowActionTooltip({ label, disabled, children }: { label: string; disabled?: boolean; children: ReactElement }) {
  return <Tooltip>
    <TooltipTrigger asChild>{disabled ? <span className="inline-flex">{children}</span> : children}</TooltipTrigger>
    <TooltipContent sideOffset={4}>{label}</TooltipContent>
  </Tooltip>
}

export function WorkspaceActionButton({ icon: Icon, label, iconOnly = true, tooltip = label, disabled, ...props }:
  Omit<ComponentProps<typeof Button>, 'asChild' | 'children' | 'size'> & { icon: LucideIcon; label: string; iconOnly?: boolean; tooltip?: string }) {
  const button = <Button type="button" size={iconOnly ? 'icon-sm' : 'sm'} variant="ghost" aria-label={label} disabled={disabled} {...props}>
    <Icon aria-hidden data-icon={iconOnly ? undefined : 'inline-start'} />{!iconOnly && label}
  </Button>
  return iconOnly ? <RowActionTooltip label={tooltip} disabled={disabled}>{button}</RowActionTooltip> : button
}

// 只在内容变更时播放短淡入，轮询返回相同数值不会重播。
export function MetricValue({ value }: { value?: string | number }) {
  return <span key={value} className="motion-safe:animate-in motion-safe:fade-in duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]">{value ?? '—'}</span>
}
