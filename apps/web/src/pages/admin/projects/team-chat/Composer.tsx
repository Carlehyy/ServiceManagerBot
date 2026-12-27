import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Paperclip, Send, X } from 'lucide-react'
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

export function Composer({ viewer, peer, sent, children }: {
  viewer: string
  peer: string
  sent: () => void
  children: ReactNode
}) {
  const input = useRef<HTMLTextAreaElement>(null)
  const [text, setText] = useState('')
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const [warning, setWarning] = useState('')
  const receipt = useRef<string>(undefined)
  const previews = useRef<FileWithPreview[]>([])
  const [{ files, isDragging }, upload] = useFileUpload({
    multiple: true,
    onFilesChange: next => { previews.current = next },
  })
  useEffect(() => () => {
    for (const item of previews.current) if (item.preview) URL.revokeObjectURL(item.preview)
  }, [])
  const ready = !!text.trim() || files.length > 0
  function edit() {
    receipt.current = undefined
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
    edit()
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
      receipt.current ??= requestId()
      const attachments = await Promise.all(files.map(item => encode(item.file as File)))
      await chatRequest('send', viewer, { peer, clientId: receipt.current, text, files: attachments })
      edit()
      upload.clearFiles()
      setText('')
      sent()
    } catch {
      setFailed(true)
    } finally {
      setPending(false)
      input.current?.focus()
    }
  }

  return <form className="flex min-h-0 flex-1 flex-col" onSubmit={submit}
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
    <div className="flex shrink-0 flex-col gap-2 pt-2">
      {failed && <ChatError title="消息发送失败" retry={() => void submit()} />}
      {warning && <p className="text-xs text-destructive" role="alert">{warning}</p>}
      <Input {...upload.getInputProps()} className="hidden" aria-label="选择附件" disabled={pending}
        onChange={event => {
          if (event.target.files) add(event.target.files)
          event.target.value = ''
        }} />
      {files.length > 0 && <div className="flex max-h-32 flex-wrap gap-2 overflow-y-auto p-1" aria-label="待发送附件">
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
            disabled={pending} onClick={() => { edit(); upload.removeFile(id) }}><X /></Button>
        </div>)}
      </div>}
      <InputGroup className={isDragging ? 'bg-accent' : undefined}>
        <InputGroupTextarea ref={input} value={text} readOnly={pending} maxLength={messageLimit}
          className="max-h-32" aria-label="输入消息" placeholder="输入消息，或粘贴图片"
          onChange={e => { setText(e.target.value); edit() }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault()
              void submit()
            }
          }} />
        <InputGroupAddon align="block-end">
          <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={upload.openFileDialog}
            title="选择或拖入文件，合计不超过 8 MB"><Paperclip data-icon="inline-start" />附件</Button>
          <span role="status" className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            {isDragging ? '松开添加附件' : text.length >= messageLimit - 100 ? `${text.length} / ${messageLimit}` :
              files.length ? formatBytes(files.reduce((n, f) => n + f.file.size, 0), 1) + ' / 8 MB' :
              <span className="hidden lg:inline">Shift + Enter 换行</span>}
          </span>
          <Button type="submit" variant={ready ? 'default' : 'secondary'} aria-disabled={!ready} disabled={pending}>
            {pending ? <Spinner data-icon="inline-start" /> : <Send data-icon="inline-start" />}{pending ? '发送中' : '发送'}
          </Button>
        </InputGroupAddon>
      </InputGroup>
    </div>
  </form>
}
