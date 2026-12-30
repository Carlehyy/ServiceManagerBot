import { useEffect, useRef, useState } from 'react'
import { MessageCircleMore, Minus, RotateCw } from 'lucide-react'
import { AssistantCat } from '@/components/assistant-cat'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { WindowMode } from '@/components/assistant-window'
import { broughtGift, CAT_MOMENTS, CAT_PAUSE, GREET_AFTER_MS, GREET_INTERVAL_MS, momentLength, nextMoment, workPose,
  type CatActivity, type CatCycle, type CatEvent, type CatPose } from '@/lib/assistantCat'

export const DEFAULT_ASSISTANT_NAME = '超级助理'
export type Activity = { today: string; counts: number[] }
// 心情写成猫在做的事：排队是盯着，处理是追着，委派是叼走，断开是躲起来。
const states = {
  idle: ['惬意', 'success-light', '随时可以聊聊'],
  queued: ['盯着呢', 'warning-light', '任务正在排队'],
  running: ['追着呢', 'success-light', '正在处理你的问题'],
  delegated: ['叼去了', 'success-light', '已委派助手执行'],
  unavailable: ['躲起来了', 'destructive-light', '暂时连不上，点击重试'],
} as const
type AssistantState = keyof typeof states

export function assistantState(status: { run?: { state: 'running' | 'queued' }; executor?: unknown } | null, sending: boolean): AssistantState {
  if (!status) return 'unavailable'
  if (status.run?.state === 'queued') return 'queued'
  if (status.executor) return 'delegated'
  return status.run || sending ? 'running' : 'idle'
}

let greetedAt = 0

/** 空闲时小猫按家猫的节奏自己活动；摸它就呼噜，离开久了回来会迎人，完成一轮就叼回一条鱼。页面隐藏或减少动效时不播放。 */
function useCat(active: boolean, activity: Activity | null) {
  const [show, setShow] = useState<{ pose: CatActivity | CatEvent; mood: string }>()
  const timers = useRef<ReturnType<typeof setTimeout>[]>([])
  const seen = useRef<{ today: string; count: number } | null>(null)
  const hiddenAt = useRef(0)
  const looping = useRef(false)
  const advance = useRef<() => void>(() => {})
  const clear = () => { timers.current.forEach(clearTimeout); timers.current = [] }
  const play = (pose: CatActivity | CatEvent, ms: number) => {
    setShow({ pose, mood: CAT_MOMENTS[pose].mood })
    timers.current.push(setTimeout(() => setShow(undefined), ms))
  }
  useEffect(() => {
    // 侧栏收起或助理忙碌时停掉日常安排，头像固定为端坐的样子。
    if (!active) { clear(); looping.current = false; setShow(undefined); return }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    const still = () => document.hidden || reduced.matches
    // 到场时猫多半正趴着休息。
    let cycle: CatCycle = { stage: 'rest', left: 2, previous: 'stretch' }
    advance.current = () => {
      const hour = new Date().getHours()
      const { pose, next } = nextMoment(cycle, hour, Math.random())
      cycle = next
      const ms = momentLength(pose, hour)
      play(pose, ms)
      timers.current.push(setTimeout(advance.current, ms + CAT_PAUSE[0] + Math.random() * (CAT_PAUSE[1] - CAT_PAUSE[0])))
    }
    const restart = () => {
      clear()
      looping.current = !still()
      if (!looping.current) return setShow(undefined)
      timers.current.push(setTimeout(advance.current, 5200))
    }
    const arrive = () => {
      // 离开超过一分钟（或刚打开页面）回来，猫竖起尾巴迎人，五分钟内不重复。
      const away = hiddenAt.current ? Date.now() - hiddenAt.current : Infinity
      hiddenAt.current = 0
      if (away >= GREET_AFTER_MS && !still() && Date.now() - greetedAt >= GREET_INTERVAL_MS) {
        clear()
        looping.current = true
        greetedAt = Date.now()
        play('greet', CAT_MOMENTS.greet.ms)
        timers.current.push(setTimeout(advance.current, CAT_MOMENTS.greet.ms + 1800))
      } else restart()
    }
    const visibility = () => {
      if (document.hidden) { hiddenAt.current = Date.now(); restart() } else arrive()
    }
    arrive()
    reduced.addEventListener('change', restart)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      clear()
      reduced.removeEventListener('change', restart)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [active])
  useEffect(() => {
    const before = seen.current
    seen.current = activity && { today: activity.today, count: activity.counts[activity.counts.length - 1] ?? 0 }
    // 只有确认完成了一轮才叼鱼回来；停止或失败不增加轮数，就不会触发。
    if (active && !document.hidden && broughtGift(before, seen.current)) {
      clear()
      play('gift', CAT_MOMENTS.gift.ms)
      if (looping.current) timers.current.push(setTimeout(advance.current, CAT_MOMENTS.gift.ms + 1800))
    }
  }, [active, activity])
  const pet = () => {
    clear()
    play('purr', CAT_MOMENTS.purr.ms)
    if (looping.current) timers.current.push(setTimeout(advance.current, CAT_MOMENTS.purr.ms + CAT_PAUSE[0]))
  }
  return { pose: (show?.pose ?? 'idle') as CatPose, mood: show?.mood, pet }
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
  const { pose: playful, mood: doing, pet } = useCat(idle && !compact, activity)
  const pose: CatPose = idle ? playful : workPose(state)
  const expanded = mode === 'floating' || mode === 'full'
  const offline = state === 'unavailable'
  const action = offline ? '重新连接' : expanded ? '最小化' : mode === 'minimized' ? '继续对话' : '打开对话'
  const display = name || DEFAULT_ASSISTANT_NAME
  const activate = offline ? retry : toggle
  const props = { ref: trigger, onClick: activate, 'aria-haspopup': 'dialog', 'aria-expanded': expanded,
    'aria-label': '超级助理', 'aria-description': `${display}，${mood}，${message}，${action}` } as const
  const cat = <AssistantCat portrait={compact} pose={pose} />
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
          <span className="text-foreground">{idle && doing ? doing : mood}</span>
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
