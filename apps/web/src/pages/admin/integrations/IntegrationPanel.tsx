import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Copy, Hammer, KeyRound, Send, Trash2 } from 'lucide-react'
import { DialogContent } from '@/components/dialog-content'
import { RequiredMark } from '@/components/required-mark'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { IconTile } from '@/components/reui/icon-tile'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { copyText } from '@/lib/clipboard'
import type { XiaolubanIntegrationState, XiaolubanLastResult, XiaolubanMcpKey } from './integrationsApi'
import {
  formatIntegrationTime, TEST_OUTCOME_LABELS, XIAOLUBAN_KEY_NAME_MAX, XIAOLUBAN_TOKEN_MAX, xiaolubanRecipientTarget,
  type IntegrationOperation, type IntegrationResultView, type TestRequestCycle,
} from './integrationsFlow'

/**
 * 小鲁班的配置面板：居中弹窗，标题区固定、正文滚动。
 * 三个分区（发送 Token / 测试发送 / MCP 接入）全部搬进来，页面列表只保留入口。
 */
export function IntegrationPanel({ open, configured, recipient, returnFocusTo, onOpenChange, children }: {
  open: boolean
  configured: boolean
  /** 服务端固定的收件人：消息发给这个账号，不是发给登录者自己。 */
  recipient: string
  /** 关闭后焦点交还给打开它的卡片按钮。 */
  returnFocusTo: () => HTMLElement | null
  onOpenChange: (open: boolean) => void
  children?: ReactNode
}) {
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent
      returnFocusTo={returnFocusTo}
      className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-xl"
    >
      <DialogHeader className="shrink-0">
        <div className="flex min-w-0 items-start gap-3 pr-8">
          <IconTile variant="soft" size="sm" aria-hidden><Hammer /></IconTile>
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <DialogTitle>小鲁班</DialogTitle>
              <Badge variant={configured ? 'success-light' : 'outline'}>{configured ? '已连接' : '未连接'}</Badge>
            </div>
            <DialogDescription>{xiaolubanRecipientTarget(recipient)}发送 WeLink 消息，并在这里管理 MCP 接入密钥。</DialogDescription>
          </div>
        </div>
      </DialogHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col gap-6">{children}</div>
      </div>
    </DialogContent>
  </Dialog>
}

export function TokenSection({ configured, token, tokenError, saveError, pending, onTokenChange, onSave, onDisconnect }: {
  configured: boolean
  token: string
  tokenError: string
  saveError: string
  pending: IntegrationOperation
  onTokenChange: (value: string) => void
  onSave: () => void
  onDisconnect: () => void
}) {
  const busy = pending !== null
  return <section aria-labelledby="xiaoluban-token-title" className="flex flex-col gap-3">
    <div className="flex min-w-0 flex-col gap-0.5">
      <h3 id="xiaoluban-token-title" className="text-sm font-medium">发送 Token</h3>
      <p id="xiaoluban-token-help" className="text-xs text-muted-foreground">
        在 WeLink 中给 p_xiaoluban 发送「获取发送token」，将回复中的 Token 粘贴到这里。不要输入 WeLink 密码；Token 不会回显或保存在浏览器存储中。
      </p>
    </div>
    <form noValidate className="flex flex-col gap-3" onSubmit={event => { event.preventDefault(); onSave() }}>
      <Field data-invalid={Boolean(tokenError)}>
        <FieldLabel htmlFor="xiaoluban-token">{configured ? '新 Token' : 'Token'}<RequiredMark /></FieldLabel>
        <Input id="xiaoluban-token" type="password" required maxLength={XIAOLUBAN_TOKEN_MAX}
          autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="粘贴小鲁班发送 Token"
          value={token} disabled={busy} aria-invalid={Boolean(tokenError)}
          aria-describedby={tokenError ? 'xiaoluban-token-error' : 'xiaoluban-token-help'}
          onChange={event => onTokenChange(event.target.value)} />
        {tokenError && <FieldError id="xiaoluban-token-error">{tokenError}</FieldError>}
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={busy}>
          {pending === 'save' && <Spinner data-icon="inline-start" />}
          {pending === 'save' ? '正在保存…' : configured ? '更换 Token' : '保存 Token'}
        </Button>
        {configured && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onDisconnect}>
          {pending === 'disconnect' && <Spinner data-icon="inline-start" />}断开
        </Button>}
      </div>
    </form>
    {saveError && <Alert variant="destructive"><AlertTitle>Token 保存失败</AlertTitle><AlertDescription>{saveError}</AlertDescription></Alert>}
  </section>
}

export function TestSection({ configured, upstreamReady, lastResult, testStatus, testNotice, pending, onTest, onQuery }: {
  configured: boolean
  upstreamReady: boolean
  lastResult: XiaolubanLastResult | null
  testStatus: TestRequestCycle['status']
  testNotice: IntegrationResultView | null
  pending: IntegrationOperation
  onTest: () => void
  onQuery: () => void
}) {
  const busy = pending !== null
  return <section aria-labelledby="xiaoluban-test-title" className="flex flex-col gap-3">
    <div className="flex min-w-0 flex-col gap-0.5">
      <h3 id="xiaoluban-test-title" className="text-sm font-medium">测试发送</h3>
      <p className="text-xs text-muted-foreground">发送前会显示后端固定收件人和正文，必须人工确认。已受理不代表已送达。</p>
    </div>
    {!upstreamReady && <Alert variant="info">
      <AlertTitle>测试发送暂不可用</AlertTitle>
      <AlertDescription>上游尚未配置。仍可保存 Token 或签发 MCP 密钥，仅测试发送被禁用。</AlertDescription>
    </Alert>}
    {testNotice && <Alert variant={testNotice.variant}>
      <AlertTitle>{testNotice.title}</AlertTitle>
      <AlertDescription>{testNotice.detail}</AlertDescription>
      {/* 查询进行中周期会临时回到 sending：按钮必须一直挂着，否则被键盘聚焦的它会在查询开始时卸载，焦点掉回页面顶部。 */}
      {testStatus !== 'idle' && <AlertAction>
        <Button type="button" id="xiaoluban-test-query" variant="outline" size="sm" disabled={busy || testStatus === 'sending'} onClick={onQuery}>
          {pending === 'test' && <Spinner data-icon="inline-start" />}
          {pending === 'test' ? '正在查询…' : '查询结果'}
        </Button>
      </AlertAction>}
    </Alert>}
    <div>
      <Button type="button" variant="outline" disabled={busy || !configured || !upstreamReady || testStatus !== 'idle'} onClick={onTest}>
        <Send data-icon="inline-start" aria-hidden />测试发送
      </Button>
    </div>
    {lastResult && <p className="text-xs text-muted-foreground">
      最近测试 {TEST_OUTCOME_LABELS[lastResult.outcome]}
      {' · '}
      <time className="tabular-nums" dateTime={lastResult.at}>{formatIntegrationTime(lastResult.at)}</time>
    </p>}
  </section>
}

export function McpSection({ data, name, nameError, issueError, pending, revokingId, onNameChange, onIssue, onRevoke }: {
  data: XiaolubanIntegrationState
  name: string
  nameError: string
  issueError: string
  pending: IntegrationOperation
  revokingId: string | null
  onNameChange: (value: string) => void
  onIssue: () => void
  onRevoke: (key: XiaolubanMcpKey) => void
}) {
  const busy = pending !== null
  return <section aria-labelledby="mcp-title" className="flex flex-col gap-4">
    <div className="flex min-w-0 flex-col gap-0.5">
      <h3 id="mcp-title" className="text-sm font-medium">MCP 接入</h3>
      <p className="text-xs text-muted-foreground">复制服务地址，签发或撤销独立访问密钥。</p>
    </div>
    <McpAddress url={data.mcpUrl} remote={data.remoteMcp} />
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <h4 id="mcp-keys-title" className="text-sm font-medium">访问密钥</h4>
        <p className="text-xs text-muted-foreground">需先保存 Token；签发不依赖小鲁班上游配置，密钥明文只显示一次。</p>
      </div>
      <form noValidate className="flex flex-col gap-3" onSubmit={event => { event.preventDefault(); onIssue() }}>
        <Field data-invalid={Boolean(nameError)}>
          <FieldLabel htmlFor="mcp-key-name">密钥名称<RequiredMark /></FieldLabel>
          <div className="flex flex-wrap items-center gap-2">
            <Input id="mcp-key-name" required autoComplete="off" className="min-w-40 flex-1"
              placeholder="例如 值班电脑" value={name} disabled={busy} aria-invalid={Boolean(nameError)}
              aria-describedby={nameError ? 'mcp-key-name-error' : 'mcp-key-name-help'}
              onChange={event => onNameChange(event.target.value)} />
            <Button type="submit" variant="outline" disabled={busy || !data.connection.configured}>
              {pending === 'issue' ? <Spinner data-icon="inline-start" /> : <KeyRound data-icon="inline-start" aria-hidden />}
              {pending === 'issue' ? '正在签发…' : '签发密钥'}
            </Button>
          </div>
          {nameError
            ? <FieldError id="mcp-key-name-error">{nameError}</FieldError>
            : <FieldDescription id="mcp-key-name-help">最多 {XIAOLUBAN_KEY_NAME_MAX} 个字符，用于识别接入设备。</FieldDescription>}
        </Field>
      </form>
      {issueError && <Alert variant="destructive"><AlertTitle>密钥操作失败</AlertTitle><AlertDescription>{issueError}</AlertDescription></Alert>}
      {data.keys.length === 0
        ? <p className="text-xs text-muted-foreground">还没有密钥。签发后在这里显示名称与创建时间。</p>
        : <ul aria-label="MCP 密钥列表" className="divide-y">
          {data.keys.map(key => <li key={key.id} className="flex min-w-0 items-center gap-3 py-2">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-sm font-medium">{key.name}</span>
              <time className="text-xs text-muted-foreground tabular-nums" dateTime={key.createdAt}>{formatIntegrationTime(key.createdAt)}</time>
            </div>
            <Button type="button" variant="ghost" size="sm" disabled={busy}
              aria-label={`撤销密钥：${key.name}`} onClick={() => onRevoke(key)}>
              {pending === 'revoke' && revokingId === key.id ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" aria-hidden />}撤销
            </Button>
          </li>)}
        </ul>}
    </div>
  </section>
}

function McpAddress({ url, remote }: { url: string | null; remote: boolean }) {
  const [copyState, setCopyState] = useState<'copied' | 'failed' | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const active = useRef(true)

  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])

  const copy = async () => {
    if (!url) return
    let copied = false
    try { copied = await copyText(url) } catch { copied = false }
    if (!active.current) return
    if (copied) setCopyState('copied')
    else {
      inputRef.current?.focus()
      inputRef.current?.select()
      setCopyState('failed')
    }
  }

  return <div className="flex flex-col gap-3">
    <div className="flex min-w-0 flex-col gap-0.5">
      <h4 id="mcp-address-title" className="text-sm font-medium">服务地址</h4>
      <p className="text-xs text-muted-foreground">在 MCP 客户端中使用此地址与独立访问密钥。</p>
    </div>
    {url ? <>
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
        <Input ref={inputRef} aria-labelledby="mcp-address-title" aria-describedby="mcp-address-copy-status"
          readOnly value={url} onFocus={event => event.currentTarget.select()}
          className="min-w-0 flex-1 font-mono" autoComplete="off" spellCheck={false} />
        <Button type="button" variant="outline" className="shrink-0" onClick={() => void copy()}>
          {copyState === 'copied' ? <Check data-icon="inline-start" aria-hidden /> : <Copy data-icon="inline-start" aria-hidden />}
          {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '再次复制' : '复制地址'}
        </Button>
      </div>
      <p id="mcp-address-copy-status" className="text-xs text-muted-foreground" role="status" aria-live="polite">
        {copyState === 'copied' ? 'MCP 地址已复制。' : copyState === 'failed' ? '自动复制不可用，已选中地址，请手动复制。' : ''}
      </p>
    </> : <p className="text-xs text-muted-foreground">MCP 地址未配置；配置地址后才能接入客户端。</p>}
    {!remote && url && <p className="text-xs text-muted-foreground">回环地址仅本机可用；局域网设备可把主机名换成后台局域网 IP 直连（明文 HTTP，MCP 密钥会明文传输）；跨网或更高安全要求请配置专用 HTTPS 监听。</p>}
  </div>
}
