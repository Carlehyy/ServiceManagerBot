import { useEffect, useState, type ReactNode } from 'react'
import Document from '@tiptap/extension-document'
import Heading from '@tiptap/extension-heading'
import { TaskList, TaskItem } from '@tiptap/extension-list'
import { TableKit } from '@tiptap/extension-table'
import Text from '@tiptap/extension-text'
import { CharacterCount, Placeholder, UndoRedo } from '@tiptap/extensions'
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react'
import { BubbleMenu } from '@tiptap/react/menus'
import StarterKit from '@tiptap/starter-kit'
import {
  Bold,
  CodeXml,
  Heading1,
  Heading2,
  Heading3,
  Italic,
  List,
  ListOrdered,
  Quote,
  Redo2,
  Strikethrough,
  Type,
  Underline,
  Undo2,
} from 'lucide-react'
import { Frame } from '@/components/reui/frame'
import { TableTools } from './TableTools'
import { Toggle } from '@/components/ui/toggle'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { compactPostDoc, isSafePostHref, type PostDoc } from '../community/best-practices/postDoc'
import { TextSelection } from '@tiptap/pm/state'
import { BlockTools } from './BlockTools'
import { BlockEditing, Highlight } from './documentBlocks'
import { SelectionTools } from './SelectionTools'
import { SlashMenu } from './SlashMenu'
import { DocumentName, NoteContents, useHeadings } from './DocumentContents'
import { titleLimit, titlePaste } from './documentEditing'
import { POST_CONTENT_CLASS } from '../community/best-practices/postContentStyle'

const writing =
  'outline-none caret-primary [&_.is-empty]:before:pointer-events-none [&_.is-empty]:before:float-left [&_.is-empty]:before:h-0 [&_.is-empty]:before:text-muted-foreground [&_.is-empty]:before:content-[attr(data-placeholder)]'
const bodyStyle = [
  POST_CONTENT_CLASS,
  '[&_h1]:mt-8 [&_h1]:text-2xl [&_h1]:font-semibold [&_h1]:leading-9 [&_h1]:tracking-tight [&_h2]:leading-8',
  '[&_li::marker]:text-muted-foreground [&_ul[data-type=taskList]]:list-none [&_ul[data-type=taskList]]:pl-0',
  '[&_li[data-checked]]:flex [&_li[data-checked]]:gap-2 [&_li[data-checked]>div]:min-w-0 [&_li[data-checked]>div]:flex-1',
  '[&_li[data-checked]_input]:size-4 [&_li[data-checked]_input]:align-middle [&_li[data-checked]_input]:accent-primary',
  '[&_li[data-checked]>div>p:first-child]:mt-0 [&_li[data-checked]>div>p:last-child]:mb-0',
  '[&_li[data-checked]>label]:pl-0.5 [&_li[data-checked]>label]:inline-flex [&_li[data-checked]>label]:items-center [&_li[data-checked]>label]:self-start [&_li[data-checked]>label]:h-7',
  '[&_li[data-checked]_input:not(:checked)]:appearance-none [&_li[data-checked]_input:not(:checked)]:border [&_li[data-checked]_input:not(:checked)]:border-input [&_li[data-checked]_input:not(:checked)]:rounded-xs',
  '[&_li[data-checked=true]>div>p]:text-muted-foreground [&_li[data-checked=true]>div>p]:line-through',
  '[&_.tableWrapper]:my-3 [&_.tableWrapper]:overflow-x-auto [&_table]:w-full [&_table]:table-fixed [&_table]:border-collapse',
  '[&_th]:bg-muted [&_th]:text-left [&_th]:font-medium [&_th]:border [&_td]:border [&_td]:px-2 [&_th]:px-2 [&_td]:py-1 [&_th]:py-1 [&_table_p]:my-0 [&_.selectedCell]:bg-accent',
].join(' ')
const titleStyle = 'text-2xl leading-9 font-semibold tracking-tight [overflow-wrap:anywhere]'

function titleDoc(value: string) {
  return { type: 'doc', content: [{ type: 'heading', content: value ? [{ type: 'text', text: value }] : [] }] }
}

// 标题单独保存。只接收一段纯文本，粘贴富文本也不会把正文格式或换行带入标题。
function DocumentTitle({
  value,
  rename,
  body,
  selectTitle,
}: {
  selectTitle: boolean
  value: string
  rename: (title: string) => void
  body: Editor
}) {
  const title = useEditor({
    autofocus: selectTitle ? 'all' : false,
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
  ['heading', '一级标题', Heading1, { level: 1 }],
  ['heading', '二级标题', Heading2, { level: 2 }],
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
  const headings = useHeadings(editor)
  const [active, setActive] = useState(-1)
  const [expanded, setExpanded] = useState(false)
  useEffect(() => {
    function track() {
      const line = scroll.getBoundingClientRect().top + scroll.clientHeight * 0.25
      let current = -1
      for (const { pos } of headings) {
        const element = editor.view.nodeDOM(pos)
        if (element instanceof HTMLElement && element.getBoundingClientRect().top <= line) current = pos
      }
      setActive(current)
    }
    track()
    scroll.addEventListener('scroll', track)
    return () => scroll.removeEventListener('scroll', track)
  }, [headings, scroll, editor])
  if (!headings.length) return null
  const entries = [{ pos: -1, label: title || '未命名笔记', level: 1 }, ...headings]
  function jump(pos: number) {
    if (pos === -1) scroll.scrollTop = 0
    else {
      const target = editor.view.nodeDOM(pos)
      if (target instanceof HTMLElement) target.scrollIntoView({ block: 'start' })
    }
  }
  return (
    <nav
      aria-label="文档大纲"
      className="absolute top-16 right-5 z-10 hidden max-h-[70%] flex-col items-end lg:flex"
      onMouseEnter={() => setExpanded(true)}
      onMouseLeave={() => setExpanded(false)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setExpanded(false)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') setExpanded(false)
      }}
    >
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        className="absolute opacity-0 focus-visible:opacity-100"
        aria-label="展开大纲"
        aria-expanded={expanded}
        onClick={() => setExpanded(true)}
      >
        <List />
      </Button>
      <div aria-hidden className={'flex w-6 flex-col items-end gap-2.5 py-1 ' + (expanded ? 'invisible' : '')}>
        {entries.slice(0, 30).map(({ pos, level }) => (
          <span
            key={pos}
            aria-hidden
            className={
              active === pos
                ? 'h-0.5 w-5 shrink-0 rounded-full bg-foreground'
                : level === 1
                  ? 'h-0.5 w-4 shrink-0 rounded-full bg-muted-foreground/40'
                  : 'h-0.5 w-3 shrink-0 rounded-full bg-muted-foreground/40'
            }
          />
        ))}
      </div>
      {expanded && (
        <Frame variant="inverse" spacing="xs" className="absolute -top-2 right-0 max-h-[50vh] w-56">
          <div className="flex min-h-0 flex-col overflow-y-auto">
            {entries.map(({ pos, label, level }) => (
              <Button
                key={pos}
                type="button"
                size="xs"
                variant={pos === active ? 'secondary' : 'ghost'}
                className="justify-start"
                aria-current={active === pos ? 'location' : undefined}
                onClick={() => jump(pos)}
              >
                <span className={level === 1 ? 'truncate' : level === 2 ? 'truncate pl-2' : 'truncate pl-4'}>
                  {label}
                </span>
              </Button>
            ))}
          </div>
        </Frame>
      )}
    </nav>
  )
}

export default function NoteDocument({
  header,
  title,
  rename,
  initial,
  selectTitle,
  editable,
  change,
}: {
  header: (tools?: ReactNode) => ReactNode
  title: string
  rename: (value: string) => void
  selectTitle: boolean
  initial: PostDoc
  editable: boolean
  change: (doc: PostDoc) => void
}) {
  const [scroll, setScroll] = useState<HTMLDivElement | null>(null)
  const editor = useEditor({
    extensions: [
      BlockEditing,
      Highlight,
      TaskList,
      TaskItem.configure({ nested: true, a11y: { checkboxLabel: (node) => '待办事项 ' + node.textContent } }),
      TableKit.configure({ table: { renderWrapper: true } }),
      NoteContents,
      Placeholder.configure({
        placeholder: ({ node }) => (node.type.name === 'paragraph' ? '开始输入，或输入 / 选择内容块' : ''),
        showOnlyCurrent: true,
      }),
      StarterKit.configure({
        heading: { levels: [1, 2, 3] },
        link: { openOnClick: 'whenNotEditable', isAllowedUri: (url) => isSafePostHref(url) },
      }),
    ],
    content: initial,
    editable,
    editorProps: {
      attributes: { 'aria-label': '笔记正文', class: writing + ' min-h-72' },
      handleKeyDown: (view, event) => {
        if (event.key === 'Escape' && !event.isComposing)
          view.dispatch(view.state.tr.setMeta('noteFormats', 'hide').setMeta('noteTableTools', 'hide'))
        return false
      },
    },
    onUpdate: ({ editor }) => change(compactPostDoc(editor.getJSON(), 'note')),
  })
  useEffect(() => {
    editor?.setEditable(editable, false)
  }, [editor, editable])
  return (
    <>
      {header(editable && editor && <DocumentTools editor={editor} />)}
      <div className="relative min-h-0 min-w-0 flex-1">
        <div ref={setScroll} data-note-scroll className="relative h-full overflow-y-auto scroll-pt-5">
          <div className="px-4 pt-4 pb-24 sm:ps-16 sm:pe-8 lg:pe-16">
            {editable && editor ? (
              <DocumentTitle selectTitle={selectTitle} value={title} rename={rename} body={editor} />
            ) : (
              <h1 className={titleStyle}>{title}</h1>
            )}
            <DocumentName.Provider value={title}>
              <EditorContent editor={editor} className={bodyStyle} />
            </DocumentName.Provider>
            {editable && editor && scroll && <BlockTools editor={editor} scroll={scroll} />}
            {editable && editor && scroll && <TableTools editor={editor} scroll={scroll} />}
            {editable && editor && <SlashMenu editor={editor} />}
            {editable && editor && scroll && (
              <BubbleMenu
                editor={editor}
                pluginKey="noteFormats"
                updateDelay={100}
                className="z-20 max-w-[calc(100%-1rem)]"
                options={{ scrollTarget: scroll, offset: 6, shift: { padding: 8 }, flip: true }}
                shouldShow={({ editor, view, from, to, state }) =>
                  (view.hasFocus() || !!view.dom.parentElement?.querySelector('[aria-expanded="true"]')) &&
                  editor.isEditable &&
                  state.selection instanceof TextSelection &&
                  !editor.isActive('codeBlock') &&
                  from !== to &&
                  !!state.doc.textBetween(from, to)
                }
              >
                <Frame variant="inverse" spacing="xs" className="w-fit max-w-full">
                  <SelectionTools editor={editor} />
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
