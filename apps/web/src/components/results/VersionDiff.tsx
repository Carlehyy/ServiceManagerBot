import { useEffect, useMemo, useState } from 'react'
import { ArrowRight, ArrowLeftRight } from 'lucide-react'
import { diffLines } from 'diff'
import { unified } from 'unified'
import parse from 'remark-parse'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableHead, TableHeader, TableBody, TableRow, TableCell } from '@/components/ui/table'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { Badge } from '@/components/reui/badge'
import { Frame, FramePanel } from '@/components/reui/frame'
import { Alert, AlertDescription } from '@/components/reui/alert'
import { Choice } from '@/components/ai-content/TableControls'
import { ChartBlock } from '@/components/ai-content/AIContent'
import { TableDialog } from '@/components/ai-content/TableView'
import { DocumentText } from '@/components/file-preview/DocumentText'
import { workspaceRead } from '@/components/file-preview/workspaceRead'
import { compareFigures, type Comparison } from './compare'
import type { Figure } from './blocks'

type Edition = { id: string; version: number; previewUrl: string }
export type DiffView = { ids?: string[]; index?: string; tab?: string }
type Controls = { view: DiffView; change: (state: DiffView) => void }
const pair = 'grid min-w-0 gap-3 @min-[42rem]:grid-cols-2'
const loading = <Skeleton className="min-h-24" aria-label="正在比对版本" />

function Original({ item, label }: { item?: Figure; label: string }) {
  return <div className="flex min-w-0 flex-col gap-2">
    <div className="flex flex-wrap items-center justify-between gap-1">
      <span className="text-xs font-medium">{label}</span>
      {item && !item.chart && <TableDialog rows={item.rows} label="查看原表" />}
    </div>
    {item?.chart ? <ChartBlock spec={item.chart} source={item.source!} fallback={<TableDialog rows={item.rows} label="查看原表" />} />
      : item ? <Frame spacing="sm"><FramePanel className="min-w-0 overflow-x-auto">
        <Table>
          <TableHeader><TableRow>{item.rows[0].map((cell,j) => <TableHead key={j}>{cell}</TableHead>)}</TableRow></TableHeader>
          <TableBody>{item.rows.slice(1,7).map((row,i) => <TableRow key={i}>
            {row.map((cell,j) => <TableCell key={j}>{cell}</TableCell>)}
          </TableRow>)}</TableBody>
        </Table>
        {item.rows.length > 7 && <p className="text-xs text-muted-foreground">前 6 行，共 {item.rows.length-1} 行</p>}
      </FramePanel></Frame> : <p className="text-muted-foreground">此版没有对应内容</p>}
  </div>
}

function Changes({ item, labels }: { item: Comparison; labels: string[] }) {
  const [limit, show] = useState(50)
  return <div className="flex min-w-0 flex-col gap-3">
    {!!item.notes.length && <Alert variant="warning"><AlertDescription className="wrap-anywhere">{item.notes.join('。')}</AlertDescription></Alert>}
    {item.changes.length > 0 ? <Frame spacing="sm"><FramePanel className="min-w-0 overflow-x-auto">
      <Table aria-label="数据变化明细">
        <TableHeader><TableRow>
          <TableHead>指标</TableHead>
          {labels.map(s => <TableHead className="text-right" key={s}>{s}</TableHead>)}
          <TableHead className="text-right">变化</TableHead>
        </TableRow></TableHeader>
        <TableBody>{item.changes.slice(0,limit).map(({ label,from,to,delta },i) => <TableRow key={i}>
          <TableCell className="max-w-56 whitespace-normal wrap-anywhere">{label}</TableCell>
          {[from,to].map((value,j) => <TableCell key={j} className="max-w-56 text-right tabular-nums whitespace-normal wrap-anywhere">{value ?? '—'}</TableCell>)}
          <TableCell className="text-right tabular-nums">
            <Badge variant={from === undefined ? 'success-light' : to === undefined ? 'destructive-light' : 'info-light'}>
              {from === undefined ? '新增行' : to === undefined ? '移除行' : delta ?? '修改'}
            </Badge>
          </TableCell>
        </TableRow>)}</TableBody>
      </Table>
      {item.changes.length > limit && <Button type="button" variant="ghost" size="sm" onClick={() => show(limit+50)}>更多变化（共 {item.changes.length} 项）</Button>}
    </FramePanel></Frame> : !item.notes.length && <p>两版数据相同</p>}
    <div className={pair}><Original item={item.before} label={labels[0]} /><Original item={item.after} label={labels[1]} /></div>
  </div>
}

function TextChanges({ from, to, name }: { from: string; to: string; name: string }) {
  const [section, choose] = useState('all')
  const changes = useMemo(() => {
    if (Math.max(from.length,to.length) > 131072) return
    const headings = (text: string) => /\.(md|markdown)$/i.test(name)
      ? unified().use(parse).parse(text).children.filter(n => n.type === 'heading').map(h => ({
        start: h.position!.start.offset!, title: text.slice(h.position!.start.offset,h.position!.end.offset).split('\n')[0].replace(/^#+\s*/,''),
      })) : []
    const a = headings(from), b = headings(to)
    let ai = 0, bi = 0
    let left = 0, right = 0
    const lines = diffLines(from, to, { timeout: 200, maxEditLength: 4096 })
    if (!lines) return
    return lines.flatMap((change,i) => {
      const pos = change.removed ? left : right
      const titles = change.removed ? a : b
      if (!change.added) left += change.value.length
      if (!change.removed) right += change.value.length
      if (!change.removed && !change.added) return []
      let cursor = change.removed ? ai : bi
      while (cursor < titles.length && titles[cursor].start <= pos) cursor++
      const start = titles[cursor-1]?.title ?? '正文'
      const first = cursor
      while (cursor < titles.length && titles[cursor].start < pos + change.value.length) cursor++
      const cuts = titles.slice(first,cursor)
      if (change.removed) ai = cursor
      else bi = cursor
      return [{ title:start, start:pos }, ...cuts].map((h,j) => ({
        title:h.title, value:change.value.slice(h.start-pos, cuts[j] ? cuts[j].start-pos : undefined),
        removed: change.removed, modified: change.removed && lines[i+1]?.added,
      }))
    })
  },[from,to,name])
  if (!changes) return <p>差异较大，请并排查看两版原文。</p>
  if (!changes.length) return <p>两版内容相同</p>
  const sections = [...new Set(changes.map(c => c.title))]
  return <div className="flex min-w-0 flex-col gap-3">
    {sections.length > 1 && <Choice label="定位变化章节" options={[['all','全部章节'], ...sections.map((s,i) => [String(i),s])]} value={section} change={choose} />}
    {changes.filter(c => section === 'all' || c.title === sections[Number(section)]).map((c,i) =>
      <div key={i} className="flex min-w-0 flex-col gap-1">
        <div className="flex items-center gap-2">
          <Badge variant={c.removed ? 'destructive-light' : 'success-light'}>{c.removed ? '移除' : '新增'}</Badge>
          <span className="truncate text-xs text-muted-foreground">{c.title}{c.modified && ' · 修改'}</span>
        </div>
        <p className={'whitespace-pre-wrap wrap-anywhere ' + (c.removed ? 'text-muted-foreground line-through' : '')}>{c.value}</p>
      </div>)}
  </div>
}

function Review({ name, from, to, labels, view, change }: Controls & { name: string; from: string; to: string; labels: string[] }) {
  const index = view.index ?? '0'
  const items = useMemo(() => {
    if (from === to || Math.max(from.length,to.length) > 131072) return []
    try { return compareFigures(name,from,to) } catch { return [] }
  },[name,from,to])
  if (from === to) return <p>两版内容相同</p>
  return <Tabs value={view.tab ?? (items.length ? 'data' : 'text')} onValueChange={tab => change({...view,tab})} className="min-w-0 gap-3">
    <TabsList className="max-w-full overflow-x-auto">
      {!!items.length && <TabsTrigger value="data">数据变化</TabsTrigger>}
      <TabsTrigger value="text">文字差异</TabsTrigger>
      <TabsTrigger value="pair">并排查看</TabsTrigger>
    </TabsList>
    {!!items.length && <TabsContent value="data" className="flex min-w-0 flex-col gap-3">
      <Choice label="对比图表或表格" value={index} change={index => change({...view,index})} options={items.map((v,i) => {
        const f = (v.after ?? v.before)!
        return [String(i), (i+1) + ' · ' + f.kind + ' · ' + f.title + (v.changes.length ? '（' + v.changes.length + ' 项变化）' : '')]
      })} />
      <Changes key={index} labels={labels} item={items[Number(index)]} />
    </TabsContent>}
    <TabsContent value="text"><TextChanges from={from} to={to} name={name} /></TabsContent>
    <TabsContent value="pair" className={pair}>
      {[from,to].map((text,i) => <div key={i} className="flex min-w-0 flex-col gap-2">
        <h4 className="font-medium">{labels[i]}</h4><DocumentText name={name} text={text} />
      </div>)}
    </TabsContent>
  </Tabs>
}

function ReadPair({ urls, labels, name, text, ...controls }: Controls & { urls: string[]; labels: string[]; name: string; text: string }) {
  const [pair, set] = useState<string[]>()
  const [failed, fail] = useState(false)
  const [retry, refresh] = useState(0)
  const [from,to] = urls
  useEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    const read = async (url: string) => {
      const response = await workspaceRead(url,signal)
      if (!response.headers.get('content-type')?.startsWith('text/plain')) throw Error()
      return response.text()
    }
    fail(false)
    void Promise.all([read(from), to ? read(to) : text]).then(items => {
      if (!signal.aborted) set(items)
    }).catch(() => { if (!signal.aborted) fail(true) })
    return () => controller.abort()
  },[from,to,text,retry])
  if (failed) return <Alert variant="destructive"><AlertDescription>
    无法读取所选版本，请核对文件和访问权限。
    <Button type="button" variant="outline" size="sm" onClick={() => refresh(n => n+1)}>重试</Button>
  </AlertDescription></Alert>
  return pair ? <Review {...controls} name={name} from={pair[0]} to={pair[1]} labels={labels} /> : loading
}

export default function VersionDiff({ name, versions, previousUrl, text, view, change }: Controls & {
  name: string; versions?: Edition[]; previousUrl?: string; text: string
}) {
  const ids = view.ids ?? []
  const select = (ids: string[]) => change({ ids })
  const items = ids.map(id => versions?.find(v => v.id === id))
  if (items.some(v => !v)) return <p role="alert">版本已变化，请重新打开预览。</p>
  const options = versions?.map(v => [v.id,'第 ' + v.version + ' 版']) ?? []
  const urls = ids.length ? items.map(item => item!.previewUrl) : [previousUrl!]
  const labels = ids.length ? items.map(v => '第 ' + v!.version + ' 版') : ['上一版','当前版']
  return <section aria-label="版本变化" className="@container flex min-w-0 flex-col gap-3 text-sm">
    {ids.length > 0 && <div className="flex flex-wrap items-center gap-2">
      <Choice label="基准版本" options={options} value={ids[0]} change={id => select([id, id === ids[1] ? ids[0] : ids[1]])} />
      <ArrowRight aria-hidden className="size-4 text-muted-foreground" />
      <Choice label="对照版本" options={options} value={ids[1]} change={id => select([id === ids[0] ? ids[1] : ids[0], id])} />
      <Button type="button" variant="ghost" size="icon-sm" aria-label="交换版本" title="交换版本" onClick={() => select([ids[1],ids[0]])}><ArrowLeftRight /></Button>
    </div>}
    <ReadPair view={view} change={change} key={JSON.stringify(urls)} name={name} urls={urls} labels={labels} text={text} />
  </section>
}
