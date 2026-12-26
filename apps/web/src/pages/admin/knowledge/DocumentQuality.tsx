import { useState } from 'react'
import { ChevronDown, ChevronUp, Pencil, Plus, RotateCw, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Alert, AlertDescription } from '@/components/reui/alert'
import { knowledgeRequest, type KnowledgeDocument } from './memberApi'
import { isAccessLostError, knowledgeErrorCode, knowledgeErrorMessage } from './memberFlow'

type Props = { doc: KnowledgeDocument; endpoint: string; lost: () => void; refresh: () => void }
const actions = {
  metadata: ['编辑元数据', '最多 20 个字段。修改可能触发摘要重算并覆盖手动摘要。', '保存元数据', '元数据已保存'],
  summary: ['编辑摘要', '摘要用于检索和快速阅读。清空并保存会移除现有摘要。', '保存摘要', '摘要已保存'],
  regenerate: ['重新生成摘要', '根据正文生成新摘要，成功后会替换现有摘要，包括手动修订的内容。', '确认生成', '已提交摘要生成请求'],
  cancel: ['取消解析', '停止本次处理，文档可能暂时无法检索。原文件保留，稍后可以重建知识。', '确认取消解析', '已请求取消解析'],
}
type Action = keyof typeof actions
const types = { string: '文本', number: '数字', boolean: '布尔', null: '空值' }
type Row = { id: number; key: string; text: string; type: keyof typeof types }
const empty = (id: number): Row => ({ id, key: '', text: '', type: 'string' })
const bytes = (s: string) => new TextEncoder().encode(s).length

function fields(doc: KnowledgeDocument): Row[] {
  const rows = Object.entries(doc.meta ?? {}).map(([key, v], id) => ({
    key, text: v === null ? '' : String(v), type: (v === null ? 'null' : typeof v) as Row['type'], id,
  }))
  return rows.length ? rows : [empty(0)]
}
function validate(rows: Row[]) {
  const keys = new Set<string>()
  for (const row of rows) {
    const { key, type, text } = row
    if (!key.trim()) return '请填写字段名，或删除空行。'
    if (key.trim() !== key || /[\p{Cc}\p{Cs}]/u.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) return '请更换字段名，避免首尾空格、控制字符或保留字。'
    if (keys.has(key)) return '字段名重复，请使用不同的名称。'
    keys.add(key)
    if (bytes(key) > 64 || bytes(text) > 1000) return '字段名最多 64 字节，值最多 1000 字节。一个汉字通常占 3 字节。'
    if (type === 'number' && (!/^-?\d+(\.\d+)?$/.test(text) || Math.abs(Number(text)) > Number.MAX_SAFE_INTEGER || (text.replace(/^-?0*|0+$/g, '').replace('.', '').length > 15 && !Number.isSafeInteger(Number(text)))))
      return '请输入有效数字。长编号或带前导零的编号请用文本保存。'
  }
  return ''
}

function QualityEditor({ doc, endpoint, lost, refresh, close, action }: Props & { action: Action; close: () => void }) {
  const [original] = useState(doc)
  const [summary, setSummary] = useState(doc.issue === 'summary' ? '' : doc.summary ?? '')
  const [rows, setRows] = useState(() => fields(doc))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const stale = conflict || original.qualityRevision !== doc.qualityRevision
  const [title, description, submit, success] = actions[action]
  const problem = action === 'metadata' ? validate(rows) : action === 'summary' && summary.length > 4000 ? '摘要不能超过 4000 字。' : ''
  const value = action === 'summary' ? summary.trim() : action === 'metadata' ? Object.fromEntries(rows.map(r =>
    [r.key, r.type === 'boolean' ? r.text === 'true' : r.type === 'number' ? Number(r.text) : r.type === 'null' ? null : r.text])) : undefined
  const unchanged = action === 'metadata' ? JSON.stringify(original.meta ?? {}) === JSON.stringify(value)
    : action === 'summary' && (original.issue ? !value : (original.summary ?? '') === value)
  const update = (id: number, patch: Partial<Row>) => setRows(rows.map(row => row.id === id ? { ...row, ...patch } : row))
  async function save() {
    if (busy || stale || problem || unchanged) return
    setBusy(true)
    setError('')
    try {
      await knowledgeRequest(endpoint + '/quality', 'PUT', { action, revision: original.qualityRevision, value })
      toast.success(success)
      close()
      refresh()
    } catch (e) {
      if (isAccessLostError(e)) return lost()
      if (knowledgeErrorCode(e) === 'revision_conflict') {
        setConflict(true)
        refresh()
      } else setError(knowledgeErrorMessage(e, '操作结果未确认，请先刷新文档核对。', '网络中断，请先刷新文档核对操作结果。'))
    } finally { setBusy(false) }
  }
  return <Dialog open onOpenChange={open => { if (!open && !busy) close() }}>
    <DialogContent className="grid-cols-[minmax(0,1fr)] sm:max-w-2xl" onInteractOutside={e => e.preventDefault()}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="wrap-anywhere">{original.name} · {description}</DialogDescription>
      </DialogHeader>
      {action === 'summary' && <div className="flex flex-col gap-2">
        <Textarea aria-label="文档摘要" rows={8} disabled={busy} value={summary} onChange={e => setSummary(e.target.value)} />
        <span className="text-end text-xs text-muted-foreground">{summary.length} / 4000</span>
      </div>}
      {action === 'metadata' && <div className="flex max-h-[50dvh] flex-col gap-3 overflow-auto p-1">
        {rows.map((row, i) => <div key={row.id} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-start gap-2 sm:grid-cols-[minmax(0,2fr)_auto_minmax(0,3fr)_auto]">
          <Input aria-label={'字段名 ' + (i + 1)} placeholder="字段名" disabled={busy} value={row.key} onChange={e => update(row.id, { key: e.target.value })} />
          <Select disabled={busy} value={row.type} onValueChange={v => update(row.id, { type: v as Row['type'], text: v === 'boolean' ? 'true' : v === 'null' ? '' : row.text })}>
            <SelectTrigger aria-label={'类型 ' + (i + 1)}><SelectValue /></SelectTrigger>
            <SelectContent>{Object.entries(types).map(([v, label]) => <SelectItem key={v} value={v}>{label}</SelectItem>)}</SelectContent>
          </Select>
          <div className="col-span-full row-start-2 min-w-0 sm:col-span-1 sm:row-start-auto">
            {row.type === 'boolean' ? <Select disabled={busy} value={row.text} onValueChange={text => update(row.id, { text })}>
              <SelectTrigger aria-label={'字段值 ' + (i + 1)}><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="true">是</SelectItem><SelectItem value="false">否</SelectItem></SelectContent>
            </Select> : <Textarea rows={1} aria-label={'字段值 ' + (i + 1)} placeholder={row.type === 'null' ? '空值' : '字段值'}
              disabled={busy || row.type === 'null'} value={row.text} onChange={e => update(row.id, { text: e.target.value })} />}
          </div>
          <Button size="icon-sm" variant="ghost" aria-label={'删除字段 ' + (i + 1)} disabled={busy} onClick={() => setRows(rows.filter(r => r.id !== row.id))}><Trash2 /></Button>
        </div>)}
        {!rows.length && <p className="text-sm text-muted-foreground">保存后将清除所有自定义元数据。</p>}
        <div><Button variant="outline" size="sm" disabled={busy || rows.length >= 20} onClick={() => setRows([...rows, empty((rows.at(-1)?.id ?? 0) + 1)])}><Plus />添加字段</Button></div>
      </div>}
      {(error || stale || problem) && <Alert variant={error ? 'destructive' : 'warning'}><AlertDescription>
        {stale ? action === 'cancel' || action === 'regenerate'
          ? '处理状态已变化，本次操作未提交。请返回文档核对最新状态后再操作。'
          : '文档已发生变化。请复制需要保留的内容，关闭后重新打开并核对最新版本。' : error || problem}
      </AlertDescription></Alert>}
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={close}>返回</Button>
        <Button variant={action === 'cancel' ? 'destructive' : 'default'} onClick={save} disabled={busy || stale || !!problem || unchanged}>{busy ? '正在提交…' : submit}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

export function DocumentQuality({ metadata = false, ...props }: Props & { metadata?: boolean }) {
  const { doc } = props
  const [action, edit] = useState<Action>()
  const [expanded, expand] = useState(false)
  const writable = doc.qualityRevision && doc.status === 'completed' && !doc.summaryBusy
  const long = doc.summary && (doc.summary.length > 80 || doc.summary.split('\n').length > 3)
  return <>
    {!metadata && doc.qualityRevision && ['pending', 'processing', 'finalizing'].includes(doc.status) &&
      <div><Button variant="outline" size="sm" onClick={() => edit('cancel')}>取消解析</Button></div>}
    {metadata && (doc.meta || writable || doc.invalidMeta) && <section className="flex flex-col gap-2 border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">自定义元数据</h3>
        {writable && !doc.invalidMeta && <Button size="sm" variant="ghost" onClick={() => edit('metadata')}><Pencil />编辑元数据</Button>}
      </div>
      {doc.invalidMeta ? <p className="text-sm text-muted-foreground">存在无法安全编辑的字段，请联系管理员核对。</p>
        : doc.meta ? <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2 text-sm wrap-anywhere">
          {Object.entries(doc.meta).map(([key, v]) => <div key={key} className="contents"><dt className="text-muted-foreground">{key}</dt>
            <dd className="whitespace-pre-wrap">{v === null ? '空值' : typeof v === 'boolean' ? (v ? '是' : '否') : String(v) || '空文本'}</dd></div>)}
        </dl> : <p className="text-sm text-muted-foreground">可添加项目编号、业务线等检索字段。</p>}
    </section>}
    {!metadata && (doc.summary || writable) && <section className="flex flex-col gap-2 border-t pt-4">
      <div className="flex flex-wrap items-center gap-1">
        <h3 className="me-auto font-semibold">{doc.summary && (doc.summaryBusy || doc.issue === 'summary') ? '参考文本（未更新）' : '文档摘要'}</h3>
        {writable && <>
          <Button size="sm" variant="ghost" onClick={() => edit('summary')}><Pencil />编辑摘要</Button>
          <Button size="sm" variant="ghost" onClick={() => edit('regenerate')}><RotateCw />{doc.issue === 'summary' ? '重试摘要' : doc.summary ? '重新生成' : '生成摘要'}</Button>
        </>}
        {long && <Button size="icon-sm" variant="ghost" aria-expanded={expanded} aria-label={expanded ? '收起摘要' : '展开摘要'}
          onClick={() => expand(!expanded)}>{expanded ? <ChevronUp /> : <ChevronDown />}</Button>}
      </div>
      {doc.summary && <p className={'whitespace-pre-wrap text-sm leading-relaxed wrap-anywhere ' + (expanded || !long ? '' : 'line-clamp-3')}>{doc.summary}</p>}
    </section>}
    {action && <QualityEditor {...props} action={action} close={() => edit(undefined)} />}
  </>
}
