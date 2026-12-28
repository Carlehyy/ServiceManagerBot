import { useDraftExit } from './DraftExit'
import { Ellipsis, Eye, EyeOff, Plug } from 'lucide-react'
import { IconTile } from '@/components/reui/icon-tile'
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { botApi } from '@/lib/botApi'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { RequiredMark } from '@/components/required-mark'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/spinner'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import type { AcpHost, AcpWorkspaceView, OpenBotAssistant } from './acpWorkspace'

interface Connection {
  hostId: string
  port: number
  organization: string
  detected: boolean
  connected: boolean
  error?: string
}

interface Catalog {
  revision: string
  connections: Connection[]
  bots: OpenBotAssistant[]
}

type Operation = { hostId: string } & (
  | { op: 'sync' }
  | { op: 'connect'; port: number; organization: string; key: string }
  | { op: 'test'; id: string }
  | { op: 'toggle' | 'hide'; id: string; value: boolean }
)

const path = '/acp/openbot'
const message = (err: unknown) => err instanceof ApiError ? err.message : '无法连接 OpenBot，请稍后重试'

export function useOpenBot(workspace: AcpWorkspaceView, active = true) {
  const [catalog, setCatalog] = useState<Catalog>()
  const [failure, setFailure] = useState('')
  const [pending, setPending] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  // All hosts share one revision. Serialize mutations and keep credentials out of React state.
  const current = useRef<Catalog | undefined>(undefined)
  const busy = useRef(false)
  const refresh = useCallback(async () => {
    const data = await botApi<Catalog>('GET', path)
    if (!data?.revision || !Array.isArray(data.connections) || !Array.isArray(data.bots)) throw Error()
    current.current = data
    setCatalog(data)
    setFailure('')
    return data
  }, [])
  const run = useCallback(async (operation: Operation, silent = false) => {
    if (busy.current || !current.current) {
      if (!silent) toast.error('OpenBot 清单正在同步，请稍后重试')
      return false
    }
    busy.current = true
    setPending(operation.hostId)
    try {
      const data = await botApi<Catalog>('POST', path, { ...operation, revision: current.current.revision })
      if (!data?.revision || !Array.isArray(data.connections) || !Array.isArray(data.bots)) throw Error()
      current.current = data
      setCatalog(data)
      setErrors(old => ({ ...old, [operation.hostId]: '' }))
      const connection = data.connections.find(c => c.hostId === operation.hostId)
      if (connection?.error && ['sync', 'connect', 'test'].includes(operation.op)) {
        if (!silent) toast.error(connection.error)
        return false
      }
      if (operation.op === 'test') toast.success('OpenBot 连接正常')
      if (!silent && (operation.op === 'connect' || operation.op === 'sync')) {
        const count = data.bots.filter(bot => bot.hostId === operation.hostId && !bot.missing).length
        toast.success(count ? `已同步 ${count} 个 Bot，请在「我的助手」中启用` : '当前账号下没有可用的 Bot')
      }
      return true
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) await refresh().catch(() => setFailure('清单已变化，请重新加载'))
      if (operation.op === 'sync' || operation.op === 'connect') setErrors(old => ({ ...old, [operation.hostId]: message(err) }))
      if (!silent) toast.error(message(err))
      return false
    } finally {
      busy.current = false
      setPending('')
    }
  }, [refresh])
  const nodes = workspace.nodes
  const reload = useCallback(async (cancelled: () => boolean = () => false) => {
    if (busy.current) return
    busy.current = true
    let data: Catalog
    try { data = await refresh() }
    catch (err) { setFailure(message(err)); return }
    finally { busy.current = false }
    for (const connection of data.connections) {
      if (cancelled() || busy.current) break
      if (nodes[connection.hostId]?.state === 'online') await run({ op: 'sync', hostId: connection.hostId }, true)
    }
  }, [nodes, refresh, run])
  useEffect(() => {
    if (!active || !workspace.hosts.length) return
    let cancelled = false
    const scan = () => { void reload(() => cancelled) }
    const initial = window.setTimeout(scan, 0)
    const timer = window.setInterval(scan, 60_000)
    return () => { cancelled = true; clearTimeout(initial); clearInterval(timer) }
  }, [active, reload, workspace.hosts.length])
  return { catalog, failure, errors, run, pending, reload }
}

export const OpenBotContext = createContext<ReturnType<typeof useOpenBot> | null>(null)

export function OpenBotFailure() {
  const state = useContext(OpenBotContext)
  if (!state?.failure) return null
  return <Alert variant="destructive">
    <AlertTitle>OpenBot 清单加载失败</AlertTitle>
    <AlertDescription>{state.failure}</AlertDescription>
    <AlertAction><Button type="button" variant="outline" size="sm" onClick={() => void state.reload()}>重试</Button></AlertAction>
  </Alert>
}

export function OpenBotHost({ host, online, locked }: { host: AcpHost; online: boolean; locked: boolean }) {
  const state = useContext(OpenBotContext)
  const [open, setOpen] = useState(false)
  const [dirty, setDirty] = useState(false)
  const exit = useDraftExit(() => { setDirty(false); setOpen(false) }, dirty)
  const connection = state?.catalog?.connections.find(item => item.hostId === host.id)
  if (state?.failure) return <OpenBotFailure />
  if (state && !state.catalog) return <Skeleton role="status" aria-label="正在读取 OpenBot 连接" className="h-7 w-full" />
  if (!state?.catalog || !connection) return null
  const { connected, detected, port, organization } = connection
  const count = state.catalog.bots.filter(bot => bot.hostId === host.id && !bot.missing).length
  const error = state.errors[host.id] || connection.error
  const busy = state.pending === host.id
  const disabled = locked || !online || !!state.pending
  const status = !online ? '电脑离线' : busy ? '同步中…' : connected ? `已连接 · ${count} 个 Bot` : detected ? '已发现，待授权' : '未发现，可指定端口'
  return <div className="flex flex-wrap items-center justify-between gap-2">
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="text-sm font-medium">OpenBot</span>
      {online && !busy && error ? <Badge variant="warning-light" title={error}>连接异常</Badge>
        : <span className="text-xs text-muted-foreground">{status}</span>}
    </div>
    <div className="flex flex-wrap items-center gap-1">
      <Button size="sm" type="button" variant="ghost" disabled={disabled} onClick={() => setOpen(true)}>
        {busy && <Spinner data-icon="inline-start" />}
        {connected ? '管理连接' : '连接 OpenBot'}
      </Button>
      {connected && <Button size="sm" type="button" variant="ghost" disabled={disabled}
        onClick={() => void state.run({ op: 'sync', hostId: host.id })}>同步</Button>}
    </div>
    <Dialog open={open} onOpenChange={value => { if (!value && !busy) exit.requestClose() }}>
      <DialogContent showCloseButton={!busy} className="flex flex-col overflow-hidden sm:max-w-lg">
        <DialogHeader className="shrink-0">
          <div className="flex items-center gap-3 pe-7 text-start">
            <IconTile size="sm" variant="frame"><Plug /></IconTile>
            <div className="min-w-0">
              <DialogTitle>{connected ? '管理 OpenBot 连接' : '连接 OpenBot'}</DialogTitle>
              <DialogDescription className="wrap-anywhere">{host.name} · 新同步的 Bot 默认停用</DialogDescription>
            </div>
          </div>
        </DialogHeader>
        {exit.confirmation}
        <div className="-mx-1 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-1 py-1">
          {error && <Alert variant="warning"><AlertTitle>连接异常</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
          <form id="openbot-connect" onChange={event => {
            const values = new FormData(event.currentTarget)
            setDirty(values.get('port') !== String(port || 3001) || values.get('organization') !== (organization || 'default') || !!values.get('key'))
          }} onSubmit={async event => {
            event.preventDefault()
            const form = new FormData(event.currentTarget)
            if (await state.run({ op: 'connect', hostId: host.id, port: Number(form.get('port')),
              organization: String(form.get('organization')).trim(), key: String(form.get('key')).trim() })) { setDirty(false); setOpen(false) }
          }}>
            <FieldGroup className="grid min-w-0 gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="openbot-port">本地端口<RequiredMark /></FieldLabel>
                <Input disabled={busy} id="openbot-port" name="port" type="number" required min={1024} max={65535} defaultValue={port || 3001} />
                <FieldDescription>使用目标电脑上 127.0.0.1 的 OpenBot API 端口</FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="openbot-org">组织<RequiredMark /></FieldLabel>
                <Input disabled={busy} id="openbot-org" name="organization" required maxLength={200} defaultValue={organization || 'default'} />
              </Field>
              <Field className="sm:col-span-2">
                <FieldLabel htmlFor="openbot-key">OpenBot API 密钥</FieldLabel>
                <Input disabled={busy} id="openbot-key" name="key" maxLength={4096} type="password" autoComplete="new-password" />
                <FieldDescription>免登录模式可留空。使用安装令牌时，请在令牌前加 install: 前缀。请勿填写模型供应商的密钥。</FieldDescription>
              </Field>
            </FieldGroup>
          </form>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={exit.requestClose}>取消</Button>
          <Button type="submit" form="openbot-connect" disabled={disabled}>{busy && <Spinner data-icon="inline-start" />}连接并同步</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
}

export function OpenBotToggle({ bot }: { bot: OpenBotAssistant }) {
  const state = useContext(OpenBotContext)
  const [target, setTarget] = useState<boolean>()
  useEffect(() => setTarget(undefined), [bot.enabled, bot.hidden, bot.missing])
  const { enabled, id, hostId, name } = bot
  if (bot.missing) return <Badge variant="warning-light">已失效</Badge>
  if (bot.hidden) return <Badge variant="outline">已隐藏</Badge>
  const label = enabled ? '停用' : '启用'
  return <div className="inline-flex items-center gap-2">
    <Switch size="sm" checked={enabled} disabled={!state || !!state.pending} aria-label={label + '助手 ' + name} onCheckedChange={setTarget} />
    <Badge variant={enabled ? 'success-light' : 'outline'}>{enabled ? '已启用' : '已停用'}</Badge>
    <AlertDialog open={target === !enabled} onOpenChange={open => { if (!open && !state?.pending) setTarget(undefined) }}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>{label}助手？</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">{enabled ? `停用后，无法继续向「${name}」发送消息。历史会话仍会保留。` : `启用后，你可以在「数字员工」中与「${name}」对话。多个会话可能共用 Bot 的长期记忆。`}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={!!state?.pending} variant="ghost">取消</AlertDialogCancel>
          <AlertDialogAction disabled={!!state?.pending} onClick={async event => {
            event.preventDefault()
            if (await state?.run({ op: 'toggle', id, hostId, value: !enabled })) setTarget(undefined)
          }}>{state?.pending === hostId && <Spinner data-icon="inline-start" />}{label}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>
}

export function OpenBotActions({ bot, online, menu }: { bot: OpenBotAssistant; online: boolean; menu?: boolean }) {
  const state = useContext(OpenBotContext)
  const { hidden, missing, id, hostId } = bot
  const canTest = !hidden && !missing
  const mustDisable = bot.enabled && canTest
  const test = () => void state?.run({ op: 'test', id, hostId })
  const hide = () => void state?.run({ op: 'hide', id, hostId, value: !hidden })
  const visibilityLabel = hidden ? '取消隐藏' : '隐藏'
  if (menu) return <DropdownMenu>
    <DropdownMenuTrigger asChild><Button type="button" variant="ghost" size="icon-sm" title="管理助手" aria-label={`管理 ${bot.name}`}><Ellipsis /></Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      {canTest && <DropdownMenuItem disabled={!online || !!state?.pending} onSelect={test}><Plug />测试连接</DropdownMenuItem>}
      <DropdownMenuItem disabled={!!state?.pending || mustDisable} onSelect={hide}>
        {hidden ? <Eye /> : <EyeOff />}{mustDisable ? '停用后可隐藏' : visibilityLabel}
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
  return <div className="inline-flex items-center gap-1">
    {canTest && <Button type="button" size="sm" variant="ghost" disabled={!online || !!state?.pending} onClick={test}>测试连接</Button>}
    <Button type="button" size="sm" variant="ghost" disabled={!!state?.pending || mustDisable}
      title={mustDisable ? '请先停用助手' : undefined} onClick={hide}>{visibilityLabel}</Button>
  </div>
}
