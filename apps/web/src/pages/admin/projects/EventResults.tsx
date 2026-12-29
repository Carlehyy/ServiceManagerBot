import { useEffect, useMemo, useState } from 'react'
import { diffChars } from 'diff'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { Checkbox } from '@/components/ui/checkbox'
import { copyText } from '@/lib/clipboard'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Field, FieldLabel } from '@/components/ui/field'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { root } from './model'
import { projectRequest } from './request'

type Version = { op: string; version: number; body: string; evidence?:string; sharedEvidence?:number | null; created: number; adopted: boolean; sharedVersion?: number }
type Results = { revision: string; total: number; page: number; items: Version[]; writable: boolean }

export function Comparison({ before, after }: { before: string; after: string }) {
  const changes = useMemo(() => diffChars(before, after, { maxEditLength: 1000 }), [before, after])
  if (before === after) return <p>两个版本内容相同</p>
  if (!changes)
    return (
      <div className="flex flex-col gap-2">
        <p>改动较多，按原文显示两个版本。</p>
        <p className="whitespace-pre-wrap">原文 · {before}</p>
        <p className="whitespace-pre-wrap">所选版 · {after}</p>
      </div>
    )
  return (
    <div className="flex flex-col gap-2">
      <p className="text-muted-foreground">删除线表示移除，下划线表示新增。</p>
      <p className="whitespace-pre-wrap">
        {changes.map((c, i) =>
          c.added ? (
            <ins key={i} className="bg-accent font-medium">
              {c.value}
            </ins>
          ) : c.removed ? (
            <del key={i} className="text-muted-foreground">
              {c.value}
            </del>
          ) : (
            c.value
          ),
        )}
      </p>
    </div>
  )
}

export function EventResults({
  task,
  project,
  onAdopt,
  onAvailable,
  change,
}: {
  task: string
  project: string
  onAdopt: () => void
  onAvailable?: (id:string)=>void
  change: number
}) {
  const path = root + '/tasks/' + task + '/event-results'
  const [data, setData] = useState<Results>()
  const [retry, setRetry] = useState(0)
  const [page, setPage] = useState(1)
  const [selection, select] = useState('')
  const [baseline, compare] = useState('')
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [attach, setAttach] = useState(false)
  const [preview, setPreview] = useState(false)
  useEffect(() => {
    const c = new AbortController()
    setLoading(true)
    setError('')
    setPreview(false)
    api<Results>('GET', path + '?page=' + page, undefined, { signal: c.signal }).then(
      (next) => {
        if (c.signal.aborted) return
        onAvailable?.(next.total ? task : '')
        setData((prev) =>
          page > 1 && prev?.revision === next.revision
            ? { ...next, items: [...prev.items.slice(0, (page - 1) * 20), ...next.items] }
            : next,
        )
        setLoading(false)
      },
      () => {
        if (!c.signal.aborted) {
          setError('成果读取失败，请刷新后重试')
          setLoading(false)
          onAvailable?.('')
          setData(undefined)
        }
      },
    )
    return () => c.abort()
  }, [path, page, retry, change, task, onAvailable])
  useEffect(() => {
    if (page > 1 && data?.page === page && data.items.length <= 20) setPage(1)
  }, [data, page])
  const items = data?.items ?? []
  const current = items.find((v) => v.op === selection) ?? items[0]
  const evidence = current?.evidence
  const include = !!evidence && (current?.sharedEvidence == null ? attach : !!current.sharedEvidence)
  const prior = items.find((v) => v.op === baseline && v !== current)
  const refresh = () => {
    setPage(1)
    setRetry((v) => v + 1)
  }
  async function adopt() {
    if (!current || busy || !data) return
    setBusy(true)
    try {
      await projectRequest('POST', path, { op: current.op, includeEvidence:include, revision: data.revision })
      toast.success('已采纳到任务资料，进度未改变')
      setPreview(false)
      setPage(1)
      onAdopt()
    } catch (e) {
      setPreview(false)
      setError(e instanceof ApiError && e.status === 409 ? '成果、任务或项目已变化，请刷新后重新选择' : '采纳失败，请刷新后重试')
    } finally {
      setBusy(false)
    }
  }
  if (!data && loading) return <Skeleton className="h-8" aria-label="正在读取事件成果" />
  if (!current && !error) return null
  function picker(label: string, value: string, update: (v: string) => void, skip?: string) {
    return (
      <Field className="min-w-0 flex-1">
        <FieldLabel>{label}</FieldLabel>
        <Select
          value={value}
          onValueChange={(v) => {
            update(v)
            setAttach(false)
            setPreview(false)
          }}
          disabled={busy || loading}
        >
          <SelectTrigger aria-label={label} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {skip && <SelectItem value="none">仅看所选版本</SelectItem>}
            {items
              .filter((v) => v.op !== skip)
              .map((v) => (
                <SelectItem key={v.op} value={v.op}>
                  V{v.version} · {new Date(v.created).toLocaleString('zh-CN')}
                  {v.adopted ? ' · 已采纳' : ''}
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
      </Field>
    )
  }
  return (
    <Frame spacing="sm" className="min-w-0">
      <FrameHeader className="flex flex-wrap items-center justify-between gap-2">
        <FrameTitle>助手已交稿 · 事件成果 · {data?.total ?? '—'} 版</FrameTitle>
        <Button size="sm" variant="ghost" disabled={busy || loading} onClick={refresh}>
          {error ? '重试' : '刷新成果'}
        </Button>
      </FrameHeader>
      <FramePanel className="flex min-w-0 flex-col gap-3 wrap-anywhere">
        {error && <p role="alert">{error}</p>}
        {current && data && (
          <>
            {picker('选择成果', current.op, select)}
            {items.length > 1 && picker('对比版本', prior?.op ?? 'none', compare, current.op)}
            {items.length < data.total && (
              <Button size="sm" variant="ghost" disabled={busy || loading} onClick={() => setPage((p) => p + 1)}>
                加载更早版本
              </Button>
            )}
            {current.adopted ? (
              <Badge variant="success-light">已采纳 · 资料 v{current.sharedVersion}</Badge>
            ) : (
              <p className="text-muted-foreground">{current.sharedVersion ? '曾作为项目资料共享' : '未采纳的草稿仅本人可见'}</p>
            )}
            {!preview && <Button type="button" size="sm" className="self-start" variant="outline" onClick={async()=> {
              if(await copyText(current.body))toast.success('已复制正文')
              else toast.error('请选中正文手动复制')
            }}>复制正文</Button>}
            {prior && !preview ? (
              <Comparison before={prior.body} after={current.body} />
            ) : (
              <p className="whitespace-pre-wrap">{current.body}{preview && include ? '\n\n依据：'+evidence : ''}</p>
            )}
            {!preview && evidence && <p className="whitespace-pre-wrap text-muted-foreground">依据　{evidence}</p>}
            {!current.adopted &&
              data.writable &&
              !error &&
              (preview ? (
                <>
                  {evidence && current.sharedEvidence==null && <Field orientation="horizontal">
                    <Checkbox id="include-result-evidence" checked={attach} disabled={busy} onCheckedChange={v=>setAttach(v===true)}/>
                    <FieldLabel htmlFor="include-result-evidence">一并共享依据</FieldLabel>
                  </Field>}
                  <p>
                    将上方 V{current.version} {include?'正文及依据':evidence?'正文':'全文'}作为「事件成果.txt」加入「{project}
                    」的任务资料。项目成员可查看，旧资料版本会保留。任务进度不变。
                  </p>
                  <div className="flex flex-wrap justify-end gap-2">
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setAttach(false); setPreview(false) }}>
                      取消
                    </Button>
                    <Button size="sm" disabled={busy || loading} onClick={() => void adopt()}>
                      确认采纳到任务资料
                    </Button>
                  </div>
                </>
              ) : (
                <Button variant="outline" size="sm" disabled={loading || busy} onClick={() => {setAttach(false);setPreview(true)}}>
                  预览采纳 V{current.version}
                </Button>
              ))}
          </>
        )}
      </FramePanel>
    </Frame>
  )
}
