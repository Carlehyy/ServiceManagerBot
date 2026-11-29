import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Label } from '@/components/ui/label'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { fmtMs, fetchSessionDetail, type DetailMessage, type SessionDetailResp, type ToolEvent } from './sessionsApi'

function MessageBubble({ m }: { m: DetailMessage }) {
  const isUser = m.role === 'user'
  const fromKb = m.role === 'bot' && m.meta?.fromKb === true
  return <div className={cn('flex', isUser ? 'justify-start' : 'justify-end')}>
    <div className={cn(
      'max-w-[85%] rounded-md border px-3 py-2',
      isUser ? 'bg-card' : 'bg-primary/10 border-primary/20',
    )}>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant={isUser ? 'outline' : 'secondary'}>{isUser ? '用户' : 'Bot'}</Badge>
        <span className="font-mono">{m.ts}</span>
        <span>来源：{isUser ? 'chat.jsonl' : 'questions.jsonl'}</span>
        {fromKb && <Badge variant="outline">知识库命中</Badge>}
      </div>
      <p className="mt-1 text-sm break-words whitespace-pre-wrap">{m.text}</p>
      {m.role === 'bot' && typeof m.meta?.question === 'string' && m.meta.question && m.meta.question !== m.text && (
        <p className="mt-1 text-xs text-muted-foreground">问：{m.meta.question}</p>
      )}
    </div>
  </div>
}

function ToolEventRow({ e }: { e: ToolEvent }) {
  return <div className="rounded-md border p-2 text-xs">
    <div className="flex flex-wrap items-center gap-2">
      <span className="font-mono">{e.ts}</span>
      <span className="font-mono font-medium">{e.tool}</span>
      {e.allowed
        ? <Badge>允许</Badge>
        : <Badge variant="destructive">拒绝</Badge>}
      {e.run_id && <span className="text-muted-foreground">run：{e.run_id}</span>}
    </div>
    <div className="mt-1 break-words text-muted-foreground">data：{e.data || '（无参数记录）'}</div>
    {e.detail && <div className="mt-0.5 break-words text-muted-foreground">detail：{e.detail}</div>}
  </div>
}

/**
 * 会话详情侧栏：仅在打开时按需调 GET /api/admin/sessions/detail。
 * 列表页默认不展开任何工具过程；「显示执行过程」开关默认关闭。
 */
export function SessionDetailSheet({ sessionKey, open, onOpenChange }: {
  sessionKey: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [detail, setDetail] = useState<SessionDetailResp | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showTools, setShowTools] = useState(false)

  useEffect(() => {
    if (!open || !sessionKey) return
    setDetail(null)
    setError(null)
    setShowTools(false) // 每次打开默认隐藏执行过程
    setLoading(true)
    fetchSessionDetail(sessionKey)
      .then(d => setDetail(d))
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e)
        setError(msg)
        toast.error(`加载会话详情失败：${msg}`)
      })
      .finally(() => setLoading(false))
  }, [open, sessionKey])

  const s = detail?.session
  return <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent side="right" className="w-3/4 gap-4 overflow-y-auto p-4 sm:max-w-2xl">
      <SheetHeader className="p-0">
        <SheetTitle>会话详情</SheetTitle>
        <SheetDescription>
          {detail
            ? `${detail.kind === 'dm' ? '私聊' : '群'}会话 · ${detail.person}${detail.kind === 'group' && detail.groupId ? `（群 ${detail.groupId}）` : ''}${detail.legacy ? ' · 含旧键（p:）时期记录' : ''}`
            : '按需加载的落盘记录视图'}
        </SheetDescription>
      </SheetHeader>

      {loading && <div className="space-y-2"><Skeleton className="h-20" /><Skeleton className="h-40" /></div>}

      {!loading && error && <Alert variant="destructive"><AlertDescription>
        加载失败：{error}（后端须登录；请确认已登录后重试）
      </AlertDescription></Alert>}

      {!loading && !error && detail && <>
        <div className="rounded-md border p-3 text-sm">
          <div className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
            <div className="text-xs text-muted-foreground">会话键（规范化）</div>
            <div className="font-mono text-xs break-all">{detail.key}</div>
            <div className="text-xs text-muted-foreground">场所</div>
            <div>{detail.kind === 'dm' ? '私聊' : `群（${detail.groupId || '—'}）`}</div>
            <div className="text-xs text-muted-foreground">人员工号</div>
            <div className="font-mono">{detail.person}</div>
            <div className="text-xs text-muted-foreground">会话映射</div>
            <div>{s
              ? <>{s.hasSession ? <Badge>有会话</Badge> : <Badge variant="outline">无映射</Badge>}<span className="ml-2 text-xs text-muted-foreground">来源 {s.source}</span></>
              : <Badge variant="outline">无映射</Badge>}</div>
            <div className="text-xs text-muted-foreground">Pi session_id</div>
            <div className="font-mono text-xs break-all">{s?.sessionId || '—（重启后内存会话已丢，仅剩落盘记录）'}</div>
            <div className="text-xs text-muted-foreground">首次出现</div>
            <div className="text-xs">{fmtMs(s?.createdAt ?? 0)}</div>
            <div className="text-xs text-muted-foreground">最后活动</div>
            <div className="text-xs">{fmtMs(s?.lastActiveAt ?? 0)}</div>
            <div className="text-xs text-muted-foreground">数据目录</div>
            <div className="font-mono text-xs break-all">{detail.recordsDir}</div>
          </div>
        </div>

        <div className="space-y-2">
          <h3 className="font-medium">消息时间线（用户 / Bot）</h3>
          {detail.messages.length === 0
            ? <p className="text-sm text-muted-foreground">（落盘尾部无该会话的消息：可能是无往来记录，或已超出尾部读取范围）</p>
            : <div className="space-y-2">
              {detail.messages.map((m, i) => <MessageBubble key={`${m.ts}-${i}-${m.role}`} m={m} />)}
            </div>}
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="session-show-tools">执行过程（tool 审计）</Label>
            <Switch id="session-show-tools" checked={showTools} onCheckedChange={setShowTools} />
          </div>
          {!showTools && <p className="text-xs text-muted-foreground">
            默认隐藏。打开后按时间列出该会话的工具审计事件（时间 / 工具名 / 允许或拒绝 / data、detail 片段）。
          </p>}
          {showTools && (detail.toolEvents.length === 0
            ? <p className="text-sm text-muted-foreground">（审计尾部无该会话的工具事件记录）</p>
            : <div className="space-y-2">
              {detail.toolEvents.map((e, i) => <ToolEventRow key={`${e.ts}-${i}`} e={e} />)}
            </div>)}
          {showTools && <p className="text-xs text-muted-foreground">
            说明：审计里 data 为空即表示（无参数记录）；被拒绝与被允许事件已用不同标记区分。
          </p>}
        </div>

        <Alert><AlertDescription className="space-y-1">
          {detail.limitations.map((l, i) => <div key={i}>{l}</div>)}
        </AlertDescription></Alert>
      </>}
    </SheetContent>
  </Sheet>
}
