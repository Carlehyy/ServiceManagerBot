import { useEffect, useRef, useState } from 'react'
import { ArrowRight, BookOpen, Check, Copy, Ellipsis, KeyRound, Link2, Plus, RefreshCw, Trash2, Webhook } from 'lucide-react'
import { toast } from 'sonner'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { CodeWindow, EmptyState } from '@/components/layout'
import { RequiredMark } from '@/components/required-mark'
import { Spinner } from '@/components/spinner'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { api, ApiError } from '@/lib/api'
import { Switch } from '@/components/ui/switch'
import { copyText } from '@/lib/clipboard'
import { createSmartRoutingKey, setChannelActive, verifyChannel, revokeSmartRoutingKey, smartRoutingErrorMessage, type SmartRoutingKey } from './smartRoutingApi'
import { formatRoutingTime, ingestExample, ingestUrl } from './smartRoutingFlow'

function receptionStatus(key: SmartRoutingKey) {
  if (key.expired) return { label: '密钥失效', variant: 'destructive-light' } as const
  if (!key.active) return { label: '已暂停', variant: 'outline' } as const
  if (key.lastUsedAt) return { label: '接收中', variant: 'outline' } as const
  if (key.verifiedAt) return { label: '已验证，待收件', variant: 'outline' } as const
  return { label: '待验证', variant: 'warning-light' } as const
}

function ChannelKeyDialog({ channel, close, rotate }: {
  channel: SmartRoutingKey
  close: () => void
  rotate: () => void
}) {
  const [result, setResult] = useState<{ token?: string; error?: string; legacy?: boolean }>({})
  const [copied, setCopied] = useState(false)
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const path = '/api/admin/smart-routing/channels/' + channel.id + '/reveal'
    api<{ token: string }>('POST', path, { revision: channel.revision }, { signal: controller.signal }).then(
      response => { if (!controller.signal.aborted) setResult({ token: response.token }) },
      error => {
        if (!controller.signal.aborted) setResult({
          legacy: error instanceof ApiError && error.code === 'legacy_key',
          error: smartRoutingErrorMessage(error, '密钥暂时无法读取，请重试'),
        })
      },
    )
    return () => controller.abort()
  }, [channel.id, channel.revision, attempt])
  const token = result.token
  return (
    <Dialog open onOpenChange={open => { if (!open) close() }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="break-all">「{channel.name}」的密钥</DialogTitle>
          <DialogDescription>
            {result.legacy ? '旧版通道没有保存密钥原文。原密钥仍有效，轮换后请同步更新发送端。'
              : channel.active ? '查看和复制不会更换当前密钥。' : '通道已暂停，恢复接收后可继续使用此密钥。'}
          </DialogDescription>
        </DialogHeader>
        {token ? (
          <Field>
            <FieldLabel htmlFor="current-channel-key">当前密钥</FieldLabel>
            <Input id="current-channel-key" value={token} readOnly autoComplete="off" spellCheck={false}
              className="font-mono" onFocus={event => event.currentTarget.select()} />
          </Field>
        ) : result.error ? (
          !result.legacy && <FieldError>{result.error}</FieldError>
        ) : <Spinner aria-label="正在读取密钥" />}
        <DialogFooter>
          <Button variant="outline" onClick={close}>关闭</Button>
          {token ? <Button onClick={async () => {
            const ok = await copyText(token)
            setCopied(ok)
            if (!ok) toast.error('自动复制不可用，请手动选中后复制')
          }}>{copied ? '已复制' : '复制密钥'}</Button> : result.legacy ? (
            <Button onClick={rotate}>轮换密钥</Button>
          ) : result.error && <Button onClick={() => { setResult({}); retry(n => n + 1) }}>重试</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function WebhookPanel({ endpoint, keys, onChanged, onRules, rules=[], autoEnabled, fallback }: {
  autoEnabled?: boolean
  fallback?: boolean
  rules?: readonly import('./smartRoutingApi').SmartRoutingRule[]
  onRules?: (source?: string) => void
  endpoint: string
  keys: readonly SmartRoutingKey[]
  /** 密钥增删后通知页面重新读取（规则草稿不动）。 */
  onChanged: () => void
}) {
  const [creating, setCreating] = useState(false)
  const [guide, setGuide] = useState(false)
  const [name, setName] = useState('')
  const [separate, setSeparate] = useState(false)
  const [rename, setRename] = useState<SmartRoutingKey | null>(null)
  const [viewing, setViewing] = useState<SmartRoutingKey | null>(null)
  const [rotation, setRotation] = useState<SmartRoutingKey | null>(null)
  const [sample, setSample] = useState<{ nonce: string; key: SmartRoutingKey } | null>(null)
  async function manage(key: SmartRoutingKey, action: 'rotate' | 'test') {
    setPending('probe')
    try {
      const path = '/api/admin/smart-routing/channels/' + key.id + '/' + action
      if (action === 'rotate') {
        const result = await api<{ token: string }>('POST', path, { revision: key.revision })
        setRotation(null)
        setIssued({ id: key.id, name: key.name, token: result.token })
      } else {
        const { nonce } = await api<{ nonce: string }>('POST', path, {})
        setSample({ nonce, key })
      }
      onChanged()
    } catch (e) {
      toast.error(smartRoutingErrorMessage(e, '通道已变化，请刷新后重试'))
    } finally {
      setPending(null)
    }
  }
  const [nameError, setNameError] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState<'create' | 'revoke' | 'toggle' | 'probe' | null>(null)
  const [issued, setIssued] = useState<{ id: string; name: string; token: string } | null>(null)
  const [testing, setTesting] = useState<SmartRoutingKey | null>(null)
  const [secret, setSecret] = useState('')
  const [probeError, setProbeError] = useState('')
  const [verified, setVerified] = useState(false)
  const [revoking, setRevoking] = useState<SmartRoutingKey | null>(null)
  const [copied, setCopied] = useState<'url' | 'token' | null>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const url = ingestUrl(endpoint, typeof location === 'undefined' ? '' : location.origin)

  function dismiss() {
    setCreating(false)
    setRename(null)
    setName('')
    setSeparate(false)
    setNameError('')
    setViewing(null)
    setIssued(null)
    setTesting(null)
    setSecret('')
    setCopied(null)
    setProbeError('')
    setVerified(false)
  }

  async function toggle(key: SmartRoutingKey) {
    setPending('toggle')
    setError('')
    try {
      await setChannelActive(key, !key.active)
      toast.success(key.active ? '已暂停接收新消息' : '已恢复接收')
    } catch (caught) {
      setError(smartRoutingErrorMessage(caught, '通道更新失败，请刷新后重试'))
    } finally {
      setPending(null)
      onChanged()
    }
  }

  async function probe() {
    const channel = issued ?? testing
    if (!channel) return
    setProbeError('')
    setPending('probe')
    try {
      const message = await verifyChannel(channel.id, issued?.token ?? secret.trim())
      if (message) setProbeError(message)
      else {
        setVerified(true)
        setSecret('')
        onChanged()
      }
    } catch {
      setProbeError('无法连接事件地址，请稍后重试')
    } finally { setPending(null) }
  }

  // 明文只留在当前交互周期：离开页面或身份失效时立即丢弃。
  useEffect(() => {
    const clear = () => { dismiss(); setName('') }
    window.addEventListener('pagehide', clear)
    window.addEventListener('smbot:unauthorized', clear)
    return () => {
      window.removeEventListener('pagehide', clear)
      window.removeEventListener('smbot:unauthorized', clear)
    }
  }, [])

  const copy = async (text: string, kind: 'url' | 'token') => {
    const ok = await copyText(text)
    setCopied(ok ? kind : null)
    if (!ok) toast.error('自动复制不可用，请手动选中后复制')
  }

  const create = async () => {
    const label = name.trim()
    if (!label || label.length > 64) { setNameError('通道名称须为 1 至 64 个字符'); return }
    setNameError('')
    setError('')
    setPending('create')
    try {
      if (rename) {
        await api('PATCH', '/api/admin/smart-routing/channels/' + rename.id, { revision: rename.revision, name: label })
        dismiss()
        setName('')
        onChanged()
        return
      }
      const created = await createSmartRoutingKey(label, separate)
      setCreating(false)
      setIssued({ id: created.key.id, name: created.key.name, token: created.token })
      setName('')
      onChanged()
    } catch (caught) {
      setNameError(smartRoutingErrorMessage(caught, '通道创建失败，请稍后重试'))
    } finally {
      setPending(null)
    }
  }

  const revoke = async () => {
    if (!revoking) return
    setPending('revoke')
    setError('')
    try {
      await revokeSmartRoutingKey(revoking.id)
      toast.success('密钥已撤销')
      setRevoking(null)
      onChanged()
    } catch (caught) {
      setError(smartRoutingErrorMessage(caught, '密钥撤销失败，请稍后重试'))
      setRevoking(null)
    } finally {
      setPending(null)
    }
  }

  const statuses = keys.map(receptionStatus)
  const receiving = statuses.filter(status => status.label === '接收中').length
  const unverified = statuses.filter(status => status.label === '待验证').length
  const openCreation = (element: HTMLElement) => {
    trigger.current = element
    setCreating(true)
    setError('')
  }
  const test = (key: SmartRoutingKey) => {
    setTesting(key)
    setError('')
  }

  return (
    <>
      <Frame spacing="sm" className="min-w-0">
        <FrameHeader className="flex-row flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <IconTile variant="frame" size="sm" aria-hidden>
              <Webhook />
            </IconTile>
            <div className="flex min-w-0 flex-col gap-0.5">
              <FrameTitle role="heading" aria-level={2}>
                接收通道
              </FrameTitle>
              <FrameDescription>
                {keys.length ? `共 ${keys.length} 个通道 · ${receiving} 个接收中` +
                  (unverified ? ` · ${unverified} 个待验证` : '') : '每个信息系统可使用独立通道。'}
              </FrameDescription>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" onClick={() => setGuide(true)}>
              <BookOpen aria-hidden data-icon="inline-start" />
              接入说明
            </Button>
            <Button type="button" variant="outline" onClick={onChanged}>
              <RefreshCw aria-hidden data-icon="inline-start" />
              刷新
            </Button>
            <Button type="button" onClick={event => openCreation(event.currentTarget)} disabled={!!pending || keys.length >= 5}>
              <Plus aria-hidden data-icon="inline-start" />
              新建通道
            </Button>
          </div>
        </FrameHeader>
        {error && (
          <Alert variant="destructive">
            <AlertTitle>通道操作失败</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {!keys.length ? (
          <FramePanel>
            <EmptyState icon={<KeyRound />} title="还没有通道"
              desc="为工单系统、告警平台等来源创建独立接收地址和密钥。" />
          </FramePanel>
        ) : (
          <FramePanel className="@container p-0">
            <Table aria-label="事件通道列表" className="@max-[54rem]:block">
              <TableHeader className="@max-[54rem]:sr-only">
                <TableRow>
                  <TableHead>通道名称</TableHead>
                  <TableHead>接收状态</TableHead>
                  <TableHead>近 24 小时</TableHead>
                  <TableHead>最近收件</TableHead>
                  <TableHead>来源与规则</TableHead>
                  <TableHead className="text-right">管理</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="@max-[54rem]:block">
                {keys.map((key, index) => (
                  <TableRow
                    key={key.id}
                    className="@max-[54rem]:grid @max-[54rem]:grid-cols-[minmax(0,1fr)_auto] @max-[54rem]:items-center"
                  >
                    <TableCell className="whitespace-normal">
                      <div className="flex min-w-0 items-center gap-2">
                        <IconTile variant="outline" size="sm" aria-hidden>
                          <Webhook />
                        </IconTile>
                        <span className="min-w-0 wrap-anywhere font-medium">{key.name}</span>
                      </div>
                      <span className="text-xs text-muted-foreground">{key.separate ? '逐条处理' : '按业务编号跟进'}</span>
                    </TableCell>
                    <TableCell>
                      {key.sample && (
                        <div className="flex flex-col items-start gap-1 whitespace-normal">
                          <span className="break-all text-xs text-muted-foreground">{key.sample.source} / {key.sample.type} · {key.sample.title}</span>
                          <Button type="button" variant="outline" size="sm" onClick={() => onRules?.(key.id)}>
                            样本通过 · 建规则
                          </Button>
                        </div>
                      )}
                      <Badge variant={statuses[index].variant}>{statuses[index].label}</Badge>
                    </TableCell>
                    <TableCell className="tabular-nums @max-[54rem]:col-span-2">
                      <span className="text-muted-foreground @min-[54rem]:hidden">近 24 小时 </span>
                      {key.received24h === undefined ? '—' : `${key.received24h} 条`}
                    </TableCell>
                    <TableCell className="tabular-nums @max-[54rem]:col-span-2">
                      <div className="flex flex-col gap-1">
                        <span>
                          <span className="text-muted-foreground @min-[54rem]:hidden">最近收件 </span>
                          {key.lastUsedAt ? formatRoutingTime(key.lastUsedAt) : '尚未收件'}
                        </span>
                        {key.expired ? (
                          <span className="text-xs text-muted-foreground">请撤销后重新创建</span>
                        ) : (
                          key.verifiedAt && (
                            <span className="text-xs text-muted-foreground">验证于 {formatRoutingTime(key.verifiedAt)}</span>
                          )
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="whitespace-normal @max-[54rem]:col-span-2 @min-[54rem]:max-w-56">
                      <div className="flex flex-wrap gap-1">
                        <Button type="button" variant="ghost" size="sm" onClick={() => onRules?.(key.id)}>
                          {autoEnabled === false && '自动处理已暂停 · '}
                          {rules.some(r => r.enabled && (!r.channelId || r.channelId === key.id))
                            ? rules.filter(r => r.enabled && (!r.channelId || r.channelId === key.id)).length + ' 条规则'
                            : fallback ? '超级助理判断' : '配置处理方式'}
                          <ArrowRight aria-hidden />
                        </Button>
                        {key.sources?.length ? (
                          key.sources.map(source => (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              key={source}
                              className="max-w-full"
                              title={source}
                              aria-label={`查看 ${source} 的路由规则`}
                              onClick={() => onRules?.(key.id)}
                            >
                              <span className="truncate">{source}</span>
                              <ArrowRight aria-hidden />
                              规则
                            </Button>
                          ))
                        ) : (
                          <span className="text-muted-foreground">暂无来源</span>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="@max-[54rem]:col-span-2">
                      <div className="flex flex-wrap items-center gap-2 @min-[54rem]:justify-end">
                        {key.active && !key.lastUsedAt && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={!!pending}
                            onClick={event => {
                              trigger.current = event.currentTarget
                              test(key)
                            }}
                          >
                            验证接入
                          </Button>
                        )}
                        {!key.expired && (
                          <Button type="button" variant="outline" size="sm" disabled={!!pending} onClick={() => void toggle(key)}>
                            {key.active ? '暂停接收' : '恢复接收'}
                          </Button>
                        )}
                        {!key.active && !key.expired && <span className="text-xs text-muted-foreground wrap-anywhere">
                          恢复后参与匹配 · {rules.filter(r=>r.enabled&&(!r.channelId||r.channelId===key.id)).map(r=>r.name).join('、')||'无启用规则，沿用兜底设置'}
                        </span>}
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              type="button"
                              size="icon-sm"
                              variant="ghost"
                              disabled={!!pending}
                              aria-label={`管理通道：${key.name}`}
                              onFocus={event => {
                                trigger.current = event.currentTarget
                              }}
                            >
                              <Ellipsis aria-hidden />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            {key.active && !!key.lastUsedAt && (
                              <DropdownMenuItem onSelect={() => test(key)}>验证接入</DropdownMenuItem>
                            )}
                            {!key.expired && <DropdownMenuItem onSelect={() => setViewing(key)}>查看密钥</DropdownMenuItem>}
                            <DropdownMenuItem onSelect={() => setGuide(true)}>接入说明</DropdownMenuItem>
                            {!key.expired && (
                              <DropdownMenuItem
                                onSelect={() => {
                                  setName(key.name)
                                  setRename(key)
                                  setCreating(true)
                                }}
                              >
                                修改名称
                              </DropdownMenuItem>
                            )}
                            {key.active && <DropdownMenuItem onSelect={() => void manage(key, 'test')}>投递测试样本</DropdownMenuItem>}
                            <DropdownMenuItem onSelect={() => onRules?.(key.id)}>查看通道规则</DropdownMenuItem>
                            {!key.expired && <DropdownMenuItem onSelect={() => setRotation(key)}>轮换密钥</DropdownMenuItem>}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem variant="destructive" onSelect={() => setRevoking(key)}>
                              <Trash2 aria-hidden />
                              撤销通道
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </FramePanel>
        )}
      </Frame>
      {!!keys.length && (
        <p className="text-xs text-muted-foreground">
          {keys.length >= 5 && '已达到 5 个通道上限。'}来源取自近 7 天的消息，每个通道最多显示最近 10 个。暂停不影响在办事项。
        </p>
      )}
      {viewing && <ChannelKeyDialog channel={viewing} close={() => setViewing(null)}
        rotate={() => { setRotation(viewing); setViewing(null) }} />}
      <Dialog open={guide} onOpenChange={setGuide}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>接入说明</DialogTitle>
            <DialogDescription>新建通道后，将事件地址和该通道的密钥填入来源系统，发送一条消息后刷新核对收件时间。</DialogDescription>
          </DialogHeader>
          <div className="flex min-w-0 flex-col gap-6">
            <section aria-labelledby="webhook-url-title" className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h3 id="webhook-url-title" className="text-sm font-medium">
                  事件地址
                </h3>
                <Badge variant="outline">POST</Badge>
              </div>
              <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
                <InputGroup className="min-w-0 flex-1">
                  <InputGroupAddon>
                    <Link2 aria-hidden />
                  </InputGroupAddon>
                  <InputGroupInput
                    readOnly
                    value={url}
                    aria-labelledby="webhook-url-title"
                    className="font-mono"
                    autoComplete="off"
                    spellCheck={false}
                    onFocus={event => event.currentTarget.select()}
                  />
                </InputGroup>
                <Button type="button" variant="outline" className="shrink-0" onClick={() => void copy(url, 'url')}>
                  {copied === 'url' ? <Check data-icon="inline-start" aria-hidden /> : <Copy data-icon="inline-start" aria-hidden />}
                  {copied === 'url' ? '已复制' : '复制地址'}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">跨网络使用时请通过 HTTPS 访问，保护请求中的密钥。</p>
            </section>
            <section aria-labelledby="webhook-example-title" className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h3 id="webhook-example-title" className="text-sm font-medium">
                  请求示例
                </h3>
                <Badge variant="outline">JSON</Badge>
              </div>
              <CodeWindow className="whitespace-pre-wrap">{ingestExample(url)}</CodeWindow>
              <p className="text-xs text-muted-foreground">
                由来源系统或转换脚本映射成以上字段。每次变化使用新的 event_id，同一业务的 thread_id 保持不变。
              </p>
              <p className="text-sm">GitHub 可用仓库和 Issue 编号作业务编号，私信用会话编号，邮件用邮件线程编号。</p>
              <p className="text-xs text-muted-foreground">
                新建规则时可以直接选这个通道。重复投递同一条消息只处理一次，内容变了请换新的 event_id。
              </p>
              <p className="text-xs text-muted-foreground">
                可选字段 thread_id 用于关联同一事项。工单有新进展时，沿用原工单号并发送新的事件编号。
              </p>
            </section>
          </div>
          <DialogFooter>
            <Button type="button" onClick={() => setGuide(false)}>
              知道了
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={!!rotation}
        onOpenChange={open => {
          if (!open) setRotation(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>轮换「{rotation?.name}」的密钥？</AlertDialogTitle>
            <AlertDialogDescription>确认后旧密钥立即失效，请同步更新发送端。通道、规则和历史消息保留。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={!!pending}
              onClick={event => {
                event.preventDefault()
                if (rotation) void manage(rotation, 'rotate')
              }}
            >
              轮换密钥
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Dialog
        open={!!sample}
        onOpenChange={open => {
          if (!open) setSample(null)
        }}
      >
        <DialogContent className="flex max-h-[85dvh] flex-col overflow-y-auto">
          <DialogHeader>
            <DialogTitle>测试「{sample?.key.name}」</DialogTitle>
            <DialogDescription>
              用来源系统或转换脚本投递一次，30 分钟内有效。不建任务、不占用正式编号。通道 ID 为 {sample?.key.id}
            </DialogDescription>
          </DialogHeader>
          <CodeWindow className="whitespace-pre-wrap">
            {ingestExample(ingestUrl('/api/smart-routing/test-ingest', typeof location === 'undefined' ? '' : location.origin))
              .replace("'{", `'{"nonce":"${sample?.nonce}","event":{`)
              .replace("}'", "}}'")}
          </CodeWindow>
          <DialogFooter>
            <Button
              onClick={() => {
                onChanged()
                setSample(null)
              }}
            >
              已投递，刷新状态
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={creating || !!issued || !!testing}
        onOpenChange={open => {
          if (!open && !pending) dismiss()
        }}
      >
        <DialogContent returnFocusTo={() => trigger.current} className="sm:max-w-lg">
          {creating ? (
            <form
              noValidate
              className="flex flex-col gap-4"
              onSubmit={event => {
                event.preventDefault()
                void create()
              }}
            >
              <DialogHeader>
                <DialogTitle>{rename ? '修改通道名称' : '新建通道'}</DialogTitle>
                <DialogDescription>
                  {rename ? '通道 ID 保持不变，历史记录保留原名称。' : '用信息系统的名称区分通道，创建后可随时在通道菜单查看密钥。'}
                </DialogDescription>
              </DialogHeader>
              <Field data-invalid={!!nameError}>
                <FieldLabel htmlFor="webhook-key-name">
                  通道名称
                  <RequiredMark />
                </FieldLabel>
                <Input
                  id="webhook-key-name"
                  required
                  autoComplete="off"
                  maxLength={64}
                  placeholder="例如：客户工单系统"
                  value={name}
                  disabled={!!pending}
                  aria-invalid={!!nameError}
                  onChange={event => setName(event.target.value)}
                />
                {nameError ? (
                  <FieldError>{nameError}</FieldError>
                ) : (
                  <FieldDescription>已使用 {keys.length} / 5 个通道</FieldDescription>
                )}
              </Field>
              {!rename && (
                <Field>
                  <FieldLabel htmlFor="channel-separate">
                    <Switch id="channel-separate" checked={separate} onCheckedChange={setSeparate} />
                    逐条处理
                  </FieldLabel>
                  <FieldDescription>
                    {separate ? '每条消息独立跟进。' : '默认按业务编号 thread_id 跟进，没有编号时逐条处理。'}
                  </FieldDescription>
                </Field>
              )}
              <DialogFooter>
                <Button type="button" variant="ghost" onClick={dismiss} disabled={!!pending}>
                  取消
                </Button>
                <Button type="submit" disabled={!!pending}>
                  {pending && <Spinner data-icon="inline-start" />}
                  {rename ? '保存名称' : '创建通道'}
                </Button>
              </DialogFooter>
            </form>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle className="break-all">
                  {issued ? `已签发「${issued.name}」的密钥` : `验证「${testing?.name}」`}
                </DialogTitle>
                <DialogDescription>
                  {issued ? '稍后可在通道菜单中查看密钥。' : '输入创建通道时保存的密钥。'}
                  验证只检查当前地址和密钥，不会派发任务。
                </DialogDescription>
              </DialogHeader>
              {issued ? (
                <div className="flex min-w-0 flex-col gap-2">
                  <Field>
                    <FieldLabel htmlFor="issued-url">事件地址</FieldLabel>
                    <div className="flex min-w-0 gap-2">
                      <Input id="issued-url" readOnly value={url} onFocus={event => event.currentTarget.select()} />
                      <Button type="button" variant="outline" onClick={() => void copy(url, 'url')}>
                        {copied === 'url' ? '已复制' : '复制地址'}
                      </Button>
                    </div>
                  </Field>
                  <FieldLabel htmlFor="issued-key">通道密钥</FieldLabel>
                  <Input
                    id="issued-key"
                    readOnly
                    value={issued?.token ?? ''}
                    aria-label="Webhook 密钥"
                    className="font-mono"
                    autoComplete="off"
                    spellCheck={false}
                    onFocus={event => event.currentTarget.select()}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      if (issued) void copy(issued.token, 'token')
                    }}
                  >
                    {copied === 'token' ? (
                      <Check data-icon="inline-start" aria-hidden />
                    ) : (
                      <Copy data-icon="inline-start" aria-hidden />
                    )}
                    {copied === 'token' ? '已复制' : '复制密钥'}
                  </Button>
                </div>
              ) : (
                !verified && (
                  <Field>
                    <FieldLabel htmlFor="verify-token">通道密钥</FieldLabel>
                    <Input
                      id="verify-token"
                      type="password"
                      autoComplete="off"
                      maxLength={256}
                      value={secret}
                      disabled={!!pending}
                      onChange={event => setSecret(event.target.value)}
                    />
                  </Field>
                )
              )}
              {probeError && (
                <Alert variant="destructive">
                  <AlertTitle>验证失败</AlertTitle>
                  <AlertDescription>{probeError}</AlertDescription>
                </Alert>
              )}
              {verified && (
                <Alert variant="success" role="status">
                  <AlertTitle>验证通过</AlertTitle>
                  <AlertDescription>平台连接和密钥已验证。请用来源系统投递测试样本，核对实际收件。</AlertDescription>
                </Alert>
              )}
              <DialogFooter>
                {!verified && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={!!pending || (!issued && !secret.trim())}
                    onClick={() => void probe()}
                  >
                    {pending === 'probe' && <Spinner data-icon="inline-start" />}验证接入
                  </Button>
                )}
                {issued && verified && <Button type="button" variant="outline" disabled={!!pending} onClick={() => {
                  const key = keys.find(k => k.id === issued.id)
                  if (key) { dismiss(); void manage(key, 'test') }
                  else onChanged()
                }}>{keys.some(k => k.id === issued.id) ? '投递测试样本' : '刷新通道'}</Button>}
                <Button type="button" disabled={!!pending} onClick={dismiss}>
                  {issued ? '我已保存' : verified ? '完成' : '取消'}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={revoking !== null}
        onOpenChange={open => {
          if (!open && pending !== 'revoke') setRevoking(null)
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <Trash2 />
            </AlertDialogMedia>
            <AlertDialogTitle>撤销「{revoking?.name}」？</AlertDialogTitle>
            <AlertDialogDescription>密钥永久失效，关联的待执行任务可能中断。只想暂时停收，请改用暂停接收。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel variant="ghost">取消</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={pending === 'revoke'} onClick={() => void revoke()}>
              {pending === 'revoke' && <Spinner data-icon="inline-start" />}撤销
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
