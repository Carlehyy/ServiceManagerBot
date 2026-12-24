import { ArrowUpRight, Minus } from 'lucide-react'
import { AssistantCat } from '@/components/assistant-cat'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { WindowMode } from '@/components/assistant-window'

export const DEFAULT_ASSISTANT_NAME = '小满'

const states = {
  idle: ['待命', 'success-light', ''],
  queued: ['排队中', 'warning-light', '正在等候'],
  running: ['处理中', 'info-light', '正在思考'],
  delegated: ['执行中', 'info-light', '已委派助手'],
  unavailable: ['连接异常', 'destructive-light', '暂时连不上'],
} as const
type AssistantState = keyof typeof states

export function assistantState(status: { run?: { state: 'running' | 'queued' }; executor?: unknown } | null, sending: boolean): AssistantState {
  if (!status) return 'unavailable'
  if (status.run?.state === 'queued') return 'queued'
  if (status.executor) return 'delegated'
  return status.run || sending ? 'running' : 'idle'
}

export function AssistantLauncher({ name, state, compact, mode, trigger, toggle }: {
  name: string; state: AssistantState; compact: boolean; mode: WindowMode | null
  trigger: React.RefObject<HTMLButtonElement | null>; toggle: () => void
}) {
  const [label, variant, message] = states[state]
  const caption = message || '我是' + name
  const expanded = mode === 'floating' || mode === 'full'
  const action = expanded ? '最小化' : mode === 'minimized' ? '继续对话' : state === 'unavailable' ? '重新连接' : '打开对话'
  const props = { ref: trigger, onClick: toggle, 'aria-haspopup': 'dialog', 'aria-expanded': expanded,
    'aria-label': '超级助理', 'aria-description': `${name}，${label}，${action}` } as const
  const cat = <AssistantCat portrait={compact} working={state === 'running' || state === 'delegated'} resting={state === 'unavailable'} />
  if (compact) return <Tooltip>
    <TooltipTrigger asChild>
      <Button type="button" variant="ghost" size="icon" className="assistant-launcher self-center" {...props}>{cat}</Button>
    </TooltipTrigger>
    <TooltipContent side="right">超级助理 · {name} · {label}</TooltipContent>
  </Tooltip>
  return <Frame dense spacing="sm" className="assistant-launcher shrink-0">
    <FrameHeader className="flex-row items-center justify-between gap-2">
      <FrameTitle>超级助理</FrameTitle>
      <span role="status"><Badge variant={variant}>{label}</Badge></span>
    </FrameHeader>
    <FramePanel className="static flex items-center justify-between gap-2 overflow-visible">
      <div className="pointer-events-none w-[45%] max-w-24">{cat}</div>
      <div className="flex w-1/2 min-w-0 flex-col items-center gap-2">
        <span className="max-w-full truncate text-sm font-medium" title={caption}>{caption}</span>
        <Button type="button" variant="outline" size="sm" {...props}>
          {action}{expanded ? <Minus data-icon="inline-end" /> : <ArrowUpRight data-icon="inline-end" />}
        </Button>
      </div>
    </FramePanel>
  </Frame>
}
