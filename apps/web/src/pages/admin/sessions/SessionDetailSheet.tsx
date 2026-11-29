import { useEffect, useState } from 'react'
import { Bot, UserRound, Wrench } from 'lucide-react'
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
  return <article className={cn('flex gap-3', !isUser && 'flex-row-reverse')}>
    <span className={cn('mt-1 flex size-7 shrink-0 items-center justify-center rounded-full', isUser ? 'bg-muted text-muted-foreground' : 'bg-mint text-green-strong')}>
      {isUser ? <UserRound className="size-3.5" /> : <Bot className="size-3.5" />}
    </span>
    <div className={cn('max-w-[82%]', !isUser && 'text-right')}>
      <div className={cn('mb-1.5 flex items-center gap-2 text-xs text-muted-foreground', !isUser && 'justify-end')}>
        <span className="font-medium text-foreground">{isUser ? '用户' : '服务经理Bot'}</span><time>{m.ts}</time><span>来源：{isUser ? 'chat.jsonl' : 'questions.jsonl'}</span>{fromKb && <Badge variant="outline">知识库命中</Badge>}
      </div>
      <div className={cn('rounded-xl border px-4 py-3 text-left text-sm leading-6 shadow-[0_1px_1px_rgba(20,40,35,0.02)]', isUser ? 'rounded-tl-sm bg-card' : 'rounded-tr-sm border-primary/15 bg-mint/45')}>
        <p className="whitespace-pre-wrap break-words">{m.text}</p>
      </div>
      {m.role === 'bot' && typeof m.meta?.question === 'string' && m.meta.question && m.meta.question !== m.text && <p className="mt-1.5 text-xs text-muted-foreground">问：{m.meta.question}</p>}
    </div>
  </article>
}

function ToolEventRow({ e }: { e: ToolEvent }) {
  return <div className="rounded-lg border bg-card p-3 text-xs">
    <div className="flex flex-wrap items-center gap-2">
      <span className="font-mono text-muted-foreground">{e.ts}</span><span className="font-mono font-medium">{e.tool}</span>
      {e.allowed ? <Badge>允许</Badge> : <Badge variant="destructive">拒绝</Badge>}
      {e.run_id && <span className="text-muted-foreground">run：{e.run_id}</span>}
    </div>
    <div className="mt-2 break-words leading-5 text-muted-foreground">参数：{e.data || '（无参数记录）'}</div>
    {e.detail && <div className="mt-1 break-words leading-5 text-muted-foreground">详情：{e.detail}</div>}
  </div>
}

/** 会话详情：对话为主体，映射信息与工具审计均按需展开。 */
export function SessionDetailSheet({ sessionKey, open, onOpenChange }: { sessionKey: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const [detail, setDetail] = useState<SessionDetailResp | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showTools, setShowTools] = useState(false)

  useEffect(() => {
    if (!open || !sessionKey) return
    setDetail(null)
    setError(null)
    setShowTools(false)
    setLoading(true)
    fetchSessionDetail(sessionKey)
      .then(setDetail)
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e)
        setError(msg)
        toast.error(`加载会话详情失败：${msg}`)
      })
      .finally(() => setLoading(false))
  }, [open, sessionKey])

  const s = detail?.session
  return <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent side="right" className="w-[92vw] gap-0 overflow-hidden bg-background p-0 sm:max-w-3xl">
      <SheetHeader className="shrink-0 border-b bg-background/95 px-5 py-4">
        <SheetTitle className="text-base">会话详情</SheetTitle>
        <SheetDescription className="text-xs">
          {detail ? `${detail.kind === 'dm' ? '私聊' : '群聊'} · ${detail.person}${detail.kind === 'group' && detail.groupId ? ` · 群 ${detail.groupId}` : ''}${detail.legacy ? ' · 含旧键（p:）时期记录' : ''}` : '正在读取落盘会话记录'}
        </SheetDescription>
      </SheetHeader>
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain p-5 sm:p-6">
        {loading && <div className="space-y-3 pt-2"><Skeleton className="h-16" /><Skeleton className="h-28" /><Skeleton className="h-20" /></div>}
        {!loading && error && <Alert variant="destructive"><AlertDescription>加载失败：{error}。请确认登录状态后重试。</AlertDescription></Alert>}

        {!loading && !error && detail && <>
          <section aria-labelledby="message-timeline">
            <div className="mb-5 flex items-center justify-between">
              <h2 id="message-timeline" className="text-sm font-semibold">消息时间线</h2>
              <Badge variant="secondary">{detail.messages.length} 条消息</Badge>
            </div>
            {detail.messages.length === 0 ? <div className="rounded-lg border border-dashed py-12 text-center"><p className="text-sm font-medium">暂无可显示的消息</p><p className="mt-1 text-xs text-muted-foreground">可能没有往来记录，或记录已超出尾部读取范围。</p></div> : <div className="space-y-5">{detail.messages.map((m, i) => <MessageBubble key={`${m.ts}-${i}-${m.role}`} m={m} />)}</div>}
          </section>

          <section className="rounded-xl border bg-card p-4">
            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-2"><Wrench className="size-4 text-muted-foreground" /><div><Label htmlFor="session-show-tools" className="text-sm">工具执行过程</Label><p className="mt-0.5 text-xs text-muted-foreground">{detail.toolEvents.length} 条审计事件，默认隐藏</p></div></div>
              <Switch id="session-show-tools" checked={showTools} onCheckedChange={setShowTools} />
            </div>
            {showTools && <div className="mt-4 border-t pt-4">
              {detail.toolEvents.length === 0 ? <p className="text-xs text-muted-foreground">审计尾部无该会话的工具事件记录。</p> : <div className="space-y-2">{detail.toolEvents.map((e, i) => <ToolEventRow key={`${e.ts}-${i}`} e={e} />)}</div>}
            </div>}
          </section>

          <details className="group rounded-lg border bg-card px-4 py-3">
            <summary className="cursor-pointer list-none text-xs font-medium text-muted-foreground">会话与记录信息 <span className="ml-1 inline-block transition-transform group-open:rotate-90">›</span></summary>
            <dl className="mt-4 grid gap-x-6 gap-y-3 border-t pt-4 text-xs sm:grid-cols-[120px_1fr]">
              <dt className="text-muted-foreground">会话键</dt><dd className="break-all font-mono">{detail.key}</dd>
              <dt className="text-muted-foreground">会话映射</dt><dd>{s?.hasSession ? '有会话' : '无映射'} · 来源 {s?.source || '—'}</dd>
              <dt className="text-muted-foreground">Pi session_id</dt><dd className="break-all font-mono">{s?.sessionId || '—（重启后内存会话已丢，仅剩落盘记录）'}</dd>
              <dt className="text-muted-foreground">首次出现</dt><dd>{fmtMs(s?.createdAt ?? 0)}</dd>
              <dt className="text-muted-foreground">最后活动</dt><dd>{fmtMs(s?.lastActiveAt ?? 0)}</dd>
              <dt className="text-muted-foreground">数据目录</dt><dd className="break-all font-mono">{detail.recordsDir}</dd>
            </dl>
          </details>

          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer font-medium">数据范围说明</summary>
            <div className="mt-2 space-y-1.5 leading-5">{detail.limitations.map((line, i) => <p key={i}>{line}</p>)}</div>
          </details>
        </>}
      </div>
    </SheetContent>
  </Sheet>
}
