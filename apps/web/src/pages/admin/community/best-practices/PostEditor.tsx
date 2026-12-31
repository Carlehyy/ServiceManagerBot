/**
 * 帖子编辑器（Tiptap）：工具栏加编辑区，负责图片、音频、视频的插入与上传。
 *
 * - 受控组件：父级给紧凑格式的正文，改动经 onChange 交回；父级改写正文时（重新打开、冲突后重载）整体替换。
 * - 文件可以点工具栏按钮选，也可以直接粘贴、拖进编辑区。每个文件先在原地放一个占位块显示进度，
 *   上传完成后换成媒体块；失败的留在原处，点一下重试，也可以删掉。
 * - 上传中的文件在离开编辑器时中止，占位块留在正文里，下次打开时提示重新插入。
 * - 同事多用局域网 IP 打开后台，不是安全上下文：这里不用只在安全上下文里才有的接口（如 crypto.randomUUID）。
 */
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from 'react'
import type { ChainedCommands, Editor } from '@tiptap/core'
import { EditorContent, useEditor, useEditorState } from '@tiptap/react'
import {
  Bold, Code, CodeXml, Heading2, Heading3, Image as ImageIcon, Italic, Link2, List, ListOrdered, Music, Pilcrow, Quote, Redo2,
  Strikethrough, Underline, Undo2, Video,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Separator } from '@/components/ui/separator'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'
import {
  compactPostDoc, hasExternalImage, isSafePostHref, mediaNode, POST_TEXT_LIMIT, uploadPlaceholderNode, type MediaKind, type PostDoc,
} from './postDoc'
import { postEditorExtensions } from './postEditorNodes'
import { POST_EDITOR_CLASS } from './postContentStyle'
import {
  addPlaceholders, LEFTOVER_MESSAGE, patchPlaceholder, reconcilePlaceholders as reconcileUploads, replacePlaceholder,
  retryPlaceholder, type PlaceholderSpot, type UploadTaskLike,
} from './postEditorUpload'
import { isApiError, postErrorMessage } from './postFormat'
import {
  checkMediaFile, kindOfMedia, mediaProblemMessage, POST_MEDIA_ACCEPT, probePlayable, UNPLAYABLE_MESSAGE, UNSUPPORTED_FILE_MESSAGE,
  uploadMedia, type UploadHandle,
} from './postUpload'

export interface PostEditorHandle {
  /** 把光标放到正文末尾（标题里按回车后用）。 */
  focus: () => void
}

interface UploadTask extends UploadTaskLike {
  kind: MediaKind
  handle: UploadHandle | null
}

type BlockType = 'paragraph' | 'h2' | 'h3'

const TOOLBAR_EMPTY = {
  bold: false, italic: false, strike: false, underline: false, code: false,
  paragraph: true, h2: false, h3: false,
  bulletList: false, orderedList: false, blockquote: false, codeBlock: false,
  link: false, canUndo: false, canRedo: false,
}

const docKey = (doc: PostDoc) => JSON.stringify(doc)

function ToolButton({ label, active, disabled, onClick, children, ref }: {
  label: string
  active?: boolean
  disabled?: boolean
  onClick?: () => void
  children: ReactNode
  // 作为弹层触发器时由 Radix 注入。
  ref?: Ref<HTMLButtonElement>
}) {
  return <Button
    ref={ref}
    type="button"
    variant="ghost"
    size="icon-sm"
    aria-label={label}
    aria-pressed={active || undefined}
    disabled={disabled}
    onClick={onClick}
    className={cn(active && 'bg-muted')}
  >{children}</Button>
}

export function PostEditor({ value, onChange, onUploadingChange, emptyAction, disabled = false, ref }: {
  value: PostDoc
  onChange: (doc: PostDoc) => void
  /** 是否有文件正在上传：父级据此拦住发布，并在关闭页面前提醒。 */
  emptyAction?: ReactNode
  onUploadingChange?: (uploading: boolean) => void
  disabled?: boolean
  ref?: Ref<PostEditorHandle>
}) {
  // 记录最近一次同步给父级 / 从父级接收的正文，避免受控回路互相触发。
  const syncedKey = useRef(docKey(value))
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onUploadingRef = useRef(onUploadingChange)
  onUploadingRef.current = onUploadingChange
  const initialDoc = useMemo(() => value, []) // 仅初始化一次，后续靠 setContent 同步

  const tasks = useRef(new Map<string, UploadTask>())
  const activeUploads = useRef(0)
  const taskSerial = useRef(0)
  const mounted = useRef(true)
  const editorRef = useRef<Editor | null>(null)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      // 离开编辑器：中止还没传完的文件，占位块随正文保存，下次打开时提示重新插入。
      for (const task of tasks.current.values()) {
        if (!task.done) task.handle?.abort()
      }
      tasks.current.clear()
    }
  }, [])

  const reportUploading = useCallback(() => {
    if (mounted.current) onUploadingRef.current?.(activeUploads.current > 0)
  }, [])

  const failUpload = useCallback((editor: Editor, uploadId: string, message: string) => {
    const task = tasks.current.get(uploadId)
    // 没有文件可重试的，说清楚只能移除。
    patchPlaceholder(editor, uploadId, { error: task?.file ? message : LEFTOVER_MESSAGE, progress: null })
  }, [])

  const runUpload = useCallback(async (task: UploadTask) => {
    const editor = editorRef.current
    if (!editor || !task.file) return
    const { uploadId, file, kind } = task
    task.done = false
    activeUploads.current += 1
    reportUploading()
    try {
      if (kind !== 'image') {
        // 先让浏览器读一下元数据：放不了的编码不上传，直接提示换格式。
        const probe = await probePlayable(file, kind)
        if (editor.isDestroyed) return
        if (probe === 'unsupported') {
          failUpload(editor, uploadId, UNPLAYABLE_MESSAGE[kind])
          return
        }
      }
      let last = -1
      const handle = uploadMedia(file, kind, ({ loaded, total }) => {
        const percent = total > 0 ? Math.min(99, Math.floor((loaded / total) * 100)) : 0
        if (percent === last || editor.isDestroyed) return
        last = percent
        patchPlaceholder(editor, uploadId, { progress: percent })
      })
      task.handle = handle
      const media = await handle.promise
      if (editor.isDestroyed) return
      // 作者在上传期间已经删掉占位块的话什么都不做；传上去的文件没有帖子引用，稍后会被清理。
      replacePlaceholder(editor, uploadId, mediaNode(kind, media.src))
    } catch (reason) {
      // 主动中止（离开编辑器）不提示：占位块留在正文里，下次打开时提示重新插入。
      if (editor.isDestroyed || (isApiError(reason) && reason.code === 'aborted')) return
      failUpload(editor, uploadId, `${postErrorMessage(reason, '上传失败')}，点击重试`)
    } finally {
      task.done = true
      activeUploads.current -= 1
      reportUploading()
    }
  }, [failUpload, reportUploading])

  /**
   * 对账：把对不上任务的占位块（重新打开时从保存的正文里读出来的）和上传成功后被撤销带回来的，
   * 标成「刷新前留下的」；正在上传、失败等重试、已经标过的都不动。改动了正文时返回 true。
   */
  const newLeftover = (spot: PlaceholderSpot): UploadTask => {
    const kind = spot.attrs.kind
    return {
      uploadId: `upload-${++taskSerial.current}`,
      file: null,
      kind: kind === 'audio' || kind === 'video' ? kind : 'image',
      handle: null,
      done: true,
    }
  }
  const reconcile = useCallback((editor: Editor) => reconcileUploads(editor, tasks.current, newLeftover), [])

  const insertFiles = useCallback((files: File[], kindHint: MediaKind | null = null, at: number | null = null) => {
    const editor = editorRef.current
    if (!editor || editor.isDestroyed || !editor.isEditable) return
    const accepted: UploadTask[] = []
    for (const file of files) {
      // 按文件本身的类型归类；认不出来时（类型为空、也没有扩展名）才按按钮的种类报给服务端，由服务端按文件头判定。
      const kind = kindOfMedia(file) ?? kindHint
      if (!kind) {
        toast.error(UNSUPPORTED_FILE_MESSAGE)
        continue
      }
      const check = checkMediaFile(file, kind)
      if (!check.ok) {
        toast.error(mediaProblemMessage(check.problem, kind, file))
        continue
      }
      accepted.push({ uploadId: `upload-${++taskSerial.current}`, file, kind, handle: null, done: false })
    }
    if (accepted.length === 0) return
    addPlaceholders(editor, tasks.current, accepted.map(task => ({
      task,
      node: uploadPlaceholderNode({ kind: task.kind, name: task.file?.name ?? '', uploadId: task.uploadId }),
    })), at)
    for (const task of accepted) void runUpload(task)
  }, [runUpload])

  /** 点击失败的占位块：有文件就重试，没有文件（刷新前留下的）就移除。 */
  const retryUpload = useCallback((editor: Editor, uploadId: string | null) => {
    retryPlaceholder(editor, tasks.current, uploadId, task => { void runUpload(task) })
  }, [runUpload])

  // 粘贴与拖放：有文件就交给上传；没有文件时，网页内容里的在线图片不会跟过来，提醒一句。
  const handleTransfer = useCallback((data: DataTransfer | null, at: number | null): boolean => {
    const files = Array.from(data?.files ?? [])
    if (files.length > 0) {
      insertFiles(files, null, at)
      // 文件由这里处理，不再交给编辑器（否则文件名会被当成文字粘进来）。
      return true
    }
    if (hasExternalImage(data?.getData('text/html') ?? '')) {
      toast('在线图片不会跟过来：截图或图片文件可以直接粘贴、拖进来上传')
    }
    return false
  }, [insertFiles])

  // 编辑器只创建一次：配置里的回调经 ref 调用，避免闭包固化初次渲染的函数。
  const retryUploadRef = useRef(retryUpload)
  retryUploadRef.current = retryUpload
  const handleTransferRef = useRef(handleTransfer)
  handleTransferRef.current = handleTransfer
  const reconcileRef = useRef(reconcile)
  reconcileRef.current = reconcile

  const extensions = useMemo(() => postEditorExtensions({
    onRetry: (current, uploadId) => retryUploadRef.current(current, uploadId),
  }), [])

  const editor = useEditor({
    // 分包就绪后 React 仍可能暂缓提交。等挂载后再创建，避免 Tiptap 提前销毁尚未挂载的实例。
    immediatelyRender: false,
    extensions,
    content: initialDoc,
    editorProps: {
      attributes: { role: 'textbox', 'aria-label': '正文', 'aria-multiline': 'true' },
      handlePaste: (_view, event) => handleTransferRef.current(event.clipboardData, null),
      handleDrop: (view, event, _slice, moved) => {
        if (moved) return false
        const target = view.posAtCoords({ left: event.clientX, top: event.clientY })
        return handleTransferRef.current(event.dataTransfer, target ? target.pos : null)
      },
    },
    onUpdate: ({ editor: current }) => {
      const next = compactPostDoc(current.getJSON())
      syncedKey.current = docKey(next)
      onChangeRef.current(next)
    },
    // 撤销会把已经替换掉的占位块带回来：每次正文变化后对一遍账。
    onTransaction: ({ editor: current, transaction }) => {
      if (transaction.docChanged) reconcileRef.current(current)
    },
  })
  editorRef.current = editor

  // 父级重置（重新打开、冲突后重载）：正文与最近同步值不一致时才整体替换，不触发 onUpdate。
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    const incoming = docKey(value)
    if (incoming !== syncedKey.current) {
      syncedKey.current = incoming
      editor.commands.setContent(value, { emitUpdate: false })
    }
    reconcile(editor)
  }, [value, editor, reconcile])

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    editor.setEditable(!disabled)
  }, [disabled, editor])

  useImperativeHandle(ref, () => ({ focus: () => { editorRef.current?.commands.focus('end') } }), [])

  const toolbar = useEditorState({
    editor,
    selector: ({ editor: current }) => current ? {
      bold: current.isActive('bold'),
      italic: current.isActive('italic'),
      strike: current.isActive('strike'),
      underline: current.isActive('underline'),
      code: current.isActive('code'),
      paragraph: current.isActive('paragraph'),
      h2: current.isActive('heading', { level: 2 }),
      h3: current.isActive('heading', { level: 3 }),
      bulletList: current.isActive('bulletList'),
      orderedList: current.isActive('orderedList'),
      blockquote: current.isActive('blockquote'),
      codeBlock: current.isActive('codeBlock'),
      link: current.isActive('link'),
      canUndo: current.can().undo(),
      canRedo: current.can().redo(),
    } : TOOLBAR_EMPTY,
  }) ?? TOOLBAR_EMPTY

  const characters = useEditorState({
    editor,
    selector: ({ editor: current }) => current ? current.storage.characterCount.characters() : 0,
  }) ?? 0

  const run = (apply: (chain: ChainedCommands) => ChainedCommands) => {
    if (editor && !editor.isDestroyed) apply(editor.chain().focus()).run()
  }

  const blockType: BlockType = toolbar.h2 ? 'h2' : toolbar.h3 ? 'h3' : 'paragraph'
  const setBlockType = (value: string) => {
    if (value === 'h2') run(chain => chain.toggleHeading({ level: 2 }))
    else if (value === 'h3') run(chain => chain.toggleHeading({ level: 3 }))
    else if (value === 'paragraph') run(chain => chain.setParagraph())
  }

  const pickFiles = (kind: MediaKind) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = POST_MEDIA_ACCEPT[kind]
    input.multiple = kind === 'image'
    input.addEventListener('change', () => {
      insertFiles(Array.from(input.files ?? []), kind)
      input.remove()
    })
    input.click()
  }

  // 链接弹层：打开时带上当前链接，留空表示移除。
  const [link, setLink] = useState({ open: false, value: '', error: '' })
  const closeLink = () => setLink({ open: false, value: '', error: '' })
  const applyLink = () => {
    const raw = link.value.trim()
    if (raw === '') {
      run(chain => chain.unsetLink())
      closeLink()
      return
    }
    // 没写协议的按 https 处理；只接受 http / https，与保存时的校验一致。
    const href = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`
    if (!isSafePostHref(href)) {
      setLink({ ...link, error: '请输入以 http:// 或 https:// 开头的完整地址' })
      return
    }
    run(chain => chain.extendMarkRange('link').setLink({ href }))
    closeLink()
  }
  const removeLink = () => {
    run(chain => chain.unsetLink())
    closeLink()
  }

  return <>
    <div className="flex min-h-7 min-w-0 items-center justify-between gap-2">
      <span className="font-medium">案例正文</span>
      {emptyAction || <span className="text-xs text-muted-foreground tabular-nums">
        {characters >= POST_TEXT_LIMIT ? '正文已到字数上限' : `${characters.toLocaleString('zh-CN')} 字`}
      </span>}
    </div>
    <div className="post-editor @container/format min-w-0 overflow-hidden rounded-lg border focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50">
      <div role="toolbar" aria-label="正文格式" className="flex flex-col items-stretch gap-0.5 @min-[37rem]/format:flex-row @min-[37rem]/format:items-center border-b bg-muted/30 px-2 py-1.5">
        <div className="flex flex-wrap items-center gap-0.5">
          <ToggleGroup type="single" value={blockType} onValueChange={setBlockType} variant="outline" size="sm" spacing={0} aria-label="段落样式" disabled={disabled}>
            <ToggleGroupItem value="paragraph" aria-label="正文"><Pilcrow /></ToggleGroupItem>
            <ToggleGroupItem value="h2" aria-label="标题"><Heading2 /></ToggleGroupItem>
            <ToggleGroupItem value="h3" aria-label="小标题"><Heading3 /></ToggleGroupItem>
          </ToggleGroup>
          <Separator orientation="vertical" className="mx-1 h-4" />
          <ToolButton label="加粗" active={toolbar.bold} disabled={disabled} onClick={() => run(chain => chain.toggleBold())}><Bold /></ToolButton>
          <ToolButton label="斜体" active={toolbar.italic} disabled={disabled} onClick={() => run(chain => chain.toggleItalic())}><Italic /></ToolButton>
          <ToolButton label="删除线" active={toolbar.strike} disabled={disabled} onClick={() => run(chain => chain.toggleStrike())}><Strikethrough /></ToolButton>
          <ToolButton label="下划线" active={toolbar.underline} disabled={disabled} onClick={() => run(chain => chain.toggleUnderline())}><Underline /></ToolButton>
          <ToolButton label="行内代码" active={toolbar.code} disabled={disabled} onClick={() => run(chain => chain.toggleCode())}><Code /></ToolButton>
          <Popover open={link.open} onOpenChange={open => setLink({ open, value: open ? String(editor?.getAttributes('link').href ?? '') : '', error: '' })}>
            <PopoverTrigger asChild>
              <ToolButton label="链接" active={toolbar.link} disabled={disabled}><Link2 /></ToolButton>
            </PopoverTrigger>
            <PopoverContent align="start" className="flex w-80 flex-col gap-2">
              <Input
                autoFocus
                type="text"
                value={link.value}
                maxLength={2000}
                autoComplete="off"
                aria-label="链接地址"
                placeholder="https://"
                aria-invalid={link.error ? true : undefined}
                onChange={event => setLink({ ...link, value: event.target.value, error: '' })}
                onKeyDown={event => {
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  applyLink()
                }}
              />
              {link.error ? <FieldError>{link.error}</FieldError> : null}
              <div className="flex items-center justify-end gap-2">
                {toolbar.link ? <Button type="button" variant="ghost" onClick={removeLink}>移除链接</Button> : null}
                <Button type="button" onClick={applyLink}>确定</Button>
              </div>
            </PopoverContent>
          </Popover>
        </div>
        <Separator orientation="vertical" className="mx-1 hidden @min-[37rem]/format:block" />
        <div className="flex flex-1 flex-wrap items-center gap-0.5">
          <ToolButton label="项目符号列表" active={toolbar.bulletList} disabled={disabled} onClick={() => run(chain => chain.toggleBulletList())}><List /></ToolButton>
          <ToolButton label="编号列表" active={toolbar.orderedList} disabled={disabled} onClick={() => run(chain => chain.toggleOrderedList())}><ListOrdered /></ToolButton>
          <ToolButton label="引用" active={toolbar.blockquote} disabled={disabled} onClick={() => run(chain => chain.toggleBlockquote())}><Quote /></ToolButton>
          <ToolButton label="代码块" active={toolbar.codeBlock} disabled={disabled} onClick={() => run(chain => chain.toggleCodeBlock())}><CodeXml /></ToolButton>
          <Separator orientation="vertical" className="mx-1 h-4" />
          <ToolButton label="插入图片" disabled={disabled} onClick={() => pickFiles('image')}><ImageIcon /></ToolButton>
          <ToolButton label="插入音频" disabled={disabled} onClick={() => pickFiles('audio')}><Music /></ToolButton>
          <ToolButton label="插入视频" disabled={disabled} onClick={() => pickFiles('video')}><Video /></ToolButton>
          <div className="ml-auto flex items-center gap-0.5">
            <ToolButton label="撤销" disabled={disabled || !toolbar.canUndo} onClick={() => run(chain => chain.undo())}><Undo2 /></ToolButton>
            <ToolButton label="重做" disabled={disabled || !toolbar.canRedo} onClick={() => run(chain => chain.redo())}><Redo2 /></ToolButton>
          </div>
        </div>
      </div>
      <EditorContent editor={editor} className={POST_EDITOR_CLASS} />
    </div>
  </>
}
