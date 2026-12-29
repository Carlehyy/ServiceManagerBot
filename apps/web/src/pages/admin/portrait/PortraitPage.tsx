import { useEffect, useState } from 'react'
import { BookOpen, ChevronDown, Crosshair, ListFilter, RefreshCw, SlidersHorizontal, Sparkles, UsersRound } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/reui/alert'
import { Frame, FrameHeader, FrameTitle, FramePanel } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { portraitChanged } from '@/lib/portrait-status'
import { api, ApiError } from '@/lib/api'

const groups = [
  ['discovery', '关于你的新发现', Sparkles, '在不同会话中重复出现的做法，才会成为新发现。'],
  ['focus', '当前重点', Crosshair, '还没有明确的在办事项。'],
  ['preference', '已记录的偏好', SlidersHorizontal, '还没有明确的长期偏好。'],
  ['fact', '提到的事实', BookOpen, '还没有可确认的背景信息。'],
  ['person', '关键人物', UsersRound, '还没有明确的协作关系。'],
] as const

type Source = { id: string; text: string; source: string }
type Portrait = {
  username: string
  revision: number
  generatedAt: number
  model?: string
  modelKey: string
  sources: Source[]
  selection: string[]
  hidden: number
  choices: { id: string; label: string }[]
  auto: { enabled: boolean; model?: string; id?: string; failed?: boolean; reason?: string; pending: boolean; next: number }
  unread: boolean
  items: { category: string; text: string; refs: string[] }[]
}
const endpoint = '/api/user-portrait'

function Sections({ data }: { data: Portrait }) {
  return <div className="grid gap-4 lg:grid-cols-2">
    {groups.map(([category, title, Icon, empty]) => {
      const entries = data.items.filter(item => item.category === category)
      return <Frame key={category} className={category === 'discovery' ? 'min-w-0 lg:col-span-2' : 'min-w-0'}>
        <FrameHeader>
          <FrameTitle className="flex items-center gap-2"><Icon aria-hidden className="size-4" />{title}</FrameTitle>
        </FrameHeader>
        {entries.length === 0 && <FramePanel><p className="text-sm text-muted-foreground">{empty}</p></FramePanel>}
        {entries.map(item => <FramePanel key={item.text}>
          <div className="flex flex-col gap-2">
            <p className="text-sm leading-relaxed wrap-anywhere">{item.text}</p>
            <Collapsible>
              <CollapsibleTrigger asChild>
                <Button type="button" size="sm" variant="ghost"><ChevronDown />原文依据 · {item.refs.length}</Button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div className="flex flex-col gap-3 pt-2">
                  {data.sources.filter(s => item.refs.includes(s.id)).map(s =>
                    <blockquote key={s.id} className="flex flex-col gap-1 text-sm">
                      <span className="text-xs text-muted-foreground">{s.source}</span>
                      <span className="whitespace-pre-wrap wrap-anywhere">{s.text}</span>
                    </blockquote>
                  )}
                </div>
              </CollapsibleContent>
            </Collapsible>
          </div>
        </FramePanel>)}
      </Frame>
    })}
  </div>
}

function Automatic({ data, pending, change, onModels }: {
  data: Portrait
  pending: boolean
  change: (model: string | null) => void
  onModels: () => void
}) {
  const { auto, choices } = data
  const [choice, setChoice] = useState('')
  const selected = choices.some(c => c.id === choice) ? choice : ''
  const missing = auto.enabled && !auto.model
  return <Frame>
    <FramePanel>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Label htmlFor="portrait-auto">自动分析</Label>
          <Switch id="portrait-auto" aria-label="自动分析" checked={auto.enabled}
            disabled={pending || (!auto.enabled && !selected)} onCheckedChange={checked => change(checked ? selected : null)} />
        </div>
        {auto.enabled
          ? missing ? <Alert variant="warning"><AlertDescription>所选模型不可用，自动分析已暂停。关闭开关后可重新选择。</AlertDescription></Alert>
            : <p className="text-sm wrap-anywhere">{auto.model} · 关闭后可更换模型</p>
          : choices.length > 0 ? <Select value={selected} onValueChange={setChoice} disabled={pending}>
              <SelectTrigger aria-label="自动分析模型" size="sm" className="max-w-full">
                <SelectValue placeholder="先选择自己的对话模型" />
              </SelectTrigger>
              <SelectContent>{choices.map(c => <SelectItem key={c.id} value={c.id}>{c.label}</SelectItem>)}</SelectContent>
            </Select> : <div><Button type="button" variant="outline" size="sm" onClick={onModels}>配置对话模型</Button></div>}
        <p className="text-sm text-muted-foreground">开启后，数字员工和超级助理中的新增发言将分批发送给所选模型，使用你的额度。每 24 小时最多 3 批，每批最多调用 2 次。暂停期间的发言不会补发。</p>
        {auto.model && <p className="text-sm text-muted-foreground" role="status">
          {auto.failed ? '上次自动分析未完成，已保留原画像。' + (auto.reason ? auto.reason + '。' : '') : auto.pending ? '新发言正在等待合并分析。' : '有新发现时，账户菜单会提醒你。'}
          {auto.next > 0 && ' 最早下次分析时间为 ' + new Date(auto.next).toLocaleString('zh-CN')}
        </p>}
      </div>
    </FramePanel>
  </Frame>
}

export default function PortraitPage({ username, revision, onModels }: { username: string; revision?: number; onModels: () => void }) {
  const [data, setData] = useState<Portrait>()
  const [selection, setSelection] = useState<string[]>([])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [page, setPage] = useState(0)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (data && !open && !pending && revision !== undefined && revision > data.revision) setReload(r => r + 1)
  }, [data, revision, open, pending])

  useEffect(() => {
    if (!data?.unread) return
    const acknowledge = () => {
      if (document.hidden) return
      api('POST', endpoint, { action: 'seen', username, revision: data.revision })
        .then(() => window.dispatchEvent(new Event(portraitChanged))).catch(() => {})
    }
    acknowledge()
    document.addEventListener('visibilitychange', acknowledge)
    return () => document.removeEventListener('visibilitychange', acknowledge)
  }, [username, data])

  useEffect(() => {
    const controller = new AbortController()
    setError('')
    setPage(0)
    setData(undefined)
    api<Portrait>('GET', endpoint, undefined, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return
      if (result.username !== username) throw Error()
      setData(result)
      setSelection(result.sources.filter(s => !result.generatedAt || result.selection.includes(s.id)).map(s => s.id))
    }).catch(() => {
      if (!controller.signal.aborted) setError('无法读取当前账号的画像，请刷新重试。')
    })
    return () => controller.abort()
  }, [username, reload])

  async function update(model?: string | null) {
    if (pending || !data) return
    setPending(true)
    setError('')
    try {
      const command = model === undefined ? { selection } : { action: 'auto', model }
      const result = await api<Portrait>('POST', endpoint, { username, revision: data.revision, modelKey: data.modelKey, ...command })
      if (result.username !== username) throw Error()
      setData(result)
      setSelection(ids => ids.filter(id => result.sources.some(s => s.id === id)))
      window.dispatchEvent(new Event(portraitChanged))
      setOpen(false)
    } catch (e) {
      setError(e instanceof ApiError && e.message.length < 100 ? e.message : '操作未完成，请稍后再试。')
    } finally {
      setPending(false)
    }
  }

  const selected = data?.sources.filter(s => selection.includes(s.id)) ?? []
  const digital = selected.filter(s => s.source === '数字员工').length
  return <div className="mx-auto flex max-w-5xl flex-col gap-5">
    {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
    {!data && !error && <p role="status">正在读取画像…</p>}
    {data && <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-1" role="status">
          <h2 className="font-semibold">{data.generatedAt ? '我的工作画像' : '从最近的对话认识自己的工作习惯'}</h2>
          <p className="text-sm text-muted-foreground">
            {data.generatedAt ? '更新于 ' + new Date(data.generatedAt).toLocaleString('zh-CN') + ' · ' : ''}仅自己可见
          </p>
        </div>
      </div>
      <Automatic data={data} pending={pending} change={update} onModels={onModels} />
      <Collapsible open={open} onOpenChange={setOpen} className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {data.model && <Button type="button" size="sm" onClick={() => update()} disabled={pending || !selection.length}>
            <Sparkles />{pending ? '处理中…' : data.generatedAt ? '手动重新分析' : '手动生成画像'}
          </Button>}
          <CollapsibleTrigger asChild>
            <Button type="button" size="sm" variant="outline" disabled={!data.sources.length}><ListFilter />选择发言 · {selected.length}/{data.sources.length}</Button>
          </CollapsibleTrigger>
          <span className="text-sm text-muted-foreground">数字员工 {digital} 条 · 超级助理 {selected.length - digital} 条</span>
        </div>
        <p className="text-sm text-muted-foreground wrap-anywhere">
          {!data.sources.length ? '暂无可分析的发言。和数字员工或超级助理聊聊最近的工作，再回来刷新。'
            : !data.model ? '需要一个已启用的对话模型来生成画像。'
            : '手动分析会将所选发言发送至 ' + data.model + ' 提取并复核。结果仅用于此页。'}
        </p>
        <CollapsibleContent>
          <Frame>
            <FrameHeader>
              <div className="flex items-center justify-between gap-2">
                <FrameTitle>近期可用发言</FrameTitle>
                <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setSelection(selection.length ? [] : data.sources.map(s => s.id))}>
                  {selection.length ? '清空选择' : '全选'}
                </Button>
              </div>
            </FrameHeader>
            <FramePanel>
              <div className="flex flex-col gap-4">
                {data.sources.slice(page * 8, page * 8 + 8).map(s => <Label key={s.id} className="items-start">
                  <Checkbox checked={selection.includes(s.id)} disabled={pending}
                    onCheckedChange={checked => setSelection(prev => checked ? [...prev,s.id] : prev.filter(id => id !== s.id))} />
                  <span className="flex min-w-0 flex-col gap-1">
                    <span className="text-xs text-muted-foreground">{s.source}</span>
                    <span className="whitespace-pre-wrap leading-relaxed wrap-anywhere">{s.text}</span>
                  </span>
                </Label>)}
                {data.sources.length > 8 && <div className="flex items-center justify-center gap-2">
                  <Button type="button" size="sm" variant="outline" disabled={!page} onClick={() => setPage(page - 1)}>上一页</Button>
                  <span className="text-sm" role="status">{page + 1} / {Math.ceil(data.sources.length / 8)}</span>
                  <Button type="button" size="sm" variant="outline" disabled={(page + 1) * 8 >= data.sources.length} onClick={() => setPage(page + 1)}>下一页</Button>
                </div>}
              </div>
            </FramePanel>
          </Frame>
        </CollapsibleContent>
      </Collapsible>
      {data.hidden > 0 && <p className="text-sm text-muted-foreground">有 {data.hidden} 条内容的依据已不在可读范围，已隐藏。</p>}
      {data.generatedAt > 0 ? <Sections data={data} /> :
        <Frame>
          <FrameHeader><FrameTitle>关于你的新发现</FrameTitle></FrameHeader>
          <FramePanel>
            <p className="text-sm leading-relaxed">选择多个会话中的发言，看看哪些做法反复出现。画像也会整理当前重点、已记录的偏好、提到的事实和关键人物，每一条都能展开核对原文。</p>
          </FramePanel>
        </Frame>}
    </>}
    {!pending && (data || error) && <div><Button type="button" size="sm" variant="ghost" onClick={() => setReload(r => r + 1)}><RefreshCw />刷新发言和画像</Button></div>}
  </div>
}
