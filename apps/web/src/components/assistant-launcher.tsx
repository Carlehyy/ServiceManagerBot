import { useEffect, useRef, useState } from 'react'
import { MessageCircleMore, Minus, RotateCw } from 'lucide-react'
import { AssistantCat, type CatPose } from '@/components/assistant-cat'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { WindowMode } from '@/components/assistant-window'

export const DEFAULT_ASSISTANT_NAME = '超级助理'
export type Activity = { today: string; counts: number[] }
const states = {
  idle: ['惬意', 'success-light', '随时可以聊聊'],
  queued: ['期待', 'warning-light', '任务正在排队'],
  running: ['干劲十足', 'success-light', '正在处理你的问题'],
  delegated: ['兴奋', 'success-light', '已委派助手执行'],
  unavailable: ['有点慌', 'destructive-light', '暂时连不上，点击重试'],
} as const
type AssistantState = keyof typeof states

export function assistantState(status: { run?: { state: 'running' | 'queued' }; executor?: unknown } | null, sending: boolean): AssistantState {
  if (!status) return 'unavailable'
  if (status.run?.state === 'queued') return 'queued'
  if (status.executor) return 'delegated'
  return status.run || sending ? 'running' : 'idle'
}

const moments = [
  ['wash', 4200, '美滋滋'], ['snack', 4200, '满足'], ['dash', 2400, '雀跃'], ['nap', 11000, '困倦'],
] as const

function useCat(active: boolean) {
  const [moment, setMoment] = useState<typeof moments[number]>()
  const [petted, setPetted] = useState(false)
  useEffect(() => {
    if (!active) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    let timer: ReturnType<typeof setTimeout>
    let index = 0
    function schedule() {
      clearTimeout(timer)
      setMoment(undefined)
      if (document.hidden || reduced.matches) return
      timer = setTimeout(() => {
        const next = moments[index++ % moments.length]!
        setMoment(next)
        timer = setTimeout(schedule, next[1])
      }, index ? 14000 : 5200)
    }
    schedule()
    reduced.addEventListener('change', schedule)
    document.addEventListener('visibilitychange', schedule)
    return () => {
      clearTimeout(timer)
      reduced.removeEventListener('change', schedule)
      document.removeEventListener('visibilitychange', schedule)
    }
  }, [active])
  useEffect(() => {
    if (!petted) return
    const timer = setTimeout(() => setPetted(false), 1600)
    return () => clearTimeout(timer)
  }, [petted])
  const pose: CatPose = !active ? 'idle' : petted ? 'love' : moment?.[0] ?? 'idle'
  return { pose, mood: petted ? '开心' : moment?.[2], pet: () => setPetted(true) }
}

export function heatLevel(turns: number) {
  return turns >= 8 ? 4 : turns >= 4 ? 3 : turns >= 2 ? 2 : turns > 0 ? 1 : 0
}

function ActivityGrid({ activity }: { activity: Activity }) {
  const [index, select] = useState(27)
  const date = new Date(Date.parse(activity.today) - (27 - index) * 86_400_000)
  const label = index === 27 ? '今天' : (date.getUTCMonth() + 1) + '/' + date.getUTCDate()
  const caption = label + ' · ' + activity.counts[index] + ' 轮'
  return <Tooltip>
    <TooltipTrigger asChild>
      <div className="flex min-w-0 w-full max-w-24 flex-col gap-1 text-xs tabular-nums text-muted-foreground"
        role="slider" tabIndex={0} aria-label="近 28 天完成的对话，方向键查看" aria-valuemin={1} aria-valuemax={28}
        aria-valuenow={index + 1} aria-valuetext={caption} onBlur={() => select(27)}
        onPointerLeave={e => { if (e.pointerType === 'mouse') select(27) }}
        onKeyDown={e => {
          const keys: Record<string, number> = { ArrowLeft: index - 1, ArrowRight: index + 1, ArrowUp: index - 7, ArrowDown: index + 7, Home: 0, End: 27 }
          if (!Object.hasOwn(keys, e.key)) return
          e.preventDefault()
          select(Math.max(0, Math.min(27, keys[e.key]!)))
        }}>
        <span>{caption}</span>
        <svg viewBox="0 0 98 56" className="w-full cursor-crosshair" aria-hidden="true">
          {activity.counts.map((count, i) => <g key={i} transform={`translate(${i % 7 * 14} ${Math.floor(i / 7) * 14})`}
            onPointerEnter={() => select(i)} onPointerDown={() => select(i)}>
            <rect width="14" height="14" fill="transparent" />
            <rect x="1.5" y="1.5" width="11" height="11" rx="2.5" data-level={heatLevel(count)}
              className="assistant-day" stroke={index === i ? 'var(--foreground)' : 'none'} strokeWidth="1.25" />
          </g>)}
        </svg>
      </div>
    </TooltipTrigger>
    <TooltipContent side="top">近 28 天 · 每格一天，颜色越浓，完成的对话轮次越多</TooltipContent>
  </Tooltip>
}

export function AssistantLauncher({ name, state, compact, mode, trigger, toggle, activity, retry }: {
  name: string; state: AssistantState; compact: boolean; mode: WindowMode | null
  trigger: React.RefObject<HTMLButtonElement | null>; toggle: () => void
  activity: Activity | null; retry: () => void
}) {
  const [mood, variant, message] = states[state]
  const touch = useRef(false)
  const idle = state === 'idle'
  const { pose, mood: playful, pet } = useCat(idle && !compact)
  const expanded = mode === 'floating' || mode === 'full'
  const offline = state === 'unavailable'
  const action = offline ? '重新连接' : expanded ? '最小化' : mode === 'minimized' ? '继续对话' : '打开对话'
  const display = name || DEFAULT_ASSISTANT_NAME
  const activate = offline ? retry : toggle
  const props = { ref: trigger, onClick: activate, 'aria-haspopup': 'dialog', 'aria-expanded': expanded,
    'aria-label': '超级助理', 'aria-description': `${display}，${mood}，${message}，${action}` } as const
  const cat = <AssistantCat portrait={compact} pose={pose} working={state === 'running' || state === 'delegated'} resting={offline} />
  if (compact) return <Tooltip>
    <TooltipTrigger asChild>
      <Button type="button" variant="ghost" size="icon" className="assistant-launcher self-center" {...props}>{cat}</Button>
    </TooltipTrigger>
    <TooltipContent side="right">{display} · {mood} · {action}</TooltipContent>
  </Tooltip>
  return <Frame dense spacing="sm" className="assistant-launcher shrink-0 bg-accent">
    <FrameHeader className="relative flex-row items-center gap-2">
      <FrameTitle className="min-w-0 truncate text-foreground">{display}</FrameTitle>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button type="button" variant="ghost" size="icon-xs" className="assistant-chat" {...props}>
            {offline ? <RotateCw /> : expanded ? <Minus /> : <MessageCircleMore />}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{display} · {message} · {action}</TooltipContent>
      </Tooltip>
      <span className="pointer-events-none flex flex-1 justify-end" role="status" aria-label={message}>
        <Badge variant={variant}>
          <svg className="assistant-bubbles text-foreground" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
            <circle cx="5" cy="10" r="3.6" />
            <circle cx="11.5" cy="4.5" r="2.6" />
            <circle cx="12" cy="13" r="1.4" fill="currentColor" stroke="none" />
          </svg>
          <span className="text-foreground">{idle && playful ? playful : mood}</span>
        </Badge>
      </span>
    </FrameHeader>
    <FramePanel className="flex items-center justify-between gap-3">
      <div className="relative flex aspect-[120/96] w-[47%] max-w-28 shrink-0 items-center justify-center">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button type="button" variant="ghost" size="icon-sm" className="assistant-pet"
              aria-label={display + '，' + action} aria-haspopup="dialog" aria-expanded={expanded}
              onPointerDown={e => { touch.current = e.pointerType !== 'mouse' }}
              onClick={e => {
                if (e.detail === 0 || touch.current || offline) activate()
                else if (idle) pet()
              }}
              onDoubleClick={e => { if (!offline && !touch.current && e.detail === 2) activate() }}>
              <span className="absolute inset-0 flex cursor-pointer items-center">{cat}</span>
            </Button>
          </TooltipTrigger>
          <TooltipContent>{offline ? message : (idle ? '单击摸摸，' : '') + '双击' + action}</TooltipContent>
        </Tooltip>
      </div>
      {activity ? <ActivityGrid activity={activity} /> :
        <Button type="button" variant="outline" size="sm" onClick={retry}><RotateCw data-icon="inline-start" />重试</Button>}
    </FramePanel>
  </Frame>
}
