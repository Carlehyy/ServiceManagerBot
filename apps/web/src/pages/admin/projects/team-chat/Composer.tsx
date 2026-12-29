import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { ChatDrafts, Draft } from '@/lib/team-chat-drafts'
import type { SharedWork } from './conversation'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { ClipboardList, Paperclip, Plus, Send, X } from 'lucide-react'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupTextarea } from '@/components/ui/input-group'
import { FileType, getFileType } from '@/components/reui/file-type'
import { formatBytes, useFileUpload, type FileWithPreview } from '@/hooks/use-file-upload'
import { chatFileBytes, chatFileCount, chatRequest, messageLimit } from '@/lib/team-chat'
import { requestId } from '@/lib/request-id'
import { ChatError } from './Contacts'

function encode(file: File) {
  return new Promise<{ name: string; data: string }>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = reject
    reader.onload = () => resolve({ name: file.name, data: String(reader.result).split(',')[1] })
    reader.readAsDataURL(file)
  })
}

export function Composer({ viewer, peer, name, sent, children, drafts, draft, work, choose }: {
  drafts: ChatDrafts
  draft?: Draft
  work: SharedWork
  choose: () => void
  name: string
  viewer: string
  peer: string
  sent: (id: number) => void
  children: ReactNode
}) {
  const input = useRef<HTMLTextAreaElement>(null)
  const text = draft?.text ?? ''
  const task = draft?.task ? work.tasks.get(draft.task) : undefined
  const initial = useRef(draft?.files)
  const mounted = useRef(false)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const [warning, setWarning] = useState('')
  const previews = useRef<FileWithPreview[]>([])
  const [{ files, isDragging }, upload] = useFileUpload({
    multiple: true,
    onFilesChange: next => {
      previews.current = next
      if (mounted.current) patch({ files: next.map(item => item.file as File) })
    },
  })
  useEffect(() => {
    mounted.current = true
    if (initial.current?.length) upload.addFiles(initial.current)
    return () => {
      mounted.current = false
      for (const item of previews.current) if (item.preview) URL.revokeObjectURL(item.preview)
    }
  }, [])
  useEffect(() => {
    if (draft?.reply || draft?.task) input.current?.focus({ preventScroll: true })
  }, [draft?.reply, draft?.task])
  const ready = (!draft?.task || !!task) && (!!text.trim() || files.length > 0 || !!task)
  function patch(changes: Partial<Draft>) {
    drafts.write(peer, { text: '', ...drafts.read().get(peer), ...changes, name, clientId: undefined })
    setWarning('')
    setFailed(false)
  }

  function add(batch: FileList) {
    if (!batch.length || pending) return
    const next = Array.from(batch)
    const all = [...files.map(item => item.file), ...next]
    if (all.length > chatFileCount) return setWarning('每条消息最多添加 9 个附件')
    if (all.some(f => !f.size)) return setWarning('无法发送空文件，请重新选择')
    if (all.some(f => !f.name.trim() || f.name.length > 180 || /[/\\\p{Cc}\p{Cs}]/u.test(f.name) || /^\.{1,2}$/.test(f.name.trim())))
      return setWarning('请使用不超过 180 个字符的有效文件名')
    if (all.reduce((sum, f) => sum + f.size, 0) > chatFileBytes) return setWarning('附件合计不能超过 8 MB')
    if (next.some(f => files.some(item => item.file.name === f.name && item.file.size === f.size)))
      return setWarning('已有同名且大小相同的附件，请先移除或重命名')
    upload.addFiles(next)
    input.current?.focus()
  }

  async function submit(event?: FormEvent) {
    event?.preventDefault()
    if (!ready || pending) return
    setPending(true)
    setFailed(false)
    setWarning('')
    try {
      // 响应丢失后使用同一请求编号，编辑正文或更换附件才算新消息。
      const clientId = draft?.clientId ?? requestId()
      drafts.write(peer, { text, ...draft, clientId })
      const attachments = await Promise.all(files.map(item => encode(item.file as File)))
      const { id } = await chatRequest<{ id: number }>('send', viewer, { peer, clientId, text, files: attachments, reply: draft?.reply?.id, task: draft?.task })
      if (drafts.read().get(peer)?.clientId === clientId) {
        if (mounted.current) upload.clearFiles()
        drafts.write(peer)
      }
      if (mounted.current) sent(id)
    } catch {
      setFailed(true)
    } finally {
      setPending(false)
      input.current?.focus()
    }
  }

  // Bound the draft and attachments by the conversation's actual height, including when a reminder is open.
  return <form className="no-scrollbar! -m-1 flex min-h-0 flex-1 flex-col overflow-y-auto p-1 [container-type:size]" onSubmit={submit}
    onDragEnter={event => { if (event.dataTransfer.types.includes('Files')) upload.handleDragEnter(event) }}
    onDragOver={upload.handleDragOver} onDragLeave={upload.handleDragLeave}
    onDrop={event => {
      event.preventDefault()
      upload.handleDragLeave(event)
      add(event.dataTransfer.files)
    }}
    onPaste={event => {
      if (!event.clipboardData.files.length) return
      event.preventDefault()
      add(event.clipboardData.files)
    }}>
    {children}
    <div className="flex shrink-0 flex-col gap-2 border-t pt-3">
      <Input {...upload.getInputProps()} className="hidden" aria-label="选择附件" disabled={pending}
        onChange={event => {
          if (event.target.files) add(event.target.files)
          event.target.value = ''
        }} />
      <div className="no-scrollbar! flex max-h-[clamp(3rem,25cqh,10rem)] flex-col gap-2 overflow-y-auto overscroll-contain empty:hidden">
        {draft?.reply && <div className="flex items-center gap-2 border-s-2 ps-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">回复 {draft.reply.mine ? '我' : peer} · {draft.reply.text}</span>
          <Button type="button" size="icon-xs" variant="ghost" aria-label="取消引用" disabled={pending}
            onClick={() => patch({ reply: undefined })}><X /></Button>
        </div>}
        {draft?.task && <div className="flex items-center gap-2 text-sm">
          <ClipboardList className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{task ? task.project.name + ' · ' + task.title : '关联任务不可用，请移除后重选'}</span>
          <Button type="button" size="icon-xs" variant="ghost" aria-label="移除关联任务" disabled={pending}
            onClick={() => patch({ task: undefined })}><X /></Button>
        </div>}
        {failed && <ChatError title="消息发送失败" retry={() => void submit()} />}
        {warning && <p className="text-xs text-destructive" role="alert">{warning}</p>}
        {files.length > 0 && <p className="text-xs text-muted-foreground">附件仅暂存在本页，刷新或关闭前请先发送。</p>}
        {files.length > 0 && <div className="flex flex-wrap gap-2 p-1" aria-label="待发送附件">
          {files.map(({ file, id, preview }) => <div className="flex min-w-0 max-w-full items-center gap-2" key={id}>
            {/^image\/(png|gif|jpeg|webp)$/.test(file.type) ?
              <span role="img" aria-label={file.name} className="size-10 shrink-0 bg-contain bg-center bg-no-repeat"
                style={{ backgroundImage: `url(${preview})` }} /> :
              <FileType aria-hidden="true" type={getFileType(file.name)} size="sm" />}
            <div className="flex min-w-0 max-w-40 flex-col gap-0.5">
              <span className="truncate text-xs font-medium" title={file.name}>{file.name}</span>
              <span className="text-xs text-muted-foreground">{formatBytes(file.size, 1)}</span>
            </div>
            <Button type="button" size="icon-xs" variant="ghost" aria-label={'移除 ' + file.name}
              disabled={pending} onClick={() => upload.removeFile(id)}><X /></Button>
          </div>)}
        </div>}
      </div>
      <InputGroup className={isDragging ? 'bg-accent' : undefined}>
        <InputGroupTextarea ref={input} value={text} readOnly={pending} maxLength={messageLimit}
          className="no-scrollbar! max-h-[clamp(4rem,25cqh,8rem)]" aria-label="输入消息" placeholder="输入消息，或粘贴图片"
          onChange={e => patch({ text: e.target.value })}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault()
              void submit()
            }
          }} />
        <InputGroupAddon align="block-end">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="ghost" size="icon" aria-label="添加内容" className="@min-[30rem]/thread:hidden" disabled={pending}><Plus /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={upload.openFileDialog}><Paperclip />附件</DropdownMenuItem>
              <DropdownMenuItem onSelect={choose}><ClipboardList />关联任务</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button type="button" variant="ghost" size="sm" className="hidden @min-[30rem]/thread:inline-flex" disabled={pending} onClick={upload.openFileDialog}
            title="选择或拖入文件，合计不超过 8 MB"><Paperclip data-icon="inline-start" />附件</Button>
          <Button type="button" variant="ghost" size="sm" className="hidden @min-[30rem]/thread:inline-flex" disabled={pending} onClick={choose}>
            <ClipboardList data-icon="inline-start" />关联任务
          </Button>
          <span role="status" className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            {isDragging ? '松开添加附件' : text.length >= messageLimit - 100 ? `${text.length} / ${messageLimit}` :
              files.length ? formatBytes(files.reduce((n, f) => n + f.file.size, 0), 1) + ' / 8 MB' :
              <span className="hidden @min-[38rem]/thread:inline">Shift + Enter 换行</span>}
          </span>
          {draft && <Button type="button" variant="ghost" size="xs" disabled={pending} onClick={() => {
            upload.clearFiles()
            drafts.write(peer)
            input.current?.focus()
          }}>放弃草稿</Button>}
          <Button type="submit" variant={ready ? 'default' : 'secondary'} aria-disabled={!ready} disabled={pending}>
            {pending ? <Spinner data-icon="inline-start" /> : <Send data-icon="inline-start" />}{pending ? '发送中' : '发送'}
          </Button>
        </InputGroupAddon>
      </InputGroup>
    </div>
  </form>
}
