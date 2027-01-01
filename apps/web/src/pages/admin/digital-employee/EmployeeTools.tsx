import { island } from '@/lib/island'
import { EmployeeCatalogContext, useEmployeeCatalog } from './useEmployeeCatalog'
import { useContext, useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, Paperclip, Plus, Shrink, Brain, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, DropdownMenuSeparator, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem } from '@/components/ui/dropdown-menu'
import { choiceLabel, modelGroups } from './employeeModelMenu'
import { DIGITAL_EMPLOYEE_PATH, type DigitalEmployeeAgent } from './digitalEmployeeApi'

const agentPath = (id: string) => DIGITAL_EMPLOYEE_PATH + '/agents/' + encodeURIComponent(id)
const errorText = (e: unknown) => e instanceof Error ? e.message : '操作失败，请重试'

type ModelProps = {
  agent: DigitalEmployeeAgent
  phone?: boolean
  model?: string
  thought?: string
  forDefaults?: boolean
  session?: boolean
  disabled: boolean
  onChange: (model: string, thought: string) => Promise<void>
}

const depthLabels: Record<string, string> = {
  default: '默认', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高', none: '关闭', off: '关闭', max: '最高', ultra: '超强',
  persistent: '持续推理',
}

function ModelDepth({ agent, model, candidate, current, thought, forDefaults, session, disabled, onChange, back }: ModelProps & {
  candidate: string; current: boolean; back: () => void
}) {
  const backButton = useRef<HTMLDivElement>(null)
  useEffect(() => { backButton.current?.focus({ preventScroll: true }) }, [])
  const active = useContext(EmployeeCatalogContext)
  const choice = active?.state?.choices?.find(c => c.id === candidate)
  const known = choice?.verifiedAt || (!active?.state?.choices && current)
  const preview = useEmployeeCatalog(known ? undefined : agent, candidate, true)
  const catalog = known ? active : preview
  const state = catalog?.state
  const levels = choice?.verifiedAt ? choice.thought : state?.thought
  const selected = current ? thought ?? (forDefaults || session ? undefined : levels?.current) : undefined
  const unavailable = state?.ids && !state.ids.includes(candidate)
  const save = (value: string) => {
    const explicit = forDefaults || ((agent.description === 'zcode' || agent.description === 'deepseek') && (!model || !thought))
    if (!disabled && (explicit || !current || value !== (selected ?? ''))) void onChange(candidate, value)
  }

  return <>
    <DropdownMenuItem ref={backButton} aria-label="返回模型列表" onSelect={event => { event.preventDefault(); back() }}>
      <ChevronLeft aria-hidden />
      <span className="min-w-0 truncate font-medium" title={candidate}>{choiceLabel(candidate, choice?.provider)}</span>
    </DropdownMenuItem>
    <DropdownMenuSeparator />
    {state?.waiting && !known ? <DropdownMenuItem disabled>电脑正忙，空闲后自动更新</DropdownMenuItem>
      : state?.error || unavailable
      ? <DropdownMenuItem onSelect={event => { event.preventDefault(); catalog?.refresh() }}>
          {unavailable ? '模型已不可用' : state?.error} · 重试
        </DropdownMenuItem>
      : !state?.ids || (state.refreshing && !known) ? <DropdownMenuItem disabled>读取思考深度…</DropdownMenuItem>
      : levels ? <>
        <DropdownMenuLabel className="flex items-center gap-1.5"><Brain className="size-3.5" aria-hidden />思考深度</DropdownMenuLabel>
        <DropdownMenuRadioGroup aria-label="思考深度" value={selected ?? ''} onValueChange={save}>
          {levels.values.map(value => <DropdownMenuRadioItem key={value} value={value} disabled={disabled}>
            {depthLabels[value] ?? value}
            {value === 'persistent' && <span className="text-xs text-muted-foreground">适合多轮尝试，耗时更长</span>}
          </DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
        {current && thought && !levels.values.includes(thought) &&
          <DropdownMenuItem disabled={disabled} onSelect={() => save('')}>清除不再支持的思考深度</DropdownMenuItem>}
      </> : <>
        <DropdownMenuItem disabled className="whitespace-normal">
          {state.requiresControlUpdate ? '设置思考深度需升级电脑上的 Daemon 至 0.13.0 或更高版本' : '该模型未提供思考深度选项'}
        </DropdownMenuItem>
        <DropdownMenuItem disabled={disabled} onSelect={() => save('')}>
          {current && thought ? '清除不再支持的思考深度' : '使用此模型'}
        </DropdownMenuItem>
      </>}
  </>
}

export function ModelItems({ agent, model, disabled, onChange, thought, forDefaults, session }: ModelProps) {
  const catalog = useContext(EmployeeCatalogContext)
  const { ids, error, started, waiting, refreshing } = catalog?.state ?? {}
  const defaultModel = agent.defaultModel || catalog?.state?.defaultModel
  const selectedModel = model || (forDefaults || session ? undefined : defaultModel)
  const refresh = catalog?.refresh
  const [elapsed, setElapsed] = useState(0)
  const choices = catalog?.state?.choices
  const groups = modelGroups(ids ?? [], choices)
  const [source, setSource] = useState<string>()
  const multi = groups.size > 1
  const provider = multi ? source !== undefined && groups.has(source) ? source : undefined : groups.keys().next().value
  const [candidate, setCandidate] = useState<string>()
  const previous = useRef<string | undefined>(undefined)
  const sourceBack = useRef<HTMLDivElement>(null)
  useEffect(() => { if (source !== undefined) sourceBack.current?.focus({ preventScroll: true }) }, [source])
  useEffect(() => {
    if (!started || error || refreshing) return
    // 只在菜单打开后的 effect 中读时钟，计算缓存有效期和已等待秒数。
    if (ids) {
      if (!choices && Date.now() - started >= 60_000) refresh?.()
      return
    }
    const update = () => setElapsed(Math.floor((Date.now() - started) / 1000))
    update()
    const timer = window.setInterval(update, 1000)
    return () => clearInterval(timer)
  }, [started, ids, error, refresh, refreshing, choices])
  const back = () => { previous.current = candidate; setCandidate(undefined) }
  if (candidate && ids?.includes(candidate)) return <DropdownMenuGroup onKeyDown={event => {
    if (event.key === 'ArrowLeft') { event.preventDefault(); back() }
  }}>
    <ModelDepth session={session} forDefaults={forDefaults} agent={agent} model={model} candidate={candidate} current={candidate === selectedModel} thought={thought}
      disabled={disabled} back={back} onChange={(id, value) => onChange(!forDefaults && id === defaultModel && agent.description === 'codeagent' ? '' : id, value)} />
  </DropdownMenuGroup>
  if (error) return <DropdownMenuItem onSelect={event => { event.preventDefault(); refresh?.() }}>{error} · 重试</DropdownMenuItem>
  if (waiting && !ids) return <DropdownMenuItem disabled>电脑正忙，空闲后自动更新</DropdownMenuItem>
  if (!ids) return <DropdownMenuItem disabled>读取模型中…{elapsed >= 2 && ` 已等待 ${elapsed} 秒，最多 30 秒`}</DropdownMenuItem>
  const locked = disabled || (!choices && (refreshing || waiting))
  const currentSource = choices?.find(c => c.id === selectedModel)?.provider ?? ''
  const showSources = multi && provider === undefined
  const goBack = () => { previous.current = provider; setSource(undefined) }
  const entries = showSources ? [...groups.keys()] : groups.get(provider ?? '') ?? []
  const fetchedAt = catalog?.state?.fetchedAt
  const refreshError = catalog?.state?.refreshError
  return <DropdownMenuGroup aria-label={showSources ? '模型服务商' : '模型'} onKeyDown={event => {
    if (multi && !showSources && event.key === 'ArrowLeft') { event.preventDefault(); goBack() }
  }}>
    {waiting && <DropdownMenuItem disabled>上次读取的模型，空闲后自动更新</DropdownMenuItem>}
    {showSources ? <DropdownMenuLabel>模型服务商</DropdownMenuLabel>
      : multi ? <DropdownMenuItem aria-label="返回服务商列表" ref={sourceBack} onSelect={event => { event.preventDefault(); goBack() }}>
        <ChevronLeft aria-hidden />{provider || '未上报服务商'}
      </DropdownMenuItem> : provider && <DropdownMenuLabel>{provider}</DropdownMenuLabel>}
    {model && !ids.includes(model) && !waiting && !refreshing ? <>
      <DropdownMenuItem disabled>当前模型未在列表中</DropdownMenuItem>
      {!forDefaults && <DropdownMenuItem disabled={disabled} onSelect={() => void onChange('', '')}>恢复助手默认</DropdownMenuItem>}
      <DropdownMenuSeparator />
    </> : !ids.length && <DropdownMenuItem disabled>助手未报告可选模型</DropdownMenuItem>}
    {entries.map(id => {
      const current = showSources ? currentSource === id && ids.includes(selectedModel ?? '') : selectedModel === id
      const label = showSources ? id || '未上报服务商' : choiceLabel(id, provider, false)
      return <DropdownMenuItem key={(showSources ? 'provider:' : 'model:') + id} title={id || label} disabled={locked}
        aria-current={current || undefined}
        className={current
          ? 'bg-accent font-semibold text-accent-foreground focus-visible:inset-ring-2 focus-visible:inset-ring-ring'
          : 'focus:bg-muted'}
        ref={node => { if (node && previous.current === id) { previous.current = undefined; node.focus() } }}
        onSelect={event => { event.preventDefault(); if (showSources) setSource(id); else setCandidate(id) }}>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <ChevronRight aria-hidden />
      </DropdownMenuItem>
    })}
    {choices && <>
      <DropdownMenuSeparator />
      <DropdownMenuItem disabled={refreshing} onSelect={event => { event.preventDefault(); refresh?.() }}>
        <RefreshCw aria-hidden />
        <span role="status">{refreshing ? '正在刷新…' : refreshError ? '刷新失败，重试' : '刷新模型'}</span>
        {fetchedAt && <span className="flex-1 text-right text-xs text-muted-foreground">{new Date(fetchedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>}
      </DropdownMenuItem>
    </>}
  </DropdownMenuGroup>
}

export function ModelPicker({ agent, model, disabled, onChange, thought, forDefaults, session, phone }: ModelProps) {
  const [saving, setSaving] = useState(false)
  const catalog = useContext(EmployeeCatalogContext)?.state
  const selected = model || (forDefaults || session ? undefined : agent.defaultModel || catalog?.defaultModel)
  const choice = catalog?.choices?.find(c => c.id === selected)
  const depth = thought || (forDefaults || session ? undefined : choice?.thought?.current)
  const placeholder = catalog && !catalog.ids && !catalog.error ? '读取模型中…' : '选择模型'
  const depthLabel = depth ? ' · ' + (depthLabels[depth] ?? depth) : ''
  const current = selected
    ? choiceLabel(selected, choice?.provider) + depthLabel
    : forDefaults ? '助手默认' : session ? '会话档位待确认' : placeholder
  const save = async (id: string, value: string) => {
    setSaving(true)
    try { await onChange(id, value) } finally { setSaving(false) }
  }
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button type="button" id={forDefaults ? 'assistant-model' : undefined} variant={forDefaults ? 'outline' : island || phone ? 'ghost' : 'secondary'}
        size="sm" disabled={disabled || saving} aria-label={(forDefaults ? '默认模型，当前 ' : '切换模型，当前 ') + current}
        className={forDefaults ? 'w-full min-w-0 justify-between' : 'max-w-full'} title={current}>
        {phone && selected ? <>
          <span className="truncate">{choiceLabel(selected, choice?.provider, false)}</span>
          {depthLabel && <span className="max-w-20 shrink-0 truncate">{depthLabel}</span>}
        </> : <span className={forDefaults || island ? 'truncate' : 'max-w-[min(11rem,32vw)] truncate @min-[640px]:max-w-56'}>{current}</span>}
        <ChevronDown />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" collisionPadding={12}
      className="w-max min-w-[min(14rem,85vw)] max-w-[min(26rem,calc(100vw-24px))] max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto">
      {forDefaults && model && <>
        <DropdownMenuItem onSelect={() => void save('', '')}>恢复助手默认</DropdownMenuItem>
        <DropdownMenuSeparator />
      </>}
      <ModelItems session={session} forDefaults={forDefaults} key={agent.id} agent={agent} model={model} thought={thought} disabled={disabled || saving} onChange={save} />
    </DropdownMenuContent>
  </DropdownMenu>
}

export function fileUrl(agent: string, conversation?: string, path?: string) {
  const query = new URLSearchParams()
  if (conversation) query.set('conversationId', conversation)
  if (path) query.set('path', path)
  return agentPath(agent) + '/files?' + query
}

function postFile(url: string, file: File, progress: (percent: number) => void, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    const xhr = new XMLHttpRequest()
    const fail = () => reject(Error('上传失败，请检查网络后重试'))
    reader.onerror = xhr.onerror = xhr.ontimeout = fail
    reader.onabort = xhr.onabort = fail
    signal.addEventListener('abort', () => { reader.abort(); xhr.abort() }, { once: true })
    reader.onload = () => {
      if (signal.aborted) return fail()
      xhr.open('POST', url)
      xhr.timeout = 120000
      xhr.responseType = 'json'
      xhr.setRequestHeader('Content-Type','application/json')
      xhr.upload.onprogress = e => { if (e.lengthComputable) progress(Math.min(99, Math.round(100 * e.loaded / e.total))) }
      xhr.onload = () => {
        if (xhr.status === 401) window.dispatchEvent(new Event('smbot:unauthorized'))
        if (xhr.status === 200 && xhr.response?.path) resolve(xhr.response.path)
        else reject(Error(xhr.response?.error ?? '上传失败'))
      }
      xhr.send(JSON.stringify({ name: file.name, data: String(reader.result).split(',')[1] }))
    }
    reader.readAsDataURL(file)
  })
}

export function AttachFiles({ agent, conversation, disabled, onBusy, onAttach, receive, onCompact, compactDisabled, phone }: {
  phone?: boolean
  agent: DigitalEmployeeAgent; conversation?: string; disabled: boolean; onBusy: (busy: boolean) => void; onAttach: (path: string) => void
  receive: React.RefObject<((files: FileList) => void) | null>; onCompact: () => void; compactDisabled: boolean
}) {
  const input = useRef<HTMLInputElement>(null)
  const catalog = useContext(EmployeeCatalogContext)?.state
  const [progress, setProgress] = useState('')
  const [failures,setFailures] = useState<File[]>([])
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])
  const upload = async (files: FileList | File[] | null) => {
    if (disabled || active.current || !files?.length) return
    const selection = Array.from(files)
    if (input.current) input.current.value = ''
    const controller = active.current = new AbortController()
    onBusy(true)
    for (const file of selection) {
      if (controller.signal.aborted) return
      if (!file.size || file.size > 32 * 1024 * 1024) { toast.error('文件不能为空或超过 32 MiB'); continue }
      const report = (n: number) => setProgress(file.name + ' · ' + n + '%')
      report(0)
      try {
        const path = await postFile(fileUrl(agent.id, conversation), file, report, controller.signal)
        if (!controller.signal.aborted) onAttach(path)
      } catch (err) {
        if (controller.signal.aborted) return
        toast.error(errorText(err))
        setFailures(prev => [...prev, file])
      }
    }
    active.current = null
    setProgress('')
    onBusy(false)
  }
  useEffect(() => {
    receive.current = upload
    return () => { receive.current = null }
  })
  const menuLabel = catalog?.compact ? '添加文件和压缩上下文' : '添加文件'
  return <>
    <Input ref={input} type="file" multiple className="hidden" aria-label="选择附件" onChange={event => void upload(event.target.files)} />
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant={island || phone ? 'ghost' : 'outline'} size={phone ? 'icon' : 'icon-sm'} disabled={disabled}
          aria-label={menuLabel} title={menuLabel}><Plus className={phone ? 'size-5' : undefined} /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top">
        <DropdownMenuItem onSelect={() => input.current?.click()}><Paperclip />添加文件</DropdownMenuItem>
        {catalog?.compact && <DropdownMenuItem disabled={compactDisabled} onSelect={onCompact}><Shrink />压缩上下文</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
    {progress && <span role="status" title={progress} className="max-w-36 truncate text-xs">{progress}</span>}
    {!!failures.length && <>
      <Button type="button" size="xs" variant="outline" disabled={disabled} title={failures.map(file => file.name).join('、')}
        onClick={() => { setFailures([]); void upload(failures) }}>重试 {failures.length} 项</Button>
      <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={() => setFailures([])}>移除</Button>
    </>}
  </>
}
