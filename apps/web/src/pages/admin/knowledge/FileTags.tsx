import { Label } from '@/components/ui/label'
import { useEffect, useRef, useState } from 'react'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { AlertDialog, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel } from '@/components/ui/alert-dialog'
import { DialogContent, AlertDialogContent } from '@/components/dialog-content'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { NameSearch } from './KnowledgeControls'
import { knowledgeRequest, type KnowledgeDocument, type KnowledgeTag } from './memberApi'
import { isAccessLostError, knowledgeErrorCode, knowledgeErrorMessage } from './memberFlow'

type Actions = { path: string; reload: () => void; lost: () => void; close: () => void }

export function FileTags({ path, docs, anchor, close, reload, lost }: Actions & { docs: KnowledgeDocument[]; anchor?: HTMLButtonElement }) {
  const trigger = useRef(anchor ?? null)
  const [tags, setTags] = useState<KnowledgeTag[]>()
  const [query, filter] = useState('')
  const [selected, select] = useState<string[]>(docs.length === 1 ? (docs[0]!.tags ?? []).map(t => t.id) : [])
  const [mode, changeMode] = useState(docs.length > 1 ? 'add' : 'replace')
  const [edit, setEdit] = useState<KnowledgeTag>()
  const [deleting, remove] = useState<KnowledgeTag>()
  const [name, setName] = useState('')
  const [error, fail] = useState('')
  const [busy, work] = useState(false)
  const [version, retry] = useState(0)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => {
    const c = controller.current = new AbortController()
    fail('')
    void knowledgeRequest<{ tags: KnowledgeTag[] }>(path + '/tags', 'GET', undefined, c.signal)
      .then(data => { if (!c.signal.aborted) setTags(data.tags) })
      .catch(e => {
        if (c.signal.aborted) return
        if (isAccessLostError(e)) lost()
        else fail(knowledgeErrorMessage(e, '标签加载失败'))
      })
    return () => c.abort()
  }, [version, path, lost])

  async function save(action: 'assign' | 'delete' | 'edit') {
    if (!controller.current) return
    const { signal } = controller.current
    work(true)
    fail('')
    try {
      if (action === 'assign') {
        await knowledgeRequest(path + '/tags', 'PUT', {
          documents: docs.map(d => ({ id: d.id, revision: d.tagRevision })), tags: selected, mode,
        }, signal)
        if (signal.aborted) return
        toast.success('已更新文件标签')
        reload()
        close()
        return
      }
      const current = action === 'delete' ? deleting : edit
      const { tag } = await knowledgeRequest<{ tag?: KnowledgeTag }>(path + '/tags', 'POST',
        { id: current?.id, previous: current?.name, name: action === 'delete' ? '' : name.trim() }, signal)
      if (signal.aborted) return
      if (tag && !current && docs.length && mode !== 'remove') select(old => [...old, tag.id])
      if (current && !tag) select(old => old.filter(id => id !== current.id))
      setName('')
      filter('')
      setEdit(undefined)
      retry(n => n + 1)
      reload()
    } catch (e) {
      if (signal.aborted) return
      if (isAccessLostError(e)) lost()
      else if (knowledgeErrorCode(e) === 'revision_conflict') {
        fail('标签重名、仍在使用或资料已变更，请关闭后重新选择。')
        reload()
      } else fail(knowledgeErrorMessage(e, '标签更新失败'))
    } finally {
      if (!signal.aborted) { work(false); remove(undefined) }
    }
  }
  const filtered = tags?.filter(tag => tag.name.toLowerCase().includes(query.toLowerCase().trim()))
  const fields = <>
      {docs.length > 1 && <ToggleGroup type="single" value={mode} onValueChange={value => value && changeMode(value)} disabled={busy}>
        <ToggleGroupItem value="add">追加</ToggleGroupItem>
        <ToggleGroupItem value="remove">移除</ToggleGroupItem>
        <ToggleGroupItem value="replace">全部替换</ToggleGroupItem>
      </ToggleGroup>}
      <NameSearch label="搜索标签" value={query} change={filter} />
      <div className="flex max-h-64 flex-col gap-1 overflow-auto">
        {!tags && !error && <Skeleton className="h-16" />}
        {filtered && !filtered.length && <p className="text-sm text-muted-foreground">{tags?.length ? '没有匹配的标签' : '暂无标签，可在下方新建'}</p>}
        {filtered?.map(tag => <div key={tag.id} className="flex min-w-0 items-center gap-2">
          {docs.length > 0 ? <Label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
            <Checkbox checked={selected.includes(tag.id)} disabled={busy} onCheckedChange={value =>
              select(value ? [...selected, tag.id] : selected.filter(id => id !== tag.id))} />
            <span className="truncate" title={tag.name}>{tag.name}</span>
          </Label> : <span className="min-w-0 flex-1 truncate text-sm" title={tag.name}>{tag.name}</span>}
          <Button variant="ghost" size="icon-sm" disabled={busy} aria-label={'重命名标签 ' + tag.name}
            onClick={() => { setEdit(tag); setName(tag.name) }}><Pencil /></Button>
          <Button variant="ghost" size="icon-sm" disabled={busy || tag.used} title={tag.used ? '请先移除文件上的标签' : '删除标签'}
            aria-label={'删除标签 ' + tag.name} onClick={() => remove(tag)}><Trash2 /></Button>
        </div>)}
      </div>
      {tags && <div className="flex gap-2">
        <Input placeholder={edit ? '新标签名称' : '新建标签'} aria-label="标签名称" value={name} maxLength={128}
          disabled={busy} onChange={e => setName(e.target.value)} />
        <Button variant="outline" disabled={busy || !name.trim() || tags.some(t => t.name === name.trim())}
          onClick={() => void save('edit')}>{edit ? '保存名称' : <><Plus />新建</>}</Button>
        {edit && <Button variant="ghost" disabled={busy} onClick={() => { setEdit(undefined); setName('') }}>取消</Button>}
      </div>}
      {error && <div role="alert" className="text-sm">{error}
        {!tags && <Button variant="link" onClick={() => retry(n => n + 1)}>重试</Button>}
      </div>}
      <div className="flex justify-end gap-2">
        <Button variant="outline" disabled={busy} onClick={close}>{docs.length ? '取消' : '完成'}</Button>
        {!!docs.length && <Button disabled={busy || !tags || !!edit || (!selected.length && (mode !== 'replace' || docs.length > 1))}
          onClick={() => void save('assign')}>保存标签</Button>}
      </div>
      {deleting && <AlertDialog open onOpenChange={o => { if (!o && !busy) remove(undefined) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除标签</AlertDialogTitle>
            <AlertDialogDescription className="wrap-anywhere">确定删除“{deleting.name}”吗？</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
            <Button disabled={busy} variant="destructive" onClick={() => void save('delete')}>确认删除</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>}
  </>
  if (anchor) return <Popover open modal onOpenChange={o => { if (!o && !busy && !deleting) close() }}>
    <PopoverAnchor virtualRef={trigger} />
    <PopoverContent aria-label="文件标签" className="max-h-(--radix-popover-content-available-height) w-80 overflow-auto"
      onCloseAutoFocus={e => { e.preventDefault(); anchor.focus() }}>
      {fields}
    </PopoverContent>
  </Popover>
  return <Dialog open onOpenChange={o => { if (!o && !busy) close() }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{!docs.length ? '管理标签' : docs.length === 1 ? '文件标签' : '批量打标'}</DialogTitle>
        <DialogDescription className="wrap-anywhere">{!docs.length ? '重命名会同步更新所有使用该标签的文档。'
          : docs.length === 1 ? docs[0]!.name : '已选择 ' + docs.length + ' 份文档'}</DialogDescription>
      </DialogHeader>
      {fields}
    </DialogContent>
  </Dialog>
}

export function RenameFolder({ path, from, count, close, reload, lost, renamed }: Actions & {
  from: string; count: number; renamed: (to: string) => void
}) {
  const prefix = from.slice(0, from.lastIndexOf('/') + 1)
  const [name, change] = useState(from.slice(prefix.length))
  const [busy, wait] = useState(false)
  const [error, fail] = useState('')
  const to = prefix + name.trim()
  async function save() {
    wait(true)
    try {
      await knowledgeRequest(path + '/folders', 'PUT', { from, to, count })
      renamed(to)
      close()
      reload()
    } catch (e) {
      if (isAccessLostError(e)) lost()
      else fail(knowledgeErrorCode(e) === 'revision_conflict' ? '目录已变化或目标名称已存在，请刷新后重试。' : knowledgeErrorMessage(e, '无法重命名文件夹'))
    } finally { wait(false) }
  }
  return <Dialog open onOpenChange={o => { if (!o && !busy) close() }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>重命名文件夹</DialogTitle>
        <DialogDescription className="wrap-anywhere">{from} · 包含 {count} 份文档</DialogDescription>
      </DialogHeader>
      <Input aria-label="文件夹名称" value={name} onChange={e => change(e.target.value)} disabled={busy} maxLength={240} />
      {error && <p role="alert">{error}</p>}
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={close}>取消</Button>
        <Button disabled={busy || !name.trim() || to === from || name.includes('/')} onClick={() => void save()}>保存名称</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
