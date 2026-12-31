import { lazy, useState, Suspense, type ReactNode } from 'react'
import { Pause, Play, ClipboardList, Copy, ScanEye, FileClock, FolderKanban, Mail, Wrench } from 'lucide-react'
import { FolderOutputs, SaveCopy, type FolderTools } from './FolderOutputs'
import { MessageAttachment } from './AssistantFiles'
import type { Space } from '../personal-assistant'
import { AssistantProcess, FileChoices } from './AssistantProcess'
import { Message } from '@/components/uistacks/message'
import { ThinkingState } from '@/components/uistacks/thinking-state'
import { ToolCall } from '@/components/uistacks/tool-call'
import { ApprovalRequest } from '@/components/uistacks/approval-request'
import { CitationRow } from '@/components/uistacks/citation-row'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Bubble } from '@/components/ui/bubble'
import { AssistantCat } from '../assistant-cat'
import { AssistantMessageBody } from '../assistant-conversation'
import { ReplyArtifact, ReplyQr, type Artifact } from '../assistant-artifacts'
import { Outcome } from '../assistant-learning'
import { PluginCall, Receipt, sources, type Call } from '../plugin-call'
import { ComputerCards } from '../computer-actions'
import { copyContent } from '../ai-content/actions'
import { EventLinks } from '@/pages/admin/smart-routing/EventLinks'
import type { AssistantMessage } from '../assistant-context'
import type { Observation } from '../personal-assistant'

const AssistantSources = lazy(() => import('../assistant-sources'))

export function AssistantTool({ row, detail = false }: { row: Call; detail?: boolean }) {
  // Unknown, expired, cancelled, revoked and pending are distinct business outcomes.
  if (row.status !== 'running' && row.status !== 'ok' && row.status !== 'failed') {
    return <div className="p-1"><PluginCall row={row} detail={detail} /></div>
  }
  const meta = [row.effect === 'write' ? '写入' : '读取']
  if (row.count !== undefined) meta.push(row.count + ' 条' + (row.truncated ? ' · 还有更多' : ''))
  if (row.status !== 'running') meta.push(row.ms + ' ms')
  const receipt = [sources[row.source] + ' · v' + row.version, new Date(row.time).toLocaleString(), '调用号 ' + row.id]
  if (row.code) receipt.push('错误类别 ' + row.code)
  return <ToolCall title={[row.name, row.tool].filter(Boolean).join(' · ')} meta={meta.join(' · ')}
    icon={<Wrench aria-hidden />} status={row.status === 'ok' ? 'success' : row.status === 'failed' ? 'error' : 'running'}
    defaultOpen={row.status === 'failed'} tool={row.tool}
    input={detail && row.fields.length ? '输入字段 ' + row.fields.join('、') : undefined}
    output={detail ? receipt.join('\n') : undefined} />
}

export function RunningTurn({ status, text, hold }: { hold?: (id: string, pause: boolean) => Promise<void>; status: Observation | null; text: string }) {
  const [waiting, setWaiting] = useState(false)
  const run = status?.run
  const paused = run?.pause === 'paused'
  const trace = status?.trace && status.trace.id === status.run?.id ? status.trace : undefined
  const executor = status?.executor
  const label = executor ? executor.name + ' 正在执行…' : status?.run?.state === 'queued' ? '正在排队…'
    : status?.fallbackLabel ? '已切换至 ' + status.fallbackLabel + '，继续处理…' : trace?.visualStatus ?? '正在处理…'
  return <>
    {text && <Message role="user" content={text} />}
    {trace && <AssistantProcess {...trace} running paused={paused} />}
    {status?.pluginCalls?.map(row => <AssistantTool key={row.id} row={row} />)}
    {!paused && (!trace || (!trace.calls.length && !trace.active) || executor || status?.fallbackLabel) && <div className="flex min-w-0 items-center gap-2">
      <ThinkingState label={label} className="min-w-0 wrap-anywhere" />
      {executor?.shared && <Badge variant="outline">共享</Badge>}
    </div>}
    {run?.pause && hold && <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" type="button" variant="outline" disabled={waiting}
        onClick={() => {
          setWaiting(true)
          void hold(run.id, run.pause === 'available').finally(() => setWaiting(false))
        }}>
        {run.pause === 'available' ? <><Pause />暂停</> : <><Play />{paused ? '继续处理' : '取消暂停'}</>}
      </Button>
      {run.pause !== 'available' && <span role="status" className="text-xs text-muted-foreground">
        {paused ? '已暂停，仍按原任务时限计时' : '当前步骤结束后暂停'}
      </span>}
    </div>}
  </>
}

export function AssistantApproval({ privateChat, expired, busy, readOnly, decide, children }: {
  privateChat: boolean; expired: boolean; busy: boolean; readOnly: boolean; decide: (accept: boolean) => Promise<void>; children: ReactNode
}) {
  const title = privateChat ? '核对私聊' : '核对变更'
  const deny = privateChat ? '取消发送' : '取消变更'
  return <div role="group" aria-label={title}>
    {expired || readOnly ? <div className="flex flex-col items-start gap-2">
      {children}
      {expired ? <Badge variant="warning-light">确认已失效，请重新发起</Badge>
        : <p className="text-sm text-muted-foreground">临时只读已开启。关闭后，请重新核对内容再确认。</p>}
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void decide(false)}>{deny}</Button>
    </div> : <ApprovalRequest title={title} icon={privateChat ? <Mail /> : <ClipboardList />}
      description={children} status="pending" disabled={busy} allowAlways={false}
      labels={{ low: '待确认', deny, once: privateChat ? '确认发送' : '确认执行', sending: '正在提交', failed: '提交失败，请核对后重试' }}
      onApprove={() => decide(true)} onDeny={() => decide(false)} />}
  </div>
}

type TurnProps = {
  message: AssistantMessage; question?: string; room: string; username: string; full: boolean
  last: boolean; archived: boolean; busy: boolean; readOnly: boolean; ticket?: string
  privateChat: boolean; pending: boolean; expired: boolean; decide: (accept: boolean) => Promise<void>
  submit: (action: string, args: object) => Promise<void>; resume: (ticket: string) => void
  calls?: Call[]; artifacts: Artifact[]; show: (id: string) => void; showImage: (image: Blob) => void
  folders?: FolderTools; folderPreview?: boolean
  media?: Space['media']; previewMedia?: (id: string, page?: number) => void
  choose?: (text: string, artifact: Artifact) => void
  navigate: () => void; brief: (value: NonNullable<AssistantMessage['references']>['brief']) => void
}

export function AssistantTurn({ message: m, question, room, username, full, last, archived, busy, readOnly, ticket,
  privateChat, pending, expired, decide, submit, resume, calls, artifacts, show, showImage, navigate, brief, choose, media, previewMedia, folders, folderPreview }: TurnProps) {
  const [source, showSource] = useState(false)
  const file = artifacts.find(a => a.id === m.content?.blocks?.find(block => block.type === 'file')?.id)
  if (m.role === 'user') return <div className="flex min-w-0 flex-col items-end gap-2">
    {m.attachments?.map(id => <MessageAttachment key={id} item={media?.find(item => item.id === id)} pages={m.excerpts?.find(row => row.id === id)?.pages} preview={page => previewMedia?.(id, page)} />)}
    <Message role="user" className="w-full" content={m.text} />
  </div>
  const plugins = m.requestId ? calls?.filter(c => c.room === room && c.requestId === m.requestId) : undefined
  const body = privateChat || folderPreview ? <div className="whitespace-pre-wrap wrap-anywhere">{m.text}</div>
    : <AssistantMessageBody message={m} question={question} />
  const references = m.references
  const count = references ? references.rows.length + Number(!!references.brief) : 0
  return <Message role="assistant" avatar={full ? <AssistantCat portrait /> : undefined}
    content={<Bubble variant="ghost" className="w-full gap-2">
      {m.executor && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="wrap-anywhere">执行助手 · {m.executor.name}</span>
        {m.executor.shared && <Badge variant="outline">共享</Badge>}
      </div>}
      {(!!m.calls?.length || !!m.folderSteps?.length) && !privateChat && !plugins?.length &&
        <AssistantProcess calls={m.calls ?? []} folderSteps={m.folderSteps} pending={pending} />}
      {plugins?.map(row => <AssistantTool key={row.id} row={row} detail />)}
      {pending ? <AssistantApproval privateChat={privateChat} expired={expired || !!(folderPreview && !folders)} busy={busy} readOnly={readOnly} decide={decide}>
        <Bubble variant="ghost" className="w-full">{body}</Bubble>
      </AssistantApproval> : file && m.duplicateArtifact && !privateChat ? <>
        <p>已生成 {file.name}，可预览或下载。</p>
        <Button size="sm" type="button" variant="ghost" aria-expanded={source} className="self-start"
          onClick={() => showSource(!source)}>{source ? '收起原文' : '查看原文'}</Button>
        {source && body}
      </> : body}
      {!!m.computerJobs?.length && <ComputerCards key={m.requestId} username={username} ids={m.computerJobs}
        readOnly={readOnly} ticket={ticket} onComplete={resume} />}
      {m.vision && <div className="flex min-w-0 flex-wrap items-center gap-1" aria-label="本轮图像来源">
        <span className="flex items-center gap-1 text-xs text-muted-foreground"><ScanEye aria-hidden size={14} />图像来源</span>
        {m.vision.sources.map(({ id, page }) => {
          const item = media?.find(f => f.id === id)
          return <Button key={id + '/' + page} size="sm" type="button" variant="outline" disabled={!item}
            className="min-w-0 max-w-full" onClick={() => previewMedia?.(id, page)}>
            <span className="truncate">{item?.name ?? '附件不可用'}</span>{page && '第 ' + page + ' 页'}
          </Button>
        })}
      </div>}
      {references && count > 0 && <CitationRow label={count + ' 个来源'}
        icons={[...(references.rows.length ? [<FolderKanban key="projects" size={16} />] : []),
          ...(references.brief ? [<FileClock key="brief" size={16} />] : [])]}>
        <Suspense fallback={<Skeleton className="min-h-20" aria-label="加载来源" />}>
          <AssistantSources key={m.requestId} references={references} navigate={navigate} open={brief} />
        </Suspense>
      </CitationRow>}
      {m.content && <ReplyArtifact message={m} items={artifacts} show={show}
        actions={file && folders?.saveAs && <SaveCopy busy={busy} save={folders.saveAs}
          source={{ source: 'artifact', id: file.id, name: file.name }} />} />}
      {!!m.folderFiles?.length && <FolderOutputs items={m.folderFiles} tools={folders} />}
      {file && choose && last && !archived && !pending && !busy && !privateChat && <FileChoices choose={text => choose(text, file)} />}
      {last && question && <EventLinks question={question} navigate={navigate} />}
      {m.qrCode && <ReplyQr key={m.requestId} value={m.qrCode} show={showImage} />}
      {plugins?.some(c => c.effect === 'write' && c.status === 'ok') && <Receipt text={m.text} />}
      {m.drill && <span className="text-xs wrap-anywhere text-muted-foreground">
        {m.drill.simulated ? '限流演练 · 模拟 ' + m.drill.primary + ' 返回 HTTP 429'
          : m.fallbackLabel ? '恢复验证 · 主模型暂不可用' : '恢复验证 · 主模型已回复 · ' + m.drill.primary}
      </span>}
      {m.fallbackLabel && <span className="text-xs wrap-anywhere text-muted-foreground">本轮已切换至 {m.fallbackLabel}</span>}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {m.text && <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground"
          title="复制这条回复" aria-label="复制这条回复" onClick={() => copyContent(m.text, '回复')}><Copy /></Button>}
        {m.outcome && !m.computerJobs?.length && <Outcome message={m} room={room} busy={busy} submit={submit} archived={archived} />}
      </div>
    </Bubble>} />
}
