import { useEffect, useState } from 'react'
import { Ellipsis, FilePlus2, FolderInput, FolderPlus, History, Pencil, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { AlertDialog, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel } from '@/components/ui/alert-dialog'
import { DialogContent, AlertDialogContent } from '@/components/dialog-content'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { ChatMarkdown } from '../digital-employee/chatMarkdown'
import { knowledgeRequest } from './memberApi'
import { isAccessLostError, knowledgeErrorMessage } from './memberFlow'

export type Page = {
  title: string; slug: string; content: string; type: string; sources: string[]; links: string[]; version: number; folder: string
}
const labels = {
  create: '新建页面', edit: '编辑页面', move: '移动页面', delete: '删除页面', history: '历史版本',
  folder: '新建文件夹', rename: '重命名或移动', removeFolder: '删除文件夹',
}
const types = { concept: '概念', entity: '实体', synthesis: '综合', comparison: '对比' }
type Revision = { version: number; title: string; date: string; content?: string }
type HistoryData = { revisions: Revision[]; total: number }
export type Operation = { action: keyof typeof labels; page?: Page; folder?: string; destination?: string }
export function WikiMenu({ folder, page, start }: { folder?: string; page?: Page; start: (value: Operation) => void }) {
  const actions = page ? (['edit', 'move', 'history', 'delete'] as const) : (['create', 'folder', 'rename', 'removeFolder'] as const)
  const icons = { create: FilePlus2, folder: FolderPlus, rename: Pencil, removeFolder: Trash2, edit: Pencil, move: FolderInput, history: History, delete: Trash2 }
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button variant="ghost" size="icon-sm" aria-label={page ? '页面管理' : folder + ' 文件夹管理'}><Ellipsis /></Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      {actions.map(action => {
        const Icon = icons[action]
        return <DropdownMenuItem key={action} onSelect={() => start({ action, page, folder })}><Icon />{labels[action]}</DropdownMenuItem>
      })}
    </DropdownMenuContent>
  </DropdownMenu>
}

export function WikiManager({ operation, folders, path, lost, close, done }: {
  operation: Operation; folders: string[]; path: string; lost: () => void; close: () => void; done: (slug?: string) => void
}) {
  const { action, page, folder = '', destination } = operation
  const rename = action === 'rename'
  const writing = action === 'edit' || action === 'create'
  const history = action === 'history'
  const [title, name] = useState(rename ? folder.split('/').at(-1)! : page?.title ?? '')
  const [content, write] = useState(page?.content ?? '')
  const [type, classify] = useState('concept')
  const [parent, move] = useState(destination ?? (rename ? folder.split('/').slice(0, -1).join('/') : page?.folder ?? folder))
  const [preview, toggle] = useState(false)
  const [busy, wait] = useState(false)
  const [error, fail] = useState('')
  const [batch, turn] = useState(1)
  const [list, show] = useState<HistoryData>()
  const [target, select] = useState<number>()
  const [confirm, ask] = useState(false)
  const endpoint = path + '/wiki/manage'
  const slug = page?.slug ?? type + '/' + title.trim().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '')
  const version = page?.version
  useEffect(() => {
    if (!history) return
    const c = new AbortController()
    fail('')
    show(undefined)
    void knowledgeRequest<HistoryData>(endpoint, 'POST', { action: 'history', slug, page: batch, target }, c.signal)
      .then(data => { if (!c.signal.aborted) show(data) })
      .catch(e => {
        if (c.signal.aborted) return
        if (isAccessLostError(e)) lost()
        else fail(knowledgeErrorMessage(e, '无法读取历史版本'))
      })
    return () => c.abort()
  }, [history, slug, batch, endpoint, target, lost])

  const save = async () => {
    if (busy) return
    const data = action === 'create' ? { action, title, content, slug, type, parent }
      : action === 'edit' ? { action, title, content, slug, version }
      : action === 'move' ? { action, slug, version, from: page?.folder, parent }
      : action === 'delete' ? { action, slug, version }
      : history ? { action: 'revert', slug, version, target }
      : action === 'removeFolder' ? { action, from: folder }
      : { action: 'folder', from: rename ? folder : '', name: title, parent }
    wait(true)
    fail('')
    try {
      const result = await knowledgeRequest<{ slug?: string }>(endpoint, 'POST', data)
      done(action === 'delete' ? '' : result.slug)
    } catch (e) {
      if (isAccessLostError(e)) lost()
      else fail(knowledgeErrorMessage(e, '保存失败，请核对页面和目录后重试'))
      wait(false)
    }
  }
  const problem = error && <p role="alert" className="text-sm">{error}</p>
  const deleting = action === 'delete' || action === 'removeFolder'
  if (deleting || confirm) return <AlertDialog open onOpenChange={o => { if (!o && !busy) confirm ? ask(false) : close() }}>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>{confirm ? '恢复历史版本' : labels[action]}</AlertDialogTitle>
        <AlertDialogDescription className="wrap-anywhere">
          {confirm ? '将“' + title + '”恢复到版本 ' + target + '，当前内容将保留在历史版本中。'
            : '确定删除“' + (page?.title ?? folder) + '”吗？' + (page ? '此操作无法撤销。' : '只能删除空文件夹。')}
        </AlertDialogDescription>
      </AlertDialogHeader>
      {problem}
      <AlertDialogFooter>
        <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
        <Button disabled={busy} variant={deleting ? 'destructive' : 'default'} onClick={save}>{confirm ? '确认恢复' : '确认删除'}</Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
  return <Dialog open onOpenChange={o => { if (!o && !busy) close() }}>
    <DialogContent className={writing || history ? 'sm:max-w-3xl' : undefined}>
      <DialogHeader>
        <DialogTitle>{labels[action]}</DialogTitle>
        <DialogDescription className="truncate">{page ? page.title + ' · 版本 ' + version : folder || 'Wiki 根目录'}</DialogDescription>
      </DialogHeader>
      <div className="-mx-1 flex max-h-[60dvh] min-w-0 flex-col gap-3 overflow-auto px-1 py-1">
        {history ? !list ? !error && '正在加载…' : target ? <>
          <Button size="sm" variant="outline" className="self-start" onClick={() => select(undefined)}>返回版本列表</Button>
          <h3 className="font-medium wrap-anywhere">{list.revisions[0]?.title} · 版本 {target}</h3>
          <div className="wrap-anywhere"><ChatMarkdown text={list.revisions[0]?.content ?? ''} /></div>
        </> : <>
          {!list.total && <p>暂无历史版本</p>}
          {list.revisions.map(r => <Button key={r.version} variant="ghost" className="justify-start" onClick={() => select(r.version)}>
            版本 {r.version}<span className="truncate">{r.title}</span><span className="ms-auto">{new Date(r.date).toLocaleDateString()}</span>
          </Button>)}
          {list.total > 20 && <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={batch === 1} onClick={() => turn(batch - 1)}>上一页</Button>
            <Button variant="outline" size="sm" disabled={batch * 20 >= list.total} onClick={() => turn(batch + 1)}>下一页</Button>
          </div>}
        </> : <>
          {action !== 'move' && <>
            <Label htmlFor="wiki-name">{writing ? '页面标题' : '文件夹名称'}</Label>
            <Input id="wiki-name" value={title} maxLength={writing ? 200 : 100} onChange={e => name(e.target.value)} />
          </>}
          <div className="flex min-w-0 flex-wrap gap-2">
            {action === 'create' && <Select value={type} onValueChange={classify}>
              <SelectTrigger aria-label="页面类型"><SelectValue /></SelectTrigger>
              <SelectContent>{Object.entries(types).map(([v, label]) => <SelectItem key={v} value={v}>{label}</SelectItem>)}</SelectContent>
            </Select>}
            {action !== 'edit' && <Select value={parent || '/'} onValueChange={v => move(v === '/' ? '' : v)}>
              <SelectTrigger className="min-w-0 max-w-full" aria-label="所在目录"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="/">根目录</SelectItem>
                {folders.filter(v => !rename || (v !== folder && !v.startsWith(folder + '/'))).map(v => <SelectItem key={v} value={v}>{v}</SelectItem>)}
              </SelectContent>
            </Select>}
          </div>
          {writing && <>
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="wiki-content">Markdown 正文</Label>
              <Button variant="ghost" size="sm" onClick={() => toggle(!preview)}>{preview ? '继续编辑' : '预览'}</Button>
            </div>
            {preview ? <div className="wrap-anywhere"><ChatMarkdown text={content} /></div>
              : <Textarea id="wiki-content" className="field-sizing-fixed" rows={10} maxLength={200000} value={content} onChange={e => write(e.target.value)} />}
          </>}
        </>}
      </div>
      {problem}
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={close}>{history ? '关闭' : '取消'}</Button>
        {history ? target && list?.revisions[0]?.content !== undefined && <Button onClick={() => ask(true)}>恢复此版本</Button>
          : <Button disabled={busy || !title.trim() || (writing && !content.trim()) || (action === 'move' && parent === page?.folder)}
            onClick={save}>{action === 'create' ? '发布' : '保存'}</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
