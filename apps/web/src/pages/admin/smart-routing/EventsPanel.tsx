import { closeHubDetail, focusRow, hubLink, useHubHash, useHubState } from './navigation'
import { Skeleton } from '@/components/ui/skeleton'
import { useEffect, useState, useRef } from 'react'
import { api } from '@/lib/api'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { formatRoutingTime } from './smartRoutingFlow'
import { SMART_ROUTING_PATH } from './smartRoutingApi'
import { RunsPanel } from './RunsPanel'
import { Timeline } from './Workbench'

type Entry = {
  ref: string
  item?: string
  channel?: string
  source: string
  type: string
  received: number
  thread?: string
  title?: string
  eventId: string
  status?: string
  final?: string
  ruleId?: string | null
  rule?: string
  reason?: string
  pending: number
  rounds: number
  repeats: number
  lastRepeat?: number
}
type Page = { items: Entry[]; total: number }
type Detail = {
  previous?:{ref:string;eventId:string}
  event: Entry
  matching: { name: string; reason: string }[]
  payload?: object
  next: number | null
  task?: { submitted?:boolean; taskId: string; projectId: string; title: string; progress: number }
  versions?:{op:string;version:number;adopted:boolean}[]
  results?: { body: string; created: number; op: string }[]
  steps: { seq: number; kind: string; run?:string; at: number; consumed: number; detail?: string; result?: string }[]
}

const endpoint = SMART_ROUTING_PATH + '/events'
const labels: Record<string, string> = {
  service_stopped:'服务停止，已保留进展',service_restarted:'服务重启，已保留进展',invalid_plan:'回复格式异常',
  model_rate:'模型请求受限',model_busy:'模型暂不可用',timeout:'响应超时',model_connection:'连接中断',
  model_reply:'回执异常',model_incomplete:'回执不完整',fallback_rate:'请求受限，已使用备用模型',
  fallback_busy: '主模型暂不可用，已使用备用模型',
  agent_host_offline: '助手所在电脑当前未连接',
  agent_busy: '助手当前正忙',
  agent_unavailable: '助手已不可用',
  agent_disabled: '助手已停用',
  agent_changed: '助手配置已变化',
  personal_changed: '超级助理的模型服务或授权已变化',
  personal_unavailable: '超级助理的模型不可用',
  agent_not_logged_in: '助手尚未在目标电脑上登录',
  host_disconnected: '助手所在电脑连接中断',
  host_revoked: '助手所在电脑已撤销配对',
  agent_failed: '助手运行失败',
  model_unavailable: '助手所选模型不可用',
  model_auth: '模型认证失败',
  model_rejected: '模型服务拒绝了请求',
  model_endpoint: '无法连接模型服务',
  model_output_limit: '已达到模型输出上限',
  model_context_limit: '模型上下文不足',
  empty_result: '助手没有返回结果',
  queue_expired: '排队超时，未执行',
  stopped: '本轮已停止',
  rule_changed: '规则已修改，本轮未执行',
  key_revoked: '接入密钥已失效',
  legacy_rule: '旧语义规则已停用',
  judgment_invalid: '助手未给出有效选择，未派发',
  event_unreadable: '事件内容无法读取',
  routing_disabled: '自动处理已关闭',
  archived: '按规则归档',
  ignored: '分诊归档',
  no_rule_matched: '未命中，仅记录',
  assistant_changed: '超级助理未启用或已变更',
  merged: '并入原事项',
  queued: '等待处理',
  running: '办理中',
  completed: '本轮已处理',
  blocked: '受阻，待核实',
  closed: '已关闭',
  decision: '待决定',
  waiting: '待复查',
  failed: '失败',
  interrupted: '中断，待核实',
  task_conflict: '请核对项目和任务归属',
  task_unavailable: '任务不可写',
}
// 只有本轮结束的 detail 是状态或原因码。其余步骤可能是本人原话或助手名称。
export function stepText(kind: string, detail: string) {
  if (kind !== '本轮结束') return detail
  return Object.hasOwn(labels, detail) ? labels[detail] : '请查看本轮处理结果'
}

function state(row: Entry) {
  return row.pending
    ? '待同步'
    : (labels[row.final === 'ignored' ? 'ignored' : row.status || row.final || row.reason || ''] ?? '已收件')
}

function useRead<T>(path: string) {
  const [load, setLoad] = useState(0)
  const [value, setValue] = useState<{ path: string; data?: T; failed?: boolean }>()
  useEffect(() => {
    const controller = new AbortController()
    api<T>('GET', path, undefined, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setValue({ path, data })
      })
      .catch(() => {
        if (!controller.signal.aborted) setValue({ path, failed: true })
      })
    return () => controller.abort()
  }, [path, load])
  const current = value?.path === path ? value : undefined
  return { ...current, refresh: () => setLoad((n) => n + 1) }
}

export function TaskEvents({ task }: { task: string }) {
  const { data } = useRead<Page>(endpoint + '?task=' + task)
  if (!data?.total) return null
  return (
    <Button asChild variant="outline" size="sm">
      <a href={'/smart-routing#runs/task/' + task}>查看关联消息 · {data.total}</a>
    </Button>
  )
}

function HistoryDialog({ id, close }: { id: string; close: () => void }) {
  const [raw,toggleRaw]=useState(false)
  const [after, setAfter] = useHubState<number>('steps-' + id, 0)
  const [item, setItem] = useHubState<string>('timeline-' + id, '')
  const { data, failed, refresh } = useRead<Detail>(endpoint + '/' + encodeURIComponent(id) + '?after=' + after)
  if (item)
    return (
      <Timeline
        id={item}
        close={() => {
          setItem('')
          refresh()
        }}
        refresh={refresh}
      />
    )
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="break-all">{data?.event.title || '消息历程'}</DialogTitle>
          <DialogDescription className="break-all">
            {data ? data.event.eventId + ' · ' + state(data.event) : '收件、分派与任务进展'}
          </DialogDescription>
        </DialogHeader>
        {failed ? (
          <Button variant="outline" onClick={refresh}>
            无法读取，重试
          </Button>
        ) : !data ? (
          <Skeleton className="h-24" aria-label="正在读取消息" />
        ) : (
          <div className="flex min-h-0 flex-col gap-3 overflow-y-auto break-all text-sm">
            <p>
              {formatRoutingTime(data.event.received)} · {data.event.channel || '历史通道未知'} · {data.event.source} /{' '}
              {data.event.type}
            </p>
            <p>
              业务编号 {data.event.thread || '无'} · 重投 {data.event.repeats} 次 · 参与 {data.event.rounds} 轮
            </p>
            <p className="font-medium">{state(data.event)} · {data.event.rule||'无直接规则'}{data.task?.submitted?' · 助手已交稿':''}</p>
            <FrameTitle>收到时的匹配结果</FrameTitle>
            {data.matching.map((m, i) => (
              <p key={i}>
                {i + 1}. {m.name} · {m.reason}
              </p>
            ))}
            <p>
              {data.event.ruleId
                ? '命中「' + data.event.rule + '」'
                : data.event.rule
                  ? '未命中直接规则，由超级助理接手'
                  : labels[data.event.reason ?? ''] || '未命中直接规则，沿用收到时的处理策略'}
            </p>
            {data.previous && <Button asChild variant="outline"><a href={'/smart-routing#runs/event/'+data.previous.ref}>
              <span className="truncate">前序消息 · {data.previous.eventId}</span>
            </a></Button>}
            {data.task && data.event.final==='ignored' && <p>已分诊归档 · {data.task.title}</p>}
            {data.task && data.event.final!=='ignored' && (
              <Button asChild variant="outline">
                <a href={'/todo#projects/' + data.task.projectId + '/' + data.task.taskId}>
                  <span className="truncate">
                    {data.task.title} · 进度 {data.task.progress}%
                  </span>
                </a>
              </Button>
            )}
            {!data.payload &&
              data.results?.map((r) => (
                <p className="whitespace-pre-wrap" key={r.op}>
                  {formatRoutingTime(r.created)} · {r.body}
                </p>
              ))}
            {data.event.item && data.payload && (
              <Button variant="outline" onClick={() => setItem(data.event.item!)}>
                查看事项与决定
              </Button>
            )}
            {data.event.pending > 0 && <p>项目暂不可写，恢复后自动同步。不会重新调用助手。</p>}
            {data.steps.map((s) => (
              <div key={s.seq} className="flex flex-col gap-1">
                <p className="text-xs text-muted-foreground">
                  {formatRoutingTime(s.at)} · {s.kind === '已展示提醒' ? '首次展示提醒' : s.kind}
                  {s.kind === '开始办理' && (s.consumed ? ' · 含本消息' : ' · 其他轮次')}
                </p>
                {s.kind==='项目已同步' && data.versions?.filter(v=>v.op===s.run).map(v=><p key={v.op}>助手交稿 V{v.version} · {v.adopted?'已采纳到任务资料':'未采纳'}</p>)}
                {s.detail && !['创建任务','复用任务'].includes(s.kind) && <p className="whitespace-pre-wrap">{stepText(s.kind, s.detail)}</p>}
                {s.result && <p className="whitespace-pre-wrap">{s.result}</p>}
              </div>
            ))}
            <div className="flex flex-wrap gap-2">
              {!!after && (
                <Button variant="outline" onClick={() => setAfter(0)}>
                  回到开头
                </Button>
              )}
              {data.next && (
                <Button variant="outline" onClick={() => setAfter(data.next!)}>
                  后续步骤
                </Button>
              )}
              <Button variant="outline" onClick={refresh}>
                刷新进展
              </Button>
            </div>
            {data.payload ? <>
              <Button variant="ghost" onClick={()=>toggleRaw(!raw)}>{raw?'收起原文':'查看原始消息'}</Button>
              {raw&&<p className="whitespace-pre-wrap text-muted-foreground">{JSON.stringify(data.payload, null, 2)}</p>}
            </> : <p>原文和决定明细已过期</p>}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

export function EventsPanel({ onCount }: { onCount: (n: number) => void }) {
  const hash = useHubHash()
  const [, section, identifier] = hash.split('/')
  const scope=section==='task'?section+identifier:section==='pending'||section==='archive'?section:'all'
  return <EventList key={scope} onCount={onCount} hash={hash} scope={scope}/>
}
function EventList({onCount,hash,scope}:{onCount:(n:number)=>void;hash:string;scope:string}){
  const [, mode, key, detail] = hash.split('/')
  const task = mode === 'task' ? key : ''
  const id = task ? detail : ['event','pending','archive'].includes(mode) ? key : undefined

  const [showRuns, setRuns] = useHubState<boolean>(scope + '-mode', false)
  const runs=showRuns && !id
  const [page, setPage] = useHubState<number>(scope + '-page', 1)
  const [search, setSearch] = useHubState<string>(scope + '-search', '')
  const [pending, setPending] = useHubState<boolean>(scope + '-pending', mode === 'pending')
  const [archived, setArchived] = useHubState<boolean>(scope + '-archive', mode==='archive')
  const last = useRef('')
  const { data, failed, refresh } = useRead<Page>(
    endpoint +
      '?page=' +
      page +
      '&search=' +
      encodeURIComponent(search) +
      (task ? '&task=' + encodeURIComponent(task) : '') +
      (pending ? '&pending=1' : '') +
      (archived ? '&archived=1' : ''),
  )
  const root = task ? '#runs/task/' + task : ['archive','pending'].includes(mode)?'#runs/'+mode:'#runs'
  useEffect(() => {
    if (id) last.current = id
    else if (last.current && data) {
      focusRow('data-message', last.current, '[aria-label="搜索消息"]')
      last.current = ''
    }
  }, [id, data])
  useEffect(() => {
    if (data && !data.items.length && page > 1) setPage(Math.max(1, Math.ceil(data.total / 20)))
  }, [data, page])
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap gap-2">
        <Button variant={!runs ? 'default' : 'outline'} onClick={() => setRuns(false)}>
          按消息
        </Button>
        <Button variant={runs ? 'default' : 'outline'} onClick={() => setRuns(true)}>
          按运行
        </Button>
        {task && (
          <Button
            variant="ghost"
            onClick={() => {
              hubLink('#runs')
              setPage(1)
              setSearch('')
            }}
          >
            清除任务筛选
          </Button>
        )}
      </div>
      {runs ? (
        <RunsPanel onCount={onCount} />
      ) : (
        <Frame spacing="sm">
          <FrameHeader className="flex flex-wrap items-center gap-2">
            <FrameTitle>
              {task ? '任务关联消息' : '收到的消息'} · {data?.total ?? '…'}
            </FrameTitle>
            <Input
              className="min-w-0 flex-1 basis-48"
              aria-label="搜索消息"
              placeholder="标题、通道、业务或事件编号"
              maxLength={100}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value)
                setPage(1)
              }}
            />
            <Button
              variant={pending ? 'default' : 'outline'}
              onClick={() => {
                setPending(!pending)
                setArchived(false)
                setPage(1)
              }}
            >
              待同步
            </Button>
            <Button
              variant={archived ? 'default' : 'outline'}
              onClick={() => {
                setArchived(!archived)
                setPending(false)
                setPage(1)
              }}
            >
              分诊归档
            </Button>
            <Button variant="outline" onClick={refresh}>
              刷新
            </Button>
          </FrameHeader>
          <FramePanel className="@container min-w-0">
            {failed ? (
              '消息读取失败，请刷新重试'
            ) : !data ? (
              <Skeleton className="h-24" aria-label="正在读取消息列表" />
            ) : !data.items.length ? (
              <div className="flex flex-wrap items-center gap-2">
                暂无匹配消息
                {(search || pending || archived) && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setSearch('')
                      setPending(false)
                      setArchived(false)
                      setPage(1)
                    }}
                  >
                    清空筛选
                  </Button>
                )}
              </div>
            ) : (
              <>
                <Table className="@max-[44rem]:block">
                  <TableHeader className="@max-[44rem]:hidden">
                    <TableRow>
                      <TableHead>消息与编号</TableHead>
                      <TableHead>通道与来源</TableHead>
                      <TableHead>处理结果</TableHead>
                      <TableHead>收到时间</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody className="@max-[44rem]:block">
                    {data.items.map((row) => (
                      <TableRow key={row.ref} className="@max-[44rem]:grid @max-[44rem]:grid-cols-1">
                        <TableCell className="whitespace-normal break-all">
                          <a
                            className="font-medium underline underline-offset-4"
                            data-message={row.ref}
                            onClick={(e) => {
                              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
                              e.preventDefault()
                              hubLink(e.currentTarget.hash)
                            }}
                            href={root + (root==='#runs'?'/event/':'/')+row.ref}
                          >
                            {row.title || row.eventId}
                          </a>
                          <p className="text-xs text-muted-foreground">
                            {row.eventId} · 重投 {row.repeats} 次 · {row.rounds} 轮
                          </p>
                        </TableCell>
                        <TableCell className="whitespace-normal break-all">
                          {row.channel || '历史通道未知'} · {row.source}
                        </TableCell>
                        <TableCell>
                          <Badge variant={row.pending || row.status === 'blocked' ? 'warning-light' : 'outline'}>
                            {state(row)}
                          </Badge>
                        </TableCell>
                        <TableCell>{formatRoutingTime(row.received)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {data.total > 20 && (
                  <div className="flex items-center justify-end gap-2">
                    <Button variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>
                      上一页
                    </Button>
                    {page}
                    <Button variant="outline" disabled={page * 20 >= data.total} onClick={() => setPage(page + 1)}>
                      下一页
                    </Button>
                  </div>
                )}
              </>
            )}
          </FramePanel>
        </Frame>
      )}
      {id && (
        <HistoryDialog
          key={id}
          id={id}
          close={() => {
            closeHubDetail(root)
          }}
        />
      )}
    </div>
  )
}
