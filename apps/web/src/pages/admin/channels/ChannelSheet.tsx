import { useEffect, useRef, useState } from 'react'
import { Copy, Plug, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { AlertDialogContent } from '@/components/dialog-content'
import { RequiredMark } from '@/components/required-mark'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Field, FieldGroup, FieldLabel, FieldDescription, FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { api } from '@/lib/api'
import { copyText } from '@/lib/clipboard'
import { employeeModels, modelLabel } from '../digital-employee/digitalEmployeeApi'
import { endpoint, errorText, path, sources, type Channel, type Kind, type View } from './channelApi'
import { DiscordScope } from './DiscordScope'
import { ChannelLogo } from './ChannelLogo'
import { WechatLogin } from './WechatLogin'

const instructions = {
  discord: <>在 <a className="underline" href="https://discord.com/developers/applications" target="_blank" rel="noopener noreferrer">Discord 开发者门户</a> 获取 Bot Token。邀请机器人加入服务器，并授予查看频道、发送消息和读取消息历史的权限。</>,
  wechat: '扫码并在手机上确认，保存后接收微信私聊文本。',
  feishu: '开启自建应用的机器人能力，使用长连接订阅 im.message.receive_v1，授予收发消息权限并发布。',
  dingtalk: '在钉钉开放平台启用机器人，选择 Stream 模式并发布应用。',
  mqtt: '使用 MQTT 或 MQTTS 地址。内网 Broker 需先在服务器上允许对应主机和端口。',
  webhook: '保存后获取专用地址和密钥。调用方发送文本，助手的回复直接随请求返回。',
}

type Entry = [key: string, label: string, placeholder: string, optional?: boolean]
const fields: Record<Kind, Entry[]> = {
  feishu: [['appId', 'App ID', 'cli_…'], ['secret', 'App Secret', '输入应用密钥']],
  dingtalk: [['appId', 'Client ID', 'ding…'], ['secret', 'Client Secret', '输入应用密钥']],
  mqtt: [
    ['broker', 'Broker 地址', 'mqtts://broker.example.org:8883'],
    ['username', '用户名', '匿名访问可留空', true], ['secret', '密码', '匿名访问可留空', true],
    ['subscribeTopic', '订阅主题', 'devices/+/in'], ['publishTopic', '回复主题', 'devices/{client_id}/out'],
  ],
  discord: [['secret', 'Bot Token', '粘贴机器人的令牌']],
  wechat: [], webhook: [],
}

function CopyField({ label, value }: { label: string; value: string }) {
  return <Field>
    <FieldLabel htmlFor={'copy-' + label}>{label}</FieldLabel>
    <div className="flex min-w-0 items-center gap-2">
      <Input id={'copy-' + label} readOnly value={value} onFocus={e => e.target.select()} />
      <Button type="button" variant="outline" aria-label={'复制' + label} onClick={async () => {
        if (await copyText(value)) toast.success('已复制')
        else toast.error('请手动选择并复制')
      }}><Copy aria-hidden /></Button>
    </div>
  </Field>
}

function HookInfo({ row, token }: { row: Channel; token?: string }) {
  return <>
    {token && <>
      <Alert variant="success"><AlertTitle>通道已保存</AlertTitle><AlertDescription>密钥只显示一次，请在关闭前复制</AlertDescription></Alert>
      <CopyField label="密钥" value={token} />
    </>}
    <CopyField label="请求地址" value={endpoint(row)} />
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">POST 请求示例</h3>
      <pre className="whitespace-pre-wrap break-all bg-muted p-3 font-mono text-xs">{'Authorization: Bearer <密钥>\nContent-Type: application/json\n\n{"id":"event-1","sender":"client-1","text":"你好"}'}</pre>
      <p className="text-xs text-muted-foreground">每条消息使用唯一的 id。同一 sender 可连续对话，返回值中的 text 是助手回复。</p>
    </div>
  </>
}

interface Props { kind: Kind; view: View; close(): void; onChange(view: View): void }

export function ChannelSheet({ kind, view, close, onChange }: Props) {
  const row = view.channels.find(c => c.kind === kind)
  const [agentId, setAgent] = useState(row?.agentId ?? '')
  const [model, setModel] = useState(row?.model ?? '')
  const [models, setModels] = useState<string[]>()
  const [modelError, setModelError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [enabled, setEnabled] = useState(row?.enabled ?? false)
  const [config, setConfig] = useState<Record<string, string>>(() => {
    if (kind !== 'discord') return row?.config ?? {}
    const scope: Record<string, string> = { allowAllChannels: 'true', ...row?.config }
    for (const key of ['channelIds', 'userIds']) {
      if (scope[key]) scope[key] = scope[key].replaceAll(',', '\n')
    }
    return scope
  })
  const [loginId, setLoginId] = useState<string>()
  const [scanning, setScanning] = useState(false)
  const [rotate, setRotate] = useState(kind === 'webhook' && row?.state === 'expired')
  const [token, setToken] = useState<string>()
  const [pending, setPending] = useState<'save' | 'delete' | 'probe'>()
  const [confirm, setConfirm] = useState<'delete' | 'rotate'>()
  const [error, setError] = useState('')
  const [agentError, setAgentError] = useState(false)
  const trigger = useRef<HTMLElement | null>(null)
  const form = useRef<HTMLFormElement>(null)
  const agent = view.agents.find(a => a.id === agentId)
  const isHook = kind === 'webhook'
  const needsScan = kind === 'wechat' && !loginId && (!row || scanning || row.state === 'expired')
  const name = sources[kind].name

  useEffect(() => {
    setModels(undefined)
    setModelError(false)
    if (!agent?.online) return
    const controller = new AbortController()
    const { signal } = controller
    employeeModels(agent.id, signal).then(ids => { if (!signal.aborted) setModels(ids) })
      .catch(() => { if (!signal.aborted) setModelError(true) })
    return () => controller.abort()
  }, [agent?.id, agent?.online, attempt])

  async function submit(action: 'probe' | 'save' | 'delete', confirmed = false) {
    if (pending || (needsScan && action !== 'delete')) return
    if (action !== 'delete') {
      if (!form.current?.reportValidity()) return
      if (!agent) {
        setAgentError(true)
        document.getElementById('channel-agent')?.focus()
        return
      }
      if (action === 'save' && isHook && rotate && !confirmed) { setConfirm('rotate'); return }
    }
    setPending(action)
    setError('')
    const url = path + '/' + kind
    const values = Object.fromEntries(Object.entries(config).filter(([, v]) => v !== ''))
    const draft = { revision: row?.revision ?? null, agentId, model: model || undefined, enabled,
      loginId, rotate: isHook && rotate, config: kind === 'wechat' ? {} : values }
    try {
      if (action === 'probe') {
        await api('POST', url + '/probe', draft)
        if (kind === 'wechat' && loginId) toast.success('扫码授权和助手握手通过，请保存通道')
        else toast.success(isHook ? '助手握手成功，未发送消息' : '通道检测和助手握手通过')
        return
      }
      const { token: issued, ...next } = await api<View & { token?: string }>(action === 'delete' ? 'DELETE' : 'PUT', url,
        action === 'delete' ? { revision: row?.revision } : draft)
      onChange(next)
      if (issued) setToken(issued)
      else { toast.success(action === 'delete' ? '已移除通道' : '通道已保存'); close() }
    } catch (err) { setError(errorText(err)) }
    finally { setPending(undefined); setConfirm(undefined) }
  }

  return <Sheet open onOpenChange={open => { if (!open && !pending) close() }}>
    <SheetContent className="data-[side=right]:w-full data-[side=right]:sm:max-w-lg"
      showCloseButton={!pending} onOpenAutoFocus={() => { trigger.current = document.activeElement as HTMLElement }}
      onCloseAutoFocus={e => { e.preventDefault(); trigger.current?.focus() }}>
      <SheetHeader>
        <SheetTitle className="flex items-center gap-2"><ChannelLogo kind={kind} />{name} 通道</SheetTitle>
        <SheetDescription>{instructions[kind]}</SheetDescription>
      </SheetHeader>
      {token && row ? <>
        <FieldGroup className="min-h-0 flex-1 overflow-y-auto px-4"><HookInfo row={row} token={token} /></FieldGroup>
        <SheetFooter><Button type="button" onClick={close}>完成</Button></SheetFooter>
      </> : <>
        <form ref={form} className="min-h-0 flex-1 overflow-y-auto px-4 py-1" onSubmit={e => { e.preventDefault(); void submit('save') }}>
          <FieldGroup className="gap-4">
            {kind === 'wechat' && <WechatLogin bot={row?.config.appId} disabled={!!pending} onLogin={id => {
              setLoginId(id)
              setScanning(!id)
              setError('')
            }} />}
            {fields[kind].map(([key, label, placeholder, optional]) => {
              const password = key === 'secret'
              const keep = password && row?.hasSecret
              const required = !optional && !keep
              return <Field key={key}>
                <FieldLabel htmlFor={'channel-' + key}>{label}{required && <RequiredMark />}</FieldLabel>
                <Input id={'channel-' + key} type={password ? 'password' : 'text'} required={required}
                  autoComplete={password ? 'new-password' : 'off'} disabled={!!pending}
                  placeholder={keep ? '已配置，留空保留原值' : placeholder} value={config[key] ?? ''}
                  maxLength={password ? 4096 : 512} onChange={e => setConfig({ ...config, [key]: e.target.value })} />
              </Field>
            })}
            {kind === 'discord' && <DiscordScope config={config} disabled={!!pending} onChange={setConfig} />}
            {kind === 'mqtt' && <p className="text-xs text-muted-foreground">订阅主题可用一个 + 匹配设备，回复主题用 {'{client_id}'} 代入设备名。两个主题不能重叠。</p>}
            {isHook && row && <>
              <HookInfo row={row} />
              <Field orientation="horizontal">
                <FieldLabel htmlFor="rotate">重新生成密钥</FieldLabel>
                <Switch id="rotate" checked={rotate} onCheckedChange={setRotate} disabled={!!pending} />
              </Field>
            </>}
            <Field>
              <FieldLabel htmlFor="channel-agent">处理助手<RequiredMark /></FieldLabel>
              {view.agents.length ? <Select value={agent?.id ?? ''} disabled={!!pending} onValueChange={id => {
                setAgent(id); setModel(''); setAgentError(false)
              }}>
                <SelectTrigger className="w-full" id="channel-agent"><SelectValue placeholder="选择已启用的助手" /></SelectTrigger>
                <SelectContent>{view.agents.map(a => <SelectItem key={a.id} value={a.id}>{a.name}{!a.online && ' · 电脑离线'}</SelectItem>)}</SelectContent>
              </Select> : <Button type="button" variant="outline" asChild><a href="/assistants">前往我的助手</a></Button>}
              {!view.agents.length && <FieldDescription>请先启用一位自己的 ACP 助手</FieldDescription>}
              {agentError && <FieldError>请选择处理助手</FieldError>}
              {agent && <FieldDescription className="break-all">工作目录随助手设置 · {agent.cwd}</FieldDescription>}
            </Field>
            {agent && <Field>
              <FieldLabel htmlFor="channel-model">模型</FieldLabel>
              <Select value={model || '_default'} onValueChange={value => setModel(value === '_default' ? '' : value)} disabled={!!pending}>
                <SelectTrigger id="channel-model" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="_default">跟随助手{agent.model && ' · ' + modelLabel(agent.model)}</SelectItem>
                  {[...new Set([...(models ?? []), ...(model ? [model] : [])])].map(id => <SelectItem key={id} value={id}>{modelLabel(id)}</SelectItem>)}
                </SelectContent>
              </Select>
              {agent.online && !models && !modelError && <FieldDescription role="status">正在读取可用模型…</FieldDescription>}
              {!agent.online && <FieldDescription>电脑离线，连接后可选择模型</FieldDescription>}
              {modelError && <div className="flex items-center gap-2" role="status">无法读取模型
                <Button type="button" variant="outline" size="sm" onClick={() => setAttempt(x => x + 1)}>重试</Button>
              </div>}
            </Field>}
            <Field orientation="horizontal">
              <FieldLabel htmlFor="channel-enable">启用通道</FieldLabel>
              <Switch id="channel-enable" checked={enabled} onCheckedChange={setEnabled} disabled={!!pending} />
            </Field>
            <p className="text-xs text-muted-foreground">启用后，外部消息将在你的电脑上由所选助手处理，回复会发回来源。</p>
          </FieldGroup>
        </form>
        <SheetFooter>
          {error && <Alert variant="destructive"><AlertTitle>操作未完成</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {row && <Button type="button" variant="ghost" size="icon" aria-label="移除通道" disabled={!!pending} onClick={() => setConfirm('delete')}><Trash2 aria-hidden /></Button>}
            <Button type="button" variant="ghost" disabled={!!pending} onClick={close}>取消</Button>
            <Button type="button" variant="outline" disabled={!!pending || !agent || needsScan} onClick={() => void submit('probe')}>
              {pending === 'probe' ? <Spinner data-icon="inline-start" /> : <Plug data-icon="inline-start" aria-hidden />}{isHook ? '测试助手' : '测试连接'}
            </Button>
            <Button type="button" disabled={!!pending || !view.agents.length || needsScan} onClick={() => void submit('save')}>
              {pending === 'save' && <Spinner data-icon="inline-start" />}保存
            </Button>
          </div>
        </SheetFooter>
      </>}
      <AlertDialog open={!!confirm} onOpenChange={open => { if (!open && !pending) setConfirm(undefined) }}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 aria-hidden /></AlertDialogMedia>
            <AlertDialogTitle>{confirm === 'delete' ? '移除' + name + '通道？' : '重新生成密钥？'}</AlertDialogTitle>
            <AlertDialogDescription>{confirm === 'delete' ? '接入凭据和助手绑定将被删除，正在处理的消息会中断。' : '原密钥将立即失效，请同步更新调用方。'}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel variant="ghost" disabled={!!pending}>取消</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={!!pending} onClick={e => { e.preventDefault(); void submit(confirm === 'delete' ? 'delete' : 'save', true) }}>
              {pending && <Spinner data-icon="inline-start" />}{confirm === 'delete' ? '移除' : '重新生成'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SheetContent>
  </Sheet>
}
