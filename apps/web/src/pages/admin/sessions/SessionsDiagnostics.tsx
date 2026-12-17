import type { ReactNode } from 'react'
import { ChevronRight, Database, FolderOpen, HardDrive, Route, TriangleAlert } from 'lucide-react'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { dataModeLabel, fmtBytes } from './sessionsFormat'
import { fmtMs, type SessionsDiagnostics } from './sessionsApi'

function PathLine({ path, fallback }: { path?: string; fallback?: string }) {
  return <span className="break-all font-mono text-xs leading-5">{path || fallback || '—'}</span>
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-all">{children}</dd>
    </>
  )
}

/** 详情页/展开区使用的完整诊断明细。旧接口没有诊断块时给出诚实说明。 */
export function DiagnosticsDetails({
  diagnostics,
  recordsDirLabel,
  note,
  className,
}: {
  diagnostics: SessionsDiagnostics | null
  recordsDirLabel?: string
  note?: string
  className?: string
}) {
  if (!diagnostics) {
    return (
      <p className={cn('text-xs leading-5 text-muted-foreground', className)}>
        当前后端未返回诊断信息（旧版本接口）。
        {recordsDirLabel ? <> 记录目录标签：<span className="font-mono">{recordsDirLabel}</span></> : null}
      </p>
    )
  }
  const { db, trajectory, toolAudit, limits, skipped } = diagnostics
  return (
    <div className={cn('flex flex-col gap-3 text-xs', className)}>
      <dl className="grid gap-x-4 gap-y-2 sm:grid-cols-[6.5rem_1fr]">
        <Row label="数据模式">
          <span className="flex flex-wrap gap-1">
            <span>{dataModeLabel(diagnostics.dataMode)}</span>
            <span className="font-mono text-muted-foreground">{diagnostics.dataMode || '—'}</span>
          </span>
        </Row>
        <Row label="记录目录"><PathLine path={diagnostics.recordsDir} fallback={recordsDirLabel} /></Row>
        <Row label="目录标签">{diagnostics.recordsDirLabel || recordsDirLabel || '—'}</Row>
        <Row label="会话库">
          {db ? (
            <span className="flex flex-col gap-0.5">
              <span className="block break-all font-mono text-xs">{db.path || '—'}</span>
              <span className="block text-muted-foreground">{db.exists ? '存在' : '不存在'} · {fmtBytes(db.size)} · 更新于 {fmtMs(db.mtime)}</span>
              {db.error ? <span className="block text-destructive-foreground dark:text-destructive">读取错误：{db.error}</span> : null}
            </span>
          ) : <span className="text-muted-foreground">未提供</span>}
        </Row>
        <Row label="执行轨迹">
          {trajectory ? (
            <span className="flex flex-col gap-0.5">
              <span className="block break-all font-mono text-xs">{trajectory.path || '—'}</span>
              <span className="block text-muted-foreground">
                {trajectory.exists ? `存在 · ${fmtBytes(trajectory.size)} · ${trajectory.lines} 行` : '不存在（升级后产生的新会话才会写入）'}
              </span>
            </span>
          ) : <span className="text-muted-foreground">未提供</span>}
        </Row>
        <Row label="工具审计">
          {toolAudit ? (
            <span className="flex flex-col gap-0.5">
              <span className="block break-all font-mono text-xs">{toolAudit.path || '—'}</span>
              <span className="block text-muted-foreground">
                {toolAudit.exists ? `存在 · ${fmtBytes(toolAudit.size)}` : '不存在'} · {toolAudit.hasToolEvents ? '含工具事件' : '无工具事件'}
              </span>
            </span>
          ) : <span className="text-muted-foreground">未提供</span>}
        </Row>
        <Row label="Agent 后端">{diagnostics.agentBackend || '—'}</Row>
        <Row label="进程启动">{fmtMs(diagnostics.instanceStartedAt)}</Row>
        <Row label="读取上限">
          {limits ? (
            <span className="text-muted-foreground">
              每页 {limits.pageSize} 条 · 问答 {fmtBytes(limits.chatBytes)} · 轨迹 {fmtBytes(limits.trajectoryBytes)} · 工具审计 {fmtBytes(limits.toolAuditBytes)}
            </span>
          ) : <span className="text-muted-foreground">未提供</span>}
        </Row>
        <Row label="跳过统计">
          {skipped ? (
            <span className="flex flex-col gap-1 text-muted-foreground">
              <span>
                session_map {skipped.sessionMapRows} 行 · records {skipped.recordsLines} 行 · 系统条目 {skipped.systemEntries} 条
                {skipped.acpSlotRows ? ` · 未归属的 ACP 槽 ${skipped.acpSlotRows} 行` : ''}
              </span>
              {skipped.unresolvedKeys.length > 0 ? <span className="break-all font-mono text-xs">未解析键：{skipped.unresolvedKeys.join('、')}</span> : null}
            </span>
          ) : <span className="text-muted-foreground">未提供</span>}
        </Row>
      </dl>
      {diagnostics.records.length > 0 ? (
        <div className="flex flex-col gap-2">
          <p className="text-muted-foreground">记录文件（尾部窗口）</p>
          {diagnostics.records.map((r) => (
            <div key={r.name || r.path} className="flex flex-col gap-1 border-t pt-2">
              <p>
                <span className="font-mono">{r.name || '—'}</span>
                <span className="text-muted-foreground">
                  {' '}· {r.exists ? '存在' : '缺失'} · {fmtBytes(r.size)} · 窗口 {fmtBytes(r.windowBytes)}{r.truncated ? ' · 已截断' : ''}
                </span>
              </p>
              <p className="break-all font-mono text-xs text-muted-foreground">{r.path}</p>
            </div>
          ))}
        </div>
      ) : null}
      {note ? <p className="break-words text-muted-foreground">接口说明：{note}</p> : null}
    </div>
  )
}

/**
 * 列表页顶部诊断面：数据模式、records 绝对路径、sessions.db 状态、trajectory 是否存在。
 * 加载失败时在同一区域给出错误与（若有）失败响应里的诊断信息。
 */
export function SessionsDiagnosticsBar({
  diagnostics,
  recordsDirLabel,
  note,
  error,
  loading,
  onRetry,
}: {
  diagnostics: SessionsDiagnostics | null
  recordsDirLabel?: string
  note?: string
  error?: string | null
  loading?: boolean
  onRetry?: () => void
}) {
  const db = diagnostics?.db ?? null
  const trajectory = diagnostics?.trajectory ?? null
  const anyTruncated = diagnostics?.records.some((r) => r.truncated) ?? false
  return (
    <div className="flex flex-col gap-3">
      {error ? (
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertTitle>会话列表加载失败</AlertTitle>
          <AlertDescription>
            <p className="break-words">{error}</p>
            {!diagnostics ? <p className="text-xs">接口没有返回诊断信息，下面的数据目录仅供排查参考。</p> : null}
          </AlertDescription>
          {onRetry ? <AlertAction><Button type="button" size="sm" variant="outline" onClick={onRetry}>重试</Button></AlertAction> : null}
        </Alert>
      ) : null}

      <Frame spacing="sm" role="region" aria-label="会话记录数据诊断" className="min-w-0">
        <FrameHeader className="gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Database aria-hidden className="size-4 text-muted-foreground" />
            <FrameTitle role="heading" aria-level={2}>数据诊断</FrameTitle>
            {diagnostics ? (
              <Badge variant={diagnostics.dataMode === 'shared' ? 'info-light' : 'outline'}>{dataModeLabel(diagnostics.dataMode)}</Badge>
            ) : <Badge variant="outline">旧接口无诊断</Badge>}
            {diagnostics?.agentBackend ? <Badge variant="outline">Agent：{diagnostics.agentBackend}</Badge> : null}
            {loading ? <span role="status" className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Spinner data-icon="inline-start" />刷新中…</span> : null}
          </div>
          {diagnostics?.instanceStartedAt ? <FrameDescription>进程启动于 {fmtMs(diagnostics.instanceStartedAt)}</FrameDescription> : null}
        </FrameHeader>

        <FramePanel>
          {loading && !diagnostics ? (
            <div className="grid gap-3 sm:grid-cols-3" aria-busy="true" aria-label="正在加载数据诊断" role="status">
              {Array.from({ length: 3 }, (_, index) => (
                <div key={index} className="flex flex-col gap-2">
                  <Skeleton className="h-4 w-24" /><Skeleton className="h-3 w-full" /><Skeleton className="h-3 w-4/5" />
                </div>
              ))}
            </div>
          ) : diagnostics ? (
            <div className="flex flex-col gap-3">
              <div className="grid gap-3 text-xs sm:grid-cols-3">
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex items-center gap-1 text-muted-foreground"><FolderOpen aria-hidden className="size-4" />记录目录</div>
                  <PathLine path={diagnostics.recordsDir} fallback={recordsDirLabel} />
                  <p className="text-xs text-muted-foreground">标签：{diagnostics.recordsDirLabel || recordsDirLabel || '—'}</p>
                </div>
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex items-center gap-1 text-muted-foreground"><HardDrive aria-hidden className="size-4" />会话库 sessions.db</div>
                  <PathLine path={db?.path} fallback="未提供" />
                  <p className="text-xs text-muted-foreground">{db ? `${db.exists ? '存在' : '不存在'} · ${fmtBytes(db.size)} · 更新于 ${fmtMs(db.mtime)}` : '后端未提供'}</p>
                </div>
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex items-center gap-1 text-muted-foreground"><Route aria-hidden className="size-4" />执行轨迹 trajectory.jsonl</div>
                  <PathLine path={trajectory?.path} fallback="未提供" />
                  <p className="text-xs text-muted-foreground">{trajectory ? trajectory.exists ? `存在 · ${fmtBytes(trajectory.size)} · ${trajectory.lines} 行` : '不存在' : '后端未提供'}</p>
                </div>
              </div>
              {db?.error ? (
                <Alert variant="destructive"><TriangleAlert /><AlertTitle>会话库读取失败</AlertTitle><AlertDescription className="break-words">{db.error}</AlertDescription></Alert>
              ) : null}
              {trajectory && !trajectory.exists ? (
                <Alert variant="warning"><TriangleAlert /><AlertTitle>历史记录没有执行过程</AlertTitle><AlertDescription>本轮升级后产生的新会话才会带执行过程；升级前的历史会话只有问答记录。</AlertDescription></Alert>
              ) : null}
              {anyTruncated ? (
                <Alert variant="info"><AlertTitle>记录按尾部窗口读取</AlertTitle><AlertDescription>较早内容可能未纳入统计。</AlertDescription></Alert>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-1 text-sm leading-5 text-muted-foreground">
              <p>当前后端未返回诊断信息（旧版本接口）。记录目录标签：<span className="font-mono">{recordsDirLabel || '未知'}</span></p>
              <p>升级后此处会显示数据模式、records 绝对路径、sessions.db 大小/错误与 trajectory.jsonl 是否存在。</p>
            </div>
          )}
        </FramePanel>

        <FrameFooter>
          <Collapsible className="group flex flex-col gap-3">
            <CollapsibleTrigger asChild>
              <Button type="button" variant="ghost" size="sm" className="self-start text-muted-foreground">
                展开诊断详情<ChevronRight aria-hidden data-icon="inline-end" className="transition-transform group-data-[state=open]:rotate-90" />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent><DiagnosticsDetails diagnostics={diagnostics} recordsDirLabel={recordsDirLabel} note={note} /></CollapsibleContent>
          </Collapsible>
        </FrameFooter>
      </Frame>
    </div>
  )
}
