import { useEffect, useState, type ReactNode } from 'react'
import Document from '@tiptap/extension-document'
import Heading from '@tiptap/extension-heading'
import Text from '@tiptap/extension-text'
import { CharacterCount, Placeholder, UndoRedo } from '@tiptap/extensions'
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react'
import { BubbleMenu } from '@tiptap/react/menus'
import StarterKit from '@tiptap/starter-kit'
import {
  Bold,
  CodeXml,
  Heading2,
  Heading3,
  Italic,
  List,
  ListOrdered,
  Minus,
  Quote,
  Redo2,
  Strikethrough,
  Type,
  Underline,
  Undo2,
} from 'lucide-react'
import { Frame } from '@/components/reui/frame'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Toggle } from '@/components/ui/toggle'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { compactPostDoc, isSafePostHref, type PostDoc } from '../community/best-practices/postDoc'
import { slashRange, titleLimit, titlePaste } from './documentEditing'
import { POST_CONTENT_CLASS } from '../community/best-practices/postContentStyle'

const writing =
  'outline-none caret-primary [&_.is-empty]:before:pointer-events-none [&_.is-empty]:before:float-left [&_.is-empty]:before:h-0 [&_.is-empty]:before:text-muted-foreground [&_.is-empty]:before:content-[attr(data-placeholder)]'
const titleStyle = 'text-2xl font-semibold tracking-tight [overflow-wrap:anywhere]'

function titleDoc(value: string) {
  return { type: 'doc', content: [{ type: 'heading', content: value ? [{ type: 'text', text: value }] : [] }] }
}

// 标题单独保存。只接收一段纯文本，粘贴富文本也不会把正文格式或换行带入标题。
function DocumentTitle({ value, rename, body }: { value: string; rename: (title: string) => void; body: Editor }) {
  const title = useEditor({
    extensions: [
      Document.extend({ content: 'heading' }),
      Heading.configure({ levels: [1] }),
      Text,
      UndoRedo,
      CharacterCount.configure({ limit: titleLimit }),
      Placeholder.configure({ placeholder: '未命名笔记' }),
    ],
    content: titleDoc(value),
    editorProps: {
      attributes: { 'aria-label': '笔记标题', role: 'textbox', class: writing },
      handleKeyDown: (_, event) => {
        if (event.key !== 'Enter' || event.isComposing) return false
        return body.commands.focus('start')
      },
      handlePaste: (view, event) => {
        const text = titlePaste(event.clipboardData?.getData('text/plain') ?? '', view.state)
        if (text) view.dispatch(view.state.tr.insertText(text))
        return true
      },
    },
    onUpdate: ({ editor }) => rename(editor.state.doc.textContent),
  })
  useEffect(() => {
    if (!title) return
    // 自动命名或去除首尾空格时，等输入结束再同步，避免光标跳动。
    function sync() {
      if (title && title.state.doc.textContent !== value) {
        title.commands.setContent(titleDoc(value), { emitUpdate: false })
      }
    }
    if (!title.isFocused) sync()
    title.on('blur', sync)
    return () => {
      title.off('blur', sync)
    }
  }, [title, value])
  return <EditorContent editor={title} className={titleStyle} />
}

const actions = [
  ['heading', '小标题', Heading2, { level: 2 }],
  ['heading', '三级标题', Heading3, { level: 3 }],
  ['bold', '粗体', Bold],
  ['italic', '斜体', Italic],
  ['underline', '下划线', Underline],
  ['strike', '删除线', Strikethrough],
  ['bulletList', '无序列表', List],
  ['orderedList', '有序列表', ListOrdered],
  ['blockquote', '引用', Quote],
  ['codeBlock', '代码块', CodeXml],
] as const

function Formats({ editor, close }: { editor: Editor; close?: () => void }) {
  const active = useEditorState({
    editor,
    selector: ({ editor }) => actions.map(([key, , , attrs]) => editor.isActive(key, attrs)),
  })
  return (
    <div className="flex flex-wrap justify-center" role="group" aria-label="文字格式">
      {actions.map(([key, name, Icon, attrs], i) => (
        <Toggle
          key={name}
          type="button"
          size="sm"
          pressed={active[i]}
          title={name}
          aria-label={name}
          onMouseDown={(e) => e.preventDefault()}
          onPressedChange={() => {
            const chain = editor.chain().focus()
            const slash = !close && slashRange(editor.state)
            if (slash) chain.deleteRange(slash)
            if (attrs) chain.toggleHeading(attrs).run()
            else if (key === 'bulletList' || key === 'orderedList') chain.toggleList(key, 'listItem').run()
            else if (key === 'blockquote') chain.toggleBlockquote().run()
            else if (key === 'codeBlock') chain.toggleCodeBlock().run()
            else chain.toggleMark(key).run()
            close?.()
          }}
        >
          <Icon />
        </Toggle>
      ))}
    </div>
  )
}

function DocumentTools({ editor }: { editor: Editor }) {
  const [open, setOpen] = useState(false)
  const history = useEditorState({
    editor,
    selector: ({ editor }) => ({ undo: editor.can().undo(), redo: editor.can().redo() }),
  })
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button type="button" size="icon-sm" variant="ghost" aria-label="文字格式" title="文字格式">
            <Type />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-fit max-w-56" onCloseAutoFocus={(e) => e.preventDefault()}>
          <Formats editor={editor} close={() => setOpen(false)} />
        </PopoverContent>
      </Popover>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        aria-label="撤销"
        title="撤销"
        disabled={!history.undo}
        onClick={() => editor.chain().focus().undo().run()}
      >
        <Undo2 />
      </Button>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        aria-label="重做"
        title="重做"
        disabled={!history.redo}
        onClick={() => editor.chain().focus().redo().run()}
      >
        <Redo2 />
      </Button>
    </>
  )
}

function DocumentOutline({ editor, title, scroll }: { editor: Editor; title: string; scroll: HTMLElement }) {
  const headings = useEditorState({
    editor,
    selector: ({ editor }) => {
      const rows: { pos: number; label: string }[] = []
      editor.state.doc.forEach((node, pos) => {
        if (node.type.name === 'heading' && node.textContent.trim()) rows.push({ pos, label: node.textContent })
      })
      return rows
    },
  })
  if (!headings.length) return null
  return (
    <nav
      aria-label="文档大纲"
      className="absolute top-8 right-3 hidden max-h-[75%] flex-col overflow-y-auto p-1 lg:flex"
    >
      {[{ pos: -1, label: title || '未命名笔记' }, ...headings].map(({ pos, label }) => (
        <Tooltip key={pos}>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={label}
              onClick={() => {
                if (pos === -1) scroll.scrollTop = 0
                else {
                  const target = editor.view.nodeDOM(pos)
                  if (target instanceof HTMLElement) target.scrollIntoView({ block: 'start' })
                }
              }}
            >
              <Minus aria-hidden className={pos === -1 ? 'text-foreground' : 'text-muted-foreground'} />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="left">{label}</TooltipContent>
        </Tooltip>
      ))}
    </nav>
  )
}

export default function NoteDocument({
  header,
  title,
  rename,
  initial,
  editable,
  change,
}: {
  header: (tools?: ReactNode) => ReactNode
  title: string
  rename: (value: string) => void
  initial: PostDoc
  editable: boolean
  change: (doc: PostDoc) => void
}) {
  const [scroll, setScroll] = useState<HTMLDivElement | null>(null)
  const editor = useEditor({
    extensions: [
      Placeholder.configure({ placeholder: '开始输入，或输入 / 选择格式', showOnlyCurrent: true }),
      StarterKit.configure({
        heading: { levels: [2, 3] },
        link: { openOnClick: 'whenNotEditable', isAllowedUri: (url) => isSafePostHref(url) },
      }),
    ],
    content: initial,
    editable,
    editorProps: {
      attributes: { 'aria-label': '笔记正文', class: writing + ' min-h-72' },
      handleKeyDown: (view, event) => {
        if (event.key === 'Escape' && !event.isComposing) view.dispatch(view.state.tr.setMeta('noteFormats', 'hide'))
        return false
      },
    },
    onUpdate: ({ editor }) => change(compactPostDoc(editor.getJSON())),
  })
  useEffect(() => {
    editor?.setEditable(editable, false)
  }, [editor, editable])
  return (
    <>
      {header(editable && editor && <DocumentTools editor={editor} />)}
      <div className="relative min-h-0 flex-1">
        <div ref={setScroll} className="relative h-full overflow-y-auto scroll-pt-5">
          <div className="mx-auto max-w-2xl px-5 pt-5 pb-24 sm:px-6">
            {editable && editor ? (
              <DocumentTitle value={title} rename={rename} body={editor} />
            ) : (
              <h1 className={titleStyle}>{title}</h1>
            )}
            <EditorContent editor={editor} className={POST_CONTENT_CLASS} />
            {editable && editor && scroll && (
              <BubbleMenu
                editor={editor}
                pluginKey="noteFormats"
                updateDelay={100}
                className="z-10 max-w-[calc(100%-1rem)]"
                options={{ scrollTarget: scroll, offset: 6, shift: { padding: 8 }, flip: true }}
                shouldShow={({ editor, view, from, to, state }) =>
                  view.hasFocus() && editor.isEditable && (!!slashRange(state) || !!state.doc.textBetween(from, to))
                }
              >
                <Frame variant="inverse" spacing="xs" className="w-fit max-w-full">
                  <Formats editor={editor} />
                </Frame>
              </BubbleMenu>
            )}
          </div>
        </div>
        {editor && scroll && <DocumentOutline editor={editor} title={title} scroll={scroll} />}
      </div>
    </>
  )
}
