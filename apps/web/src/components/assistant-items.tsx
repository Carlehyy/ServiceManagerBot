import { AssistantBriefs } from './assistant-briefs'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { AssistantPanel } from '@/pages/admin/smart-routing/AssistantPanel'
import { ArrowLeft, RefreshCw } from 'lucide-react'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { AttentionPanel } from '@/pages/admin/smart-routing/AttentionPanel'
import { Timeline } from '@/pages/admin/smart-routing/Workbench'
import { Pages, QueryState, useLiveQuery } from '@/pages/admin/smart-routing/LiveList'
import { ItemStatus } from '@/pages/admin/smart-routing/RoutingItems'
import { getSmartRouting, onAssistantSaved, saveAssistant, smartRoutingErrorMessage, type AssistantSettings, type SmartRoutingView, listRoutingItems, SMART_ROUTING_CHANGED_EVENT } from '@/pages/admin/smart-routing/smartRoutingApi'

export function AssistantItems({ back, onCount, navigate, username, ask, briefs, initial, setBriefs }: {
  initial?: { day: string; period: 'morning' | 'evening' }
  username: string; ask?: (text: string) => void
  briefs: boolean; setBriefs: (open: boolean) => void
  back: () => void; onCount: (count: number) => void; navigate: () => void
}) {
  const [config, setConfig] = useState<SmartRoutingView>()
  const [draft, setDraft] = useState<AssistantSettings>()
  const [busy, setBusy] = useState(false)
  useEffect(() => onAssistantSaved(next => {
    if (busy || !config || draft !== config.assistant) return
    setConfig(next)
    setDraft(next.assistant)
  }), [busy, config, draft])
  async function configure(save?: AssistantSettings) {
    setBusy(true)
    try {
      const next = save ? await saveAssistant(save) : await getSmartRouting()
      setConfig(next)
      setDraft(next.assistant)
      if (save) { toast.success('处理设置已保存'); refresh() }
    } catch (error) {
      toast.error(smartRoutingErrorMessage(error, '请重新打开处理设置再试'))
    } finally { setBusy(false) }
  }
  const [detail, setDetail] = useState('')
  const [epoch, setEpoch] = useState(0)
  const [page, setPage] = useState(1)
  const [text, setText] = useState('')
  const [search, setSearch] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => { setSearch(text.trim()); setPage(1) }, 250)
    return () => clearTimeout(timer)
  }, [text])
  const params = useMemo(() => ({ page, tasks: true, filter: 'all' as const, search }), [page, search])
  const { data, error, retry } = useLiveQuery(listRoutingItems, params, epoch)
  function refresh() {
    setEpoch(n => n + 1)
    window.dispatchEvent(new Event(SMART_ROUTING_CHANGED_EVENT))
  }
  if (briefs) return <>
    <AssistantBriefs initial={initial} username={username} ask={ask} back={() => setBriefs(false)} open={setDetail} navigate={navigate} />
    {detail && <Timeline id={detail} refresh={refresh} close={() => setDetail('')} navigate={() => { setDetail(''); navigate() }} />}
  </>
  if (config && draft) return <section className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
    <Button type="button" size="sm" variant="ghost" className="self-start" disabled={busy} onClick={() => setConfig(undefined)}>
      <ArrowLeft data-icon="inline-start" />返回工作事项
    </Button>
    <AssistantPanel embedded view={config} rules={config.rules} draft={draft} pending={busy} saving={busy}
      onChange={setDraft} onSave={() => void configure(draft)}
      onAppend={text => setDraft({ ...draft, principles: [draft.principles, text].filter(Boolean).join('\n') })} />
  </section>
  return <section aria-label="工作事项" className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button size="sm" type="button" variant="ghost" onClick={back}><ArrowLeft data-icon="inline-start" />返回对话</Button>
      <Button size="sm" type="button" variant="outline" onClick={() => setBriefs(true)}>工作简报</Button>
      <Button size="sm" type="button" variant="ghost" disabled={busy} onClick={() => void configure()}>处理设置</Button>
      <Button size="sm" type="button" variant="outline" onClick={refresh}><RefreshCw data-icon="inline-start" />刷新事项</Button>
    </div>
    <AttentionPanel epoch={epoch} onCount={onCount} onChanged={refresh} onOpen={setDetail} />
    <Frame dense className="min-w-0">
      <FrameHeader><FrameTitle>跟进与结果</FrameTitle>
        <Input aria-label="搜索工作事项" placeholder="搜索标题、来源或助手" value={text} maxLength={100} onChange={e => setText(e.target.value)} />
      </FrameHeader>
      {!data || error ? <FramePanel><QueryState label="事项" error={error} retry={retry} /></FramePanel> : <>
        {!data.items.length && <FramePanel>{search ? '没有匹配的事项' : '暂无事项，可在事件中枢接入消息。'}</FramePanel>}
        {data.items.map(item => <FramePanel key={item.id} className="flex min-w-0 items-center gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="truncate font-medium" title={item.title}>{item.title}</span>
            {item.agentName && <span className="truncate text-xs text-muted-foreground">经办 · {item.agentName}</span>}
            <span className="line-clamp-2 break-all text-muted-foreground">
              {item.task ? item.task.title + ' · ' + (item.task.cancelled ? '已取消' : (item.task.blocked ? '受阻 · ' : item.task.submitted?'助手已交稿 · 项目进度 ':'') + item.task.progress + '%')
                : item.status === 'decision' ? item.source : item.summary || item.source}
            </span>
          </div>
          {item.task?.awaiting && <Button asChild type="button" variant="outline" size="sm"><a href={'/todo#projects/'+item.task.projectId+'/'+item.task.taskId} onClick={navigate}>待看成果</a></Button>}
          <ItemStatus item={item} processing />
          <Button type="button" variant="ghost" size="sm" aria-label={'查看进展：' + item.title} onClick={() => setDetail(item.id)}>进展</Button>
        </FramePanel>)}
        <Pages page={page} total={data.total} pageSize={data.pageSize} go={setPage} />
      </>}
    </Frame>
    {detail && <Timeline id={detail} refresh={refresh} close={() => setDetail('')} navigate={() => { setDetail(''); navigate() }} />}
  </section>
}
