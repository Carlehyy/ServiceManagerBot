/**
 * 受限富文本编辑器（Tiptap + StarterKit）。
 *
 * StarterKit 只保留 document / paragraph / text（bold、italic marks）/ hardBreak /
 * bulletList / orderedList / listItem（可嵌套）与撤销重做；blockquote、code、codeBlock、
 * heading、horizontalRule、link、strike、underline 全部禁用，工具栏也只暴露保留项，
 * 保证 getJSON() 恒为受限 doc。粘贴的 HTML 会被 ProseMirror 按受限 schema 解析，
 * 未识别格式自动丢弃；提交给后端的只有 JSON（sanitizePushDoc 再兜一层），从不传 HTML。
 */
import { useEffect, useMemo, useRef } from 'react'
import { EditorContent, useEditor, useEditorState } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { Bold, Italic, List, ListOrdered, Redo2, Undo2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { pushDocKey, sanitizePushDoc, type PushDoc } from './pushDoc'

/** 受限 StarterKit：禁用除段落 / 文本加粗斜体 / 换行 / 列表之外的一切 schema。 */
export function restrictedStarterKit() {
  return StarterKit.configure({
    blockquote: false,
    code: false,
    codeBlock: false,
    heading: false,
    horizontalRule: false,
    link: false,
    strike: false,
    underline: false,
    // 保留：document、paragraph、text、bold、italic、hardBreak、
    // bulletList、orderedList、listItem、listKeymap、undoRedo、dropcursor、gapcursor、trailingNode。
  })
}

export function RichTextEditor({ value, onChange, disabled }: {
  value: PushDoc
  onChange: (doc: PushDoc) => void
  disabled?: boolean
}) {
  // 记录最近一次同步给父级 / 从父级接收的文档 key，避免受控回路互相触发。
  const syncedKey = useRef(pushDocKey(value))
  // 编辑器只创建一次：onChange 经 ref 透传，避免闭包固化初始回调。
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const initialDoc = useMemo(() => value, []) // 仅初始化一次，后续靠 setContent 同步

  const editor = useEditor({
    extensions: [restrictedStarterKit()],
    content: initialDoc,
    onUpdate: ({ editor }) => {
      const next = sanitizePushDoc(editor.getJSON())
      syncedKey.current = pushDocKey(next)
      onChangeRef.current(next)
    },
  })

  // 父级重置（如发送后清空）：内容与最近同步值不一致时才整体替换，不触发 onUpdate。
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    const incoming = pushDocKey(value)
    if (incoming !== syncedKey.current) {
      syncedKey.current = incoming
      editor.commands.setContent(value, { emitUpdate: false })
    }
  }, [value, editor])

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    editor.setEditable(!disabled)
  }, [disabled, editor])

  const toolbar = useEditorState({
    editor,
    selector: ({ editor }) => editor ? {
      bold: editor.isActive('bold'),
      italic: editor.isActive('italic'),
      bulletList: editor.isActive('bulletList'),
      orderedList: editor.isActive('orderedList'),
      canUndo: editor.can().undo(),
      canRedo: editor.can().redo(),
    } : { bold: false, italic: false, bulletList: false, orderedList: false, canUndo: false, canRedo: false },
  })

  const run = (command: 'bold' | 'italic' | 'bulletList' | 'orderedList' | 'undo' | 'redo') => {
    const chain = editor?.chain().focus()
    if (!chain) return
    if (command === 'bold') chain.toggleBold().run()
    else if (command === 'italic') chain.toggleItalic().run()
    else if (command === 'bulletList') chain.toggleBulletList().run()
    else if (command === 'orderedList') chain.toggleOrderedList().run()
    else if (command === 'undo') chain.undo().run()
    else chain.redo().run()
  }

  const tools: Array<{ key: 'bold' | 'italic' | 'bulletList' | 'orderedList'; label: string; icon: typeof Bold; active: boolean }> = [
    { key: 'bold', label: '加粗', icon: Bold, active: toolbar.bold },
    { key: 'italic', label: '斜体', icon: Italic, active: toolbar.italic },
    { key: 'bulletList', label: '项目符号列表', icon: List, active: toolbar.bulletList },
    { key: 'orderedList', label: '编号列表', icon: ListOrdered, active: toolbar.orderedList },
  ]

  return <div className={cn('overflow-hidden rounded-lg border bg-card', disabled && 'opacity-60')}>
    <div role="toolbar" aria-label="富文本格式" className="flex flex-wrap items-center gap-0.5 border-b bg-muted/30 px-2 py-1.5">
      {tools.map(({ key, label, icon: Icon, active }) => <Button
        key={key}
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={label}
        aria-pressed={active}
        disabled={disabled}
        onClick={() => run(key)}
        className={cn(active && 'bg-mint text-green-strong hover:bg-mint hover:text-green-strong')}
      ><Icon className="size-4" /></Button>)}
      <span className="mx-1 h-4 w-px bg-border" aria-hidden />
      <Button type="button" variant="ghost" size="icon-sm" aria-label="撤销" disabled={disabled || !toolbar.canUndo} onClick={() => run('undo')}><Undo2 className="size-4" /></Button>
      <Button type="button" variant="ghost" size="icon-sm" aria-label="重做" disabled={disabled || !toolbar.canRedo} onClick={() => run('redo')}><Redo2 className="size-4" /></Button>
      <span className="ml-auto hidden pr-1 text-[11px] text-muted-foreground sm:block">Shift+Enter 段内换行</span>
    </div>
    <EditorContent
      editor={editor}
      className="[&_.tiptap]:min-h-44 [&_.tiptap]:px-3.5 [&_.tiptap]:py-3 [&_.tiptap]:text-sm [&_.tiptap]:leading-6 [&_.tiptap]:outline-none [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li>p]:my-0.5"
    />
  </div>
}
