import type { ReactNode } from 'react'
import { ChevronRight, Database, FolderOpen, HardDrive, Route, TriangleAlert } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { cn } from '@/lib/utils'
import { dataModeLabel, fmtBytes } from './sessionsFormat'
import { fmtMs, type SessionsDiagnostics } from './sessionsApi'

function PathLine({ path, fallback }: { path?: string; fallback?: string }) {
  return <span className="break-all font-mono text-[11px] leading-5">{path || fallback || '—'}</span>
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
          <span>{dataModeLabel(diagnostics.dataMode)}</span>
          <span className="ml-1 font-mono text-muted-foreground">{diagnostics.dataMode || '—'}</span>
        </Row>
        <Row label="记录目录">
          <PathLine path={diagnostics.recordsDir} fallback={recordsDirLabel} />
        </Row>
        <Row label="目录标签">{diagnostics.recordsDirLabel || recordsDirLabel || '—'}</Row>
        <Row label="会话库">
          {db ? (
            <span className="flex flex-col gap-0.5">
              <span className="block break-all font-mono text-[11px]">{db.path || '—'}</span>
              <span className="block text-muted-foreground">
                {db.exists ? '存在' : '不存在'} · {fmtBytes(db.size)} · 更新于 {fmtMs(db.mtime)}
              </span>
              {db.error ? <span className="block text-destructive">读取错误：{db.error}</span> : null}
            </span>
          ) : (
            <span className="text-muted-foreground">未提供</span>
          )}
        </Row>
        <Row label="执行轨迹">
          {trajectory ? (
            <span className="flex flex-col gap-0.5">
              <span className="block break-all font-mono text-[11px]">{trajectory.path || '—'}</span>
              <span className="block text-muted-foreground">
                {trajectory.exists ? `存在 · ${fmtBytes(trajectory.size)} · ${trajectory.lines} 行` : '不存在（升级后产生的新会话才会写入）'}
              </span>
            </span>
          ) : (
            <span className="text-muted-foreground">未提供</span>
          )}
        </Row>
        <Row label="工具审计">
          {toolAudit ? (
            <span className="flex flex-col gap-0.5">
              <span className="block break-all font-mono text-[11px]">{toolAudit.path || '—'}</span>
              <span className="block text-muted-foreground">
                {toolAudit.exists ? `存在 · ${fmtBytes(toolAudit.size)}` : '不存在'} · {toolAudit.hasToolEvents ? '含工具事件' : '无工具事件'}
              </span>
            </span>
          ) : (
            <span className="text-muted-foreground">未提供</span>
          )}
        </Row>
        <Row label="Agent 后端">{diagnostics.agentBackend || '—'}</Row>
        <Row label="进程启动">{fmtMs(diagnostics.instanceStartedAt)}</Row>
        <Row label="读取上限">
          {limits ? (
            <span className="text-muted-foreground">
              每页 {limits.pageSize} 条 · 问答 {fmtBytes(limits.chatBytes)} · 轨迹 {fmtBytes(limits.trajectoryBytes)} · 工具审计{' '}
              {fmtBytes(limits.toolAuditBytes)}
            </span>
          ) : (
            <span className="text-muted-foreground">未提供</span>
          )}
        </Row>
        <Row label="跳过统计">
          {skipped ? (
            <span className="text-muted-foreground">
              session_map {skipped.sessionMapRows} 行 · records {skipped.recordsLines} 行 · 系统条目 {skipped.systemEntries} 条
              {skipped.acpSlotRows ? ` · 未归属的 ACP 槽 ${skipped.acpSlotRows} 行` : ''}
              {skipped.unresolvedKeys.length > 0 ? (
                <span className="mt-1 block break-all font-mono text-[11px]">
                  未解析键：{skipped.unresolvedKeys.join('、')}
                </span>
              ) : null}
            </span>
          ) : (
            <span className="text-muted-foreground">未提供</span>
          )}
        </Row>
      </dl>
      {diagnostics.records.length > 0 && (
        <div className="flex flex-col gap-1">
          <p className="text-muted-foreground">记录文件（尾部窗口）</p>
          {diagnostics.records.map((r) => (
            <div key={r.name || r.path} className="rounded-md border bg-muted/30 px-2 py-1.5">
              <p>
                <span className="font-mono">{r.name || '—'}</span>
                <span className="text-muted-foreground">
                  {' '}
                  · {r.exists ? '存在' : '缺失'} · {fmtBytes(r.size)} · 窗口 {fmtBytes(r.windowBytes)}
                  {r.truncated ? ' · 已截断' : ''}
                </span>
              </p>
              <p className="break-all font-mono text-[11px] text-muted-foreground">{r.path}</p>
            </div>
          ))}
        </div>
      )}
      {note ? <p className="break-words text-muted-foreground">接口说明：{note}</p> : null}
    </div>
  )
}

/**
 * 列表页顶部诊断条：数据模式、records 绝对路径、sessions.db 状态、trajectory 是否存在。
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
    <div className="flex flex-col gap-2">
      {error ? (
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertTitle>会话列表加载失败</AlertTitle>
          <AlertDescription>
            <p className="break-words">{error}</p>
            {onRetry ? (
              <Button size="xs" variant="outline" className="mt-2" onClick={onRetry}>
                重试
              </Button>
            ) : null}
            {!diagnostics ? <p className="mt-1 text-xs">接口没有返回诊断信息，下面的数据目录仅供排查参考。</p> : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <section className="rounded-xl border bg-card" aria-label="会话记录数据诊断">
        <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5">
          <Database className="size-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold">数据诊断</h2>
          {diagnostics ? (
            <Badge
              variant={diagnostics.dataMode === 'shared' ? 'info' : diagnostics.dataMode === 'isolated' ? 'secondary' : 'outline'}
            >
              {dataModeLabel(diagnostics.dataMode)}
            </Badge>
          ) : (
            <Badge variant="outline">旧接口无诊断</Badge>
          )}
          {diagnostics?.agentBackend ? <Badge variant="outline">Agent：{diagnostics.agentBackend}</Badge> : null}
          {loading ? <span className="text-xs text-muted-foreground">刷新中…</span> : null}
          <span className="ml-auto text-[11px] text-muted-foreground">
            {diagnostics?.instanceStartedAt ? `进程启动于 ${fmtMs(diagnostics.instanceStartedAt)}` : ''}
          </span>
        </div>

        {diagnostics ? (
          <div className="grid gap-3 px-4 py-3 text-xs sm:grid-cols-3">
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex items-center gap-1 text-muted-foreground">
                <FolderOpen className="size-3.5" />
                记录目录
              </div>
              <PathLine path={diagnostics.recordsDir} fallback={recordsDirLabel} />
              <p className="text-[11px] text-muted-foreground">标签：{diagnostics.recordsDirLabel || recordsDirLabel || '—'}</p>
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex items-center gap-1 text-muted-foreground">
                <HardDrive className="size-3.5" />
                会话库 sessions.db
              </div>
              <PathLine path={db?.path} fallback="未提供" />
              <p className="text-[11px] text-muted-foreground">
                {db
                  ? `${db.exists ? '存在' : '不存在'} · ${fmtBytes(db.size)} · 更新于 ${fmtMs(db.mtime)}`
                  : '后端未提供'}
              </p>
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex items-center gap-1 text-muted-foreground">
                <Route className="size-3.5" />
                执行轨迹 trajectory.jsonl
              </div>
              <PathLine path={trajectory?.path} fallback="未提供" />
              <p className="text-[11px] text-muted-foreground">
                {trajectory
                  ? trajectory.exists
                    ? `存在 · ${fmtBytes(trajectory.size)} · ${trajectory.lines} 行`
                    : '不存在'
                  : '后端未提供'}
              </p>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-1 border-b px-4 py-3 text-xs leading-5 text-muted-foreground">
            <p>
              当前后端未返回诊断信息（旧版本接口）。记录目录标签：
              <span className="font-mono">{recordsDirLabel || '未知'}</span>
            </p>
            <p>升级后此处会显示数据模式、records 绝对路径、sessions.db 大小/错误与 trajectory.jsonl 是否存在。</p>
          </div>
        )}

        {db?.error ? (
          <div className="px-4 pb-3">
            <Alert variant="destructive">
              <TriangleAlert />
              <AlertTitle>会话库读取失败</AlertTitle>
              <AlertDescription className="break-words">{db.error}</AlertDescription>
            </Alert>
          </div>
        ) : null}
        {trajectory && !trajectory.exists ? (
          <p className="border-t px-4 py-2 text-[11px] leading-5 text-warning">
            本轮升级后产生的新会话才会带执行过程；升级前的历史会话只有问答记录。
          </p>
        ) : null}
        {anyTruncated ? (
          <p className="border-t px-4 py-2 text-[11px] text-muted-foreground">记录文件按尾部窗口读取，较早内容可能未纳入统计。</p>
        ) : null}

        <Collapsible className="group border-t px-4 py-2.5 text-xs">
          <CollapsibleTrigger asChild>
            <Button type="button" variant="ghost" className="h-auto gap-1 p-0 text-xs font-normal text-muted-foreground hover:bg-transparent hover:text-foreground">
              展开诊断详情<ChevronRight aria-hidden data-icon="inline-end" className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent><DiagnosticsDetails diagnostics={diagnostics} recordsDirLabel={recordsDirLabel} note={note} className="mt-3" /></CollapsibleContent>
        </Collapsible>
      </section>
    </div>
  )
}
