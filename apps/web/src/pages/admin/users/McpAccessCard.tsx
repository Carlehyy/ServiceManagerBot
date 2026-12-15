import { useCallback, useEffect, useRef, useState } from 'react'
import { Copy, KeyRound, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from '@/components/ui/item'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { errorText } from './policyView'
import {
  MCP_TOKEN_LIMIT,
  MCP_TOKEN_NAME_MAX,
  mcpEndpoint,
  tokenCreatedText,
  tokenLimitReached,
  tokenNameError,
  tokenUsageText,
  zcodeMcpConfig,
  type McpTokenView,
} from './mcpAccess'

/** 只读代码块：等宽、自动换行，横向不撑破卡片。 */
const CODE_BLOCK = 'rounded-lg bg-muted/60 px-3 py-2 font-mono text-xs leading-5 break-all whitespace-pre-wrap'

/** 写剪贴板。非安全上下文（http 局域网地址）下 navigator.clipboard 不存在或被拒：返回 false，由调用方改为选中文本。 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* 落到选中文本 */ }
  return false
}

/** 刚签发的令牌：明文只在这一刻拿得到，关掉面板后服务端只剩哈希。 */
interface IssuedToken {
  id: string
  name: string
  secret: string
}

/** 「确认撤销」的停留时间：超时未点即回到普通状态，避免误触。 */
const REVOKE_CONFIRM_MS = 4000

/**
 * MCP 接入：为当前登录的后台账号签发、撤销 MCP 令牌。令牌代表该账号，能做的事与「手动派发」相同——
 * 只能查询可发收件人和发私聊，发送同样受绑定工号的角色推送权限约束，每次尝试都进审计。
 */
export function McpAccessCard({ origin }: { origin: string }) {
  const [tokens, setTokens] = useState<McpTokenView[] | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [name, setName] = useState('')
  /** 正在执行的签发 / 撤销请求的令牌 ID（签发用固定标记）。 */
  const [busy, setBusy] = useState<string | null>(null)
  const [pendingRevoke, setPendingRevoke] = useState<string | null>(null)
  const [issued, setIssued] = useState<IssuedToken | null>(null)
  const secretRef = useRef<HTMLTextAreaElement>(null)
  const configRef = useRef<HTMLTextAreaElement>(null)
  const endpoint = mcpEndpoint(origin)

  const load = useCallback(async () => {
    setFailed(null)
    try {
      const result = await botApi<{ tokens: McpTokenView[] }>('GET', '/mcp-tokens')
      setTokens(result.tokens || [])
    } catch (error) {
      setFailed(errorText(error, '令牌列表加载失败'))
    }
  }, [])
  useEffect(() => { void load() }, [load])

  useEffect(() => {
    if (!pendingRevoke) return
    const timer = setTimeout(() => setPendingRevoke(null), REVOKE_CONFIRM_MS)
    return () => clearTimeout(timer)
  }, [pendingRevoke])

  const copy = async (text: string, area: HTMLTextAreaElement | null, done: string) => {
    if (await copyText(text)) {
      toast.success(done)
      return
    }
    area?.focus()
    area?.select()
    toast.info('浏览器不允许自动复制：已选中内容，请按 Ctrl+C 复制。')
  }

  const create = async () => {
    const invalid = tokenNameError(name)
    if (invalid) {
      toast.error(invalid)
      return
    }
    setBusy('create')
    try {
      const result = await botApi<{ token: McpTokenView; secret: string }>('POST', '/mcp-tokens', { name: name.trim() })
      setIssued({ id: result.token.id, name: result.token.name, secret: result.secret })
      setTokens(current => [...(current ?? []), result.token])
      setName('')
    } catch (error) {
      toast.error(errorText(error, '令牌签发失败'))
    } finally {
      setBusy(null)
    }
  }

  const revoke = async (token: McpTokenView) => {
    // 两步确认：第一次只把按钮变成「确认撤销」，再点一次才真正撤销。
    if (pendingRevoke !== token.id) {
      setPendingRevoke(token.id)
      return
    }
    setPendingRevoke(null)
    setBusy(token.id)
    try {
      await botApi('DELETE', `/mcp-tokens/${encodeURIComponent(token.id)}`)
      setTokens(current => (current ?? []).filter(item => item.id !== token.id))
      // 明文还留在面板上时被撤销：一并收起，避免拿着已失效的令牌去配置。
      setIssued(current => (current?.id === token.id ? null : current))
      toast.success(`已撤销令牌「${token.name}」`)
    } catch (error) {
      toast.error(errorText(error, '令牌撤销失败'))
      void load()
    } finally {
      setBusy(null)
    }
  }

  const limitReached = tokens !== null && tokenLimitReached(tokens)
  const nameInvalid = tokenNameError(name)

  return <Card className="gap-4">
    <CardHeader>
      <CardTitle asChild className="text-base leading-6"><h2>MCP 接入</h2></CardTitle>
      <CardDescription className="max-w-4xl leading-6">
        让 ZCode 等 MCP 客户端以当前登录账号的身份，给推送范围内的同事发 WeLink 私聊。令牌只能「查看可发收件人」和「发消息」，
        能发给谁与<a href="/roles" className="mx-1 font-medium underline underline-offset-3">手动派发</a>
        相同，碰不到其他管理功能；每次发送都会进审计。
      </CardDescription>
    </CardHeader>
    <CardContent className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[13px] leading-5">
        <span className="text-muted-foreground">接入地址</span>
        <code className={CODE_BLOCK}>{endpoint}</code>
      </div>
      {failed && <Alert variant="destructive">
        <AlertTitle>令牌列表加载失败</AlertTitle>
        <AlertDescription className="flex flex-wrap items-center gap-3">
          <span>{failed}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>重新加载</Button>
        </AlertDescription>
      </Alert>}
      {tokens === null ? (!failed && <Skeleton className="h-24 rounded-xl" />) : <>
        <div className="flex flex-col gap-2">
          <h3 className="text-[13px] leading-5 font-semibold">
            我的令牌<span className="ml-2 text-xs font-normal text-muted-foreground">{tokens.length} / {MCP_TOKEN_LIMIT}</span>
          </h3>
          {tokens.length === 0
            ? <p className="rounded-xl bg-muted/40 px-4 py-5 text-center text-sm text-muted-foreground">还没有令牌</p>
            : <ItemGroup className="gap-0 divide-y divide-border rounded-xl border border-border">
              {tokens.map(token => {
                const confirming = pendingRevoke === token.id
                return <Item key={token.id} className="flex-wrap gap-x-4 gap-y-2 px-4 py-3">
                  <KeyRound aria-hidden className="size-4 shrink-0 self-center text-muted-foreground" />
                  <ItemContent className="basis-48 gap-0">
                    <ItemTitle className="truncate text-[13px] leading-5">{token.name}</ItemTitle>
                    <ItemDescription className="line-clamp-none text-xs leading-5">{tokenCreatedText(token)} · {tokenUsageText(token)}</ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <Button
                      type="button"
                      size="sm"
                      variant={confirming ? 'destructive' : 'outline'}
                      disabled={busy !== null}
                      aria-label={confirming ? `确认撤销令牌「${token.name}」` : `撤销令牌「${token.name}」`}
                      onClick={() => void revoke(token)}
                    >{confirming ? '确认撤销' : '撤销'}</Button>
                  </ItemActions>
                </Item>
              })}
            </ItemGroup>}
        </div>
        {issued
          // 签发结果常驻到用户确认已保存为止：期间不展示新建表单，避免上一次的明文被顶掉。
          ? <div role="status" className="flex flex-col gap-3 rounded-xl border border-warning/30 bg-warning-surface p-4">
            <div>
              <p className="text-[13px] leading-5 font-semibold text-warning">令牌「{issued.name}」已生成，只显示这一次</p>
              <p className="mt-0.5 text-xs leading-5 text-muted-foreground">关闭后无法再次查看。请现在复制保存；丢了只能撤销后重新签发。</p>
            </div>
            <Field className="gap-1.5">
              <FieldLabel htmlFor="mcp-token-secret" className="text-xs">令牌</FieldLabel>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Textarea
                  ref={secretRef}
                  id="mcp-token-secret"
                  readOnly
                  rows={2}
                  value={issued.secret}
                  className={CODE_BLOCK}
                  onFocus={event => event.currentTarget.select()}
                />
                <Button type="button" size="sm" variant="outline" className="shrink-0 self-start" onClick={() => void copy(issued.secret, secretRef.current, '令牌已复制')}>
                  <Copy data-icon="inline-start" />复制令牌
                </Button>
              </div>
            </Field>
            <Field className="gap-1.5">
              <FieldLabel htmlFor="mcp-token-config" className="text-xs">ZCode 配置</FieldLabel>
              <Textarea
                ref={configRef}
                id="mcp-token-config"
                readOnly
                value={zcodeMcpConfig(endpoint, issued.secret)}
                className={CODE_BLOCK}
                onFocus={event => event.currentTarget.select()}
              />
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <Button type="button" size="sm" variant="outline" onClick={() => void copy(zcodeMcpConfig(endpoint, issued.secret), configRef.current, '配置已复制')}>
                  <Copy data-icon="inline-start" />复制配置
                </Button>
                <p className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
                  把 <code className="font-mono">mcp.servers</code> 下这一项合并进 <code className="font-mono">~/.zcode/cli/config.json</code>，重启会话后生效。
                  其他 MCP 客户端：传输类型选 Streamable HTTP，地址填上面的接入地址，请求头加 <code className="font-mono">Authorization: Bearer &lt;令牌&gt;</code>。
                </p>
              </div>
            </Field>
            <div className="flex justify-end">
              <Button type="button" size="sm" onClick={() => setIssued(null)}>已保存，关闭</Button>
            </div>
          </div>
          : <form className="flex flex-col gap-2 sm:flex-row sm:items-end" onSubmit={event => { event.preventDefault(); void create() }}>
            <Field className="min-w-0 flex-1 gap-1.5">
              <FieldLabel htmlFor="mcp-token-name" className="text-xs">新建令牌</FieldLabel>
              <Input
                id="mcp-token-name"
                value={name}
                maxLength={MCP_TOKEN_NAME_MAX}
                placeholder="令牌名称，例如「我的 ZCode」"
                disabled={limitReached || busy !== null}
                onChange={event => setName(event.target.value)}
              />
            </Field>
            <Button type="submit" size="sm" className="shrink-0" disabled={limitReached || busy !== null || nameInvalid !== null}>
              <Plus data-icon="inline-start" />签发令牌
            </Button>
          </form>}
        {limitReached && !issued && <p className="text-xs leading-5 text-muted-foreground">
          已达上限（每个账号 {MCP_TOKEN_LIMIT} 个）。先撤销不用的令牌再签发。
        </p>}
      </>}
    </CardContent>
  </Card>
}
