import { Avatar, AvatarBadge, AvatarImage, AvatarFallback } from '@/components/ui/avatar'
import { createContext, useContext, useRef, useState } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { employeeAgentBlock } from './employeeRoster'
import { toast } from 'sonner'
import { Check, ImagePlus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Field, FieldLabel } from '@/components/ui/field'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { DIGITAL_EMPLOYEE_PATH, type DigitalEmployeeAgent } from './digitalEmployeeApi'
import './avatar.css'

const tones = {
  ocean: ['海蓝', 'text-identity-ocean'], iris: ['紫罗兰', 'text-identity-iris'],
  leaf: ['青绿', 'text-identity-leaf'], rose: ['玫瑰', 'text-identity-rose'], amber: ['琥珀', 'text-identity-amber'],
}
const shapes = { bot: '机器人', cat: '小猫', sprout: '芽芽' }
type Avatar = { shape: string; tone: string; revision?: string; image?: string | null }
type Mood = 'idle' | 'working' | 'waiting' | 'happy' | 'failed'
const path = (id: string) => DIGITAL_EMPLOYEE_PATH + '/agents/' + encodeURIComponent(id)

function identity(id: string) {
  let hash = 0
  for (const ch of id) hash = (31 * hash + ch.codePointAt(0)!) >>> 0
  return Object.keys(tones)[hash % Object.keys(tones).length]!
}

export function employeeTone(agent: DigitalEmployeeAgent) {
  const tone = agent.avatar?.tone ?? identity(agent.id)
  return tones[tone as keyof typeof tones]?.[1] ?? tones.ocean[1]
}

// Refreshes keep the previous roster visible. Don't advertise stale connections as available.
export const PresenceContext = createContext<'checking' | 'unknown' | null>(null)

const presenceLabels = {
  available: '可用',
  host_offline: '助手所在电脑离线',
  disabled: '助手已停用',
  checking: '正在检测连接状态',
  unknown: '暂时无法确认连接状态',
}

export function EmployeeContactAvatar({ agent, mood, size, compact }: {
  agent: DigitalEmployeeAgent; mood?: Mood; size?: 'sm' | 'default' | 'lg'; compact?: boolean
}) {
  const refresh = useContext(PresenceContext)
  const block = employeeAgentBlock(agent)
  const presence = block === 'disabled' ? block : refresh ?? block ?? (agent.online === true ? 'available' : 'unknown')
  const label = presence === 'disabled' && agent.shared ? '助手已被所有者停用' : presenceLabels[presence]
  if (compact) return <span className="employee-byline flex min-w-0 items-center gap-1 text-xs text-muted-foreground" data-presence={presence}>
    <span className="min-w-0 truncate" title={agent.name}>{agent.name}</span>
    <span className="truncate" title={label}>{presence === 'available' ? '在线' : label}</span>
  </span>
  return <Tooltip disableHoverableContent>
    <TooltipTrigger asChild>
      <span className="relative inline-flex shrink-0" title="" role="img" aria-label={label} data-presence={presence}>
        <EmployeeAvatar agent={agent} mood={mood} size={size} />
        <AvatarBadge aria-hidden className={cn('size-2.5', presence === 'available' ? 'bg-success' : 'bg-muted-foreground',
          presence === 'checking' && 'motion-safe:animate-pulse',
          size === 'lg' && agent.avatar?.image && 'right-2 bottom-2')} />
      </span>
    </TooltipTrigger>
    <TooltipContent side="right" sideOffset={6} className="pointer-events-none">{label}</TooltipContent>
  </Tooltip>
}

export function EmployeeAvatar({ agent, size = 'default', mood = 'idle', photo }: {
  agent: DigitalEmployeeAgent; size?: 'sm' | 'default' | 'lg'; mood?: Mood; photo?: string
}) {
  const shape = agent.avatar?.shape
  const src = photo || (agent.avatar?.image && path(agent.id) + '/avatar?v=' + agent.avatar.revision)
  const asleep = employeeAgentBlock(agent) !== null
  return <span aria-hidden="true" data-mood={asleep ? 'asleep' : mood}
    className={cn('employee-avatar relative inline-flex shrink-0 items-center justify-center', employeeTone(agent),
      size === 'sm' ? 'size-8' : size === 'lg' ? 'size-14' : 'size-10')}>
    {src ? <Avatar size={size === 'sm' ? 'default' : 'lg'} className="border-2 border-current"><AvatarImage src={src} alt="" /><AvatarFallback>{agent.name.slice(0,1)}</AvatarFallback></Avatar> :
    <svg className="size-full" viewBox="0 0 48 48" fill="currentColor">
      {shape === 'cat' ? <path d="M6 21 7 6 Q8 3 11 6L19 12H29L37 6Q41 3 41 8L42 22Z"/> :
        shape === 'sprout' ? <path d="M24 15Q6 15 9 3Q22 2 24 12Q28 1 40 3Q39 15 24 15"/> :
        <><circle cx="24" cy="6" r="4"/><path d="M24 5V15" stroke="currentColor" strokeWidth="3"/><rect x="1" y="22" width="46" height="11" rx="5"/></>}
      <rect x="5" y="11" width="38" height="33" rx="14"/>
      <g className="employee-face" fill="var(--color-identity-foreground)">
        <g className="employee-eyes"><rect x="14" y="21" width="5" height="8" rx="2.5"/><rect x="29" y="21" width="5" height="8" rx="2.5"/></g>
        <path d={mood === 'failed' ? 'M20 35Q24 30 28 35' : mood === 'waiting' ? 'M23 34h2' : 'M20 33Q24 37 28 33'}
          stroke="var(--color-identity-foreground)" fill="none" strokeWidth="2.3" strokeLinecap="round"/>
      </g>
    </svg>}
  </span>
}

export function updateAvatar(id: string, avatar: Avatar) {
  return api('PATCH', path(id), { avatar })
}

export async function saveAvatar(id: string, avatar?: Avatar) {
  if (!avatar) return
  try { await updateAvatar(id, avatar) }
  catch (err) { toast.error('助手已保存，头像未更新。' + (err instanceof Error ? err.message : '请重试')) }
}

export function AvatarField({ agent, value, change, disabled, hidePreview }: {
  hidePreview?: boolean; agent?: DigitalEmployeeAgent; value?: Avatar; change: (next: Avatar) => void; disabled: boolean
}) {
  const input = useRef<HTMLInputElement>(null)
  const current = value ?? { shape: agent?.avatar?.shape ?? 'bot', tone: agent?.avatar?.tone ?? identity(agent?.id ?? ''), revision: agent?.avatar?.revision, image: undefined }
  const [reading, setReading] = useState(false)
  const upload = async (file?: File) => {
    if (!file) return
    if (!/^image\/(png|gif|jpeg|webp)$/.test(file.type) || file.size > 1024 * 1024) return toast.error('请选择 1 MiB 以内的 PNG、JPG、WebP 或 GIF 图片')
    setReading(true)
    try {
      const image = new Image()
      const url = URL.createObjectURL(file)
      try { image.src = url; await image.decode() } finally { URL.revokeObjectURL(url) }
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = reject
        reader.readAsDataURL(file)
      })
      change({ ...current, image: data })
    } catch { toast.error('图片无法读取') }
    finally { setReading(false) }
  }
  const photo = current.image === undefined ? agent?.avatar?.image : !!current.image
  const preview = { id: agent?.id ?? '', name: '', avatar: { ...current, revision: current.revision ?? '', image: photo } }
  return <Field>
    <FieldLabel>助手头像</FieldLabel>
    <div className="flex flex-wrap items-center gap-3">
      {!hidePreview && <EmployeeAvatar agent={preview} photo={current.image || undefined} size="lg" />}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap gap-1">
          {Object.entries(shapes).map(([shape,label]) => <Button key={shape} type="button" size="sm" disabled={disabled || reading}
            variant={!photo && current.shape === shape ? 'secondary' : 'ghost'} aria-pressed={!photo && current.shape === shape}
            onClick={() => change({ ...current, shape, image: null })}>{label}</Button>)}
          <Input type="file" className="hidden" ref={input} accept="image/png,image/jpeg,image/gif,image/webp" aria-label="选择头像图片"
            onChange={e => { void upload(e.target.files?.[0]); e.target.value = '' }} />
          <Button type="button" size="sm" variant="outline" disabled={disabled || reading} onClick={() => input.current?.click()}><ImagePlus />上传图片</Button>
        </div>
        <div className="flex flex-wrap gap-1">
          {Object.entries(tones).map(([tone,[name,color]]) => <Button key={tone} type="button" disabled={disabled || reading} size="icon-sm"
            variant="ghost" aria-pressed={current.tone === tone} aria-label={name} title={name} onClick={() => change({ ...current, tone })}>
            <span className={cn('flex size-5 items-center justify-center rounded-full bg-current', color)}>
              {current.tone === tone && <Check className="text-identity-foreground" />}
            </span>
          </Button>)}
        </div>
      </div>
    </div>
  </Field>
}
export type AvatarDraft = Avatar
