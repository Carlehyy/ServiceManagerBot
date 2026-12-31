import { useEffect, useRef, useState } from 'react'
import { Trash2 } from 'lucide-react'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { RequiredMark } from '@/components/required-mark'
import { Alert, AlertDescription } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogMedia, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { requestId } from '@/lib/request-id'
import { accepted, encodeFile } from './AssistantFiles'
import { child, folderCommand, folderError, folderRequest, leaf, target, textFile,
  type FolderAction, type FolderEntry, type FolderSession } from './folder'

const titles = {
  mkdir: '新建目录', create: '新建文本', upload: '上传到个人目录', saveAs: '另存到个人目录',
  edit: '编辑文本', move: '移动', copy: '复制', rename: '重命名', trash: '移入回收站',
  restore: '还原', revert: '恢复此版本',
}

function initialName(action: FolderAction) {
  switch (action.op) {
    case 'saveAs': return child(action.path, action.source.name)
    case 'move': case 'copy': return action.item.path
    case 'rename': return leaf(action.item.path)
    default: return ''
  }
}

type Props = {
  session: FolderSession; action: FolderAction; busy: boolean
  close: () => void; saved: (entry: FolderEntry, conflict: boolean) => void
}

export function FolderDialog({ session, action, busy, close, saved }: Props) {
  const { op } = action
  const [name, setName] = useState(() => initialName(action))
  const [text, setText] = useState('')
  const [files, setFiles] = useState<{ file: File; id: string }[]>([])
  const [uploaded, setUploaded] = useState(0)
  const [attempt, retry] = useState(0)
  const [loading, setLoading] = useState(op === 'edit')
  const [error, fail] = useState('')
  const [pending, setPending] = useState(false)
  const active = useRef<AbortController | null>(null)
  const last = useRef<{ id: string; name: string; text: string }>(undefined)
  const { username, readOnly } = session
  const locked = busy || readOnly || pending
  const relative = op === 'move' || op === 'copy' || op === 'saveAs'
  const path = 'item' in action ? action.item.path : action.path
  const title = titles[op]
  useEffect(() => () => active.current?.abort(), [])
  useEffect(() => {
    if (action.op !== 'edit') return
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    fail('')
    void folderRequest({ username, readOnly }, { op: 'read', ...target(action.item) }, signal)
      .then(response => {
        if (signal.aborted) return
        if (response.text === undefined) throw Error()
        setText(response.text)
        setLoading(false)
      })
      .catch(e => { if (!signal.aborted) fail(folderError(e)) })
    return () => controller.abort()
  }, [action, attempt, username, readOnly])

  async function save() {
    if (locked || loading || active.current) return
    if (op === 'upload' && !files.length) return fail('请先选择文件')
    if (op === 'upload' && (files.length > 5 || files.reduce((total, it) => total + it.file.size, 0) > 8 * 1024 * 1024))
      return fail('每次最多上传 5 份文件，合计不能超过 8 MiB')
    if ((op === 'rename' || op === 'mkdir' || op === 'create') && /[/\\]/u.test(name))
      return fail('请填写名称，不要包含目录分隔符')
    if (op === 'create' && !textFile(name)) return fail('请输入带扩展名的文本文件名')
    if ((op === 'edit' || op === 'create') && new TextEncoder().encode(text).length > 65536)
      return fail('文本不能超过 64 KiB')
    const controller = new AbortController()
    const { signal } = controller
    active.current = controller
    setPending(true)
    fail('')
    try {
      // Reuse the original request on retry, even if the connection broke after commit.
      if (!last.current || last.current.name !== name || last.current.text !== text)
        last.current = { id: requestId(), name, text }
      const count = op === 'upload' ? files.length : 1
      for (let index = uploaded; index < count; index++) {
        const item = files[index]
        const call = item ? folderCommand(action, item.id, item.file.name, await encodeFile(item.file))
          : folderCommand(action, last.current.id, name, text)
        signal.throwIfAborted()
        const response = await folderRequest(session, call, signal)
        if (signal.aborted) return
        if (!response.entry) throw Error()
        if (index + 1 === count) saved(response.entry, !!response.conflict)
        else setUploaded(index + 1)
      }
    } catch (error) {
      if (!signal.aborted) fail(folderError(error))
    } finally {
      active.current = null
      if (!signal.aborted) setPending(false)
    }
  }

  const failure = error && <Alert variant="destructive" role="alert">
    <AlertDescription>{error}</AlertDescription>
    {loading && <Button type="button" size="sm" variant="outline" onClick={() => retry(value => value + 1)}>重试</Button>}
  </Alert>
  const onOpenChange = (open: boolean) => { if (!open && !pending) close() }
  if (action.op === 'trash') return <AlertDialog open onOpenChange={onOpenChange}>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 aria-hidden /></AlertDialogMedia>
        <AlertDialogTitle>移入回收站？</AlertDialogTitle>
        <AlertDialogDescription className="wrap-anywhere">
          {path}（{action.item.directory ? '目录及其中 ' + action.item.size + ' 项' : '1 个文件'}）将从个人目录移除，可在回收站还原。
        </AlertDialogDescription>
      </AlertDialogHeader>
      {failure}
      <AlertDialogFooter>
        <AlertDialogCancel variant="ghost" disabled={pending}>取消</AlertDialogCancel>
        <AlertDialogAction variant="destructive" disabled={locked} onClick={e => { e.preventDefault(); void save() }}>
          {pending && <Spinner data-icon="inline-start" />}移入回收站
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>

  return <Dialog open onOpenChange={onOpenChange}>
    <DialogContent showCloseButton={!pending}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="wrap-anywhere">
          {op === 'saveAs' ? '副本将以普通文件保存在服务器个人目录，原件与副本独立，后续修改互不影响。'
            : '个人目录' + (path ? ' / ' + path : '')}
        </DialogDescription>
      </DialogHeader>
      <form className="flex min-w-0 flex-col gap-4" onSubmit={e => { e.preventDefault(); void save() }}>
        {loading && !error && <Skeleton className="h-32" role="status" aria-label="正在读取原文" />}
        {(relative || op === 'mkdir' || op === 'create' || op === 'rename') && <Field>
          <FieldLabel htmlFor="folder-name">{relative ? '保存路径' : '名称'}<RequiredMark /></FieldLabel>
          <Input id="folder-name" autoFocus required disabled={locked} value={name}
            placeholder={relative ? '工单/月报.csv' : op === 'create' ? '月报.md' : undefined}
            onChange={e => { setName(e.target.value); fail('') }} />
          {relative ? <FieldDescription>从个人目录开始填写，包含新名称。目标目录需已存在，同名项不会覆盖。</FieldDescription>
            : op === 'create' && <FieldDescription>支持 TXT、CSV、TSV、JSON 和 MD，最多 64 KiB。</FieldDescription>}
        </Field>}
        {op === 'upload' && <Field>
          <FieldLabel htmlFor="folder-upload">选择文件<RequiredMark /></FieldLabel>
          <Input id="folder-upload" type="file" multiple required accept={accepted} disabled={locked}
            onChange={e => {
              setFiles(Array.from(e.target.files ?? [], file => ({ file, id: requestId() })))
              setUploaded(0)
              fail('')
            }} />
          <FieldDescription>普通文件保存在服务器个人目录。每批最多 5 份，共 8 MiB，单份文本最多 64 KiB。</FieldDescription>
          {uploaded > 0 && <span role="status" className="text-sm wrap-anywhere">已上传 {uploaded} 份，下一份为 {files[uploaded]?.file.name}</span>}
        </Field>}
        {!loading && (op === 'create' || op === 'edit') && <Field>
          <FieldLabel htmlFor="folder-body">正文</FieldLabel>
          <Textarea id="folder-body" className="min-h-36" value={text} disabled={locked}
            onChange={e => { setText(e.target.value); fail('') }} />
          {op === 'edit' && <FieldDescription>保存后可在历史版本中恢复原文。</FieldDescription>}
        </Field>}
        {action.op === 'revert' && <p className="text-sm">
          将恢复 {new Date(action.previous.modified).toLocaleString()} 的内容，当前版本会保留在历史中。
        </p>}
        {failure}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={pending} onClick={close}>取消</Button>
          <Button type="submit" disabled={locked || loading}>
            {pending && <Spinner data-icon="inline-start" />}{op === 'upload' ? '上传' : op === 'revert' ? '确认恢复' : op === 'restore' ? '确认还原' : '保存'}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
