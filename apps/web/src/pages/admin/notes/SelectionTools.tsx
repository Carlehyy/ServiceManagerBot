import { useState } from 'react'
import { useEditorState, type Editor } from '@tiptap/react'
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Ban,
  Bold,
  Check,
  ChevronDown,
  Code,
  Highlighter,
  Italic,
  Link,
  Unlink,
  Strikethrough,
  Underline,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { InputGroup, InputGroupInput, InputGroupAddon, InputGroupButton } from '@/components/ui/input-group'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Separator } from '@/components/ui/separator'
import { highlights } from '../../../../../smbot/src/admin/note-contract'
import { isSafePostHref } from '../community/best-practices/postDoc'
import { alignText } from './documentBlocks'
import { blocks } from './documentEditing'
import { icons } from './SlashMenu'

const marks = [
  ['bold', '粗体', Bold],
  ['italic', '斜体', Italic],
  ['underline', '下划线', Underline],
  ['strike', '删除线', Strikethrough],
  ['code', '行内代码', Code],
] as const
const alignments = [
  ['left', '左对齐', AlignLeft, 'L'],
  ['center', '居中对齐', AlignCenter, 'E'],
  ['right', '右对齐', AlignRight, 'R'],
  ['justify', '两端对齐', AlignJustify, 'J'],
] as const
const colors = { yellow: '黄色', green: '绿色', blue: '蓝色', pink: '粉色', violet: '紫色' }
export const mod = /mac|iphone|ipad/i.test(navigator.platform) ? '⌘' : 'Ctrl+'

function LinkTool({ editor, href }: { editor: Editor; href: string }) {
  const [open, setOpen] = useState(false)
  const [url, setUrl] = useState('')
  const value = url.trim()
  const safe = isSafePostHref(value)
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setUrl(href)
        setOpen(next)
      }}
    >
      <PopoverTrigger asChild>
        <Button type="button" size="icon-sm" variant={href ? 'secondary' : 'ghost'} aria-label="链接" title="链接">
          <Link />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="max-w-[calc(100vw-1rem)]"
        sideOffset={10}
        onEscapeKeyDown={() => editor.commands.focus()}
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        <form
          className="flex flex-col gap-1"
          onSubmit={(e) => {
            e.preventDefault()
            if (!safe) return
            editor.chain().focus().setLink({ href: value }).run()
            setOpen(false)
          }}
        >
          <InputGroup>
            <InputGroupAddon>
              <Link />
            </InputGroupAddon>
            <InputGroupInput
              aria-label="链接地址"
              placeholder="粘贴或输入链接"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              aria-invalid={!!value && !safe}
            />
            <InputGroupAddon align="inline-end">
              {href && (
                <InputGroupButton
                  type="button"
                  size="icon-xs"
                  aria-label="移除链接"
                  onClick={() => {
                    editor.chain().focus().unsetLink().run()
                    setOpen(false)
                  }}
                >
                  <Unlink />
                </InputGroupButton>
              )}
              <InputGroupButton type="submit" size="icon-xs" aria-label="应用链接" disabled={!safe}>
                <Check />
              </InputGroupButton>
            </InputGroupAddon>
          </InputGroup>
          {value && !safe && (
            <span role="alert" className="text-xs text-muted-foreground">
              请输入有效的 HTTP 或 HTTPS 地址
            </span>
          )}
        </form>
      </PopoverContent>
    </Popover>
  )
}

function HighlightTool({ editor, color }: { editor: Editor; color?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" size="icon-sm" variant={color ? 'secondary' : 'ghost'} aria-label="高亮" title="高亮">
          <Highlighter />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="w-fit"
        sideOffset={10}
        onEscapeKeyDown={() => editor.commands.focus()}
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        <div className="flex items-center gap-1">
          {highlights.map((c) => (
            <Button
              key={c}
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={colors[c] + '高亮'}
              aria-pressed={color === c}
              onClick={() => {
                editor.chain().focus().setMark('highlight', { color: c }).run()
                setOpen(false)
              }}
            >
              <span className="inline-flex size-5 items-center justify-center rounded-full" data-note-color={c}>
                {color === c && <Check />}
              </span>
            </Button>
          ))}
          <Separator orientation="vertical" />
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label="清除高亮"
            onClick={() => {
              editor.chain().focus().unsetMark('highlight').run()
              setOpen(false)
            }}
          >
            <Ban />
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

export function SelectionTools({ editor }: { editor: Editor }) {
  const state = useEditorState({
    editor,
    selector: ({ editor }) => ({
      level: Number(editor.getAttributes('heading').level) || 0,
      marks: marks.map(([key]) => editor.isActive(key)),
      headings: editor.can().setHeading({ level: 1 }),
      align: editor.getAttributes('heading').textAlign || editor.getAttributes('paragraph').textAlign,
      color: editor.getAttributes('highlight').color,
      href: editor.getAttributes('link').href ?? '',
    }),
  })
  const [key, label] = blocks[state.level]
  const Icon = icons[key]
  const [align, alignLabel, Align] = alignments.find(([key]) => key === state.align) ?? alignments[0]
  return (
    <div role="group" aria-label="选区格式" className="flex flex-wrap items-center gap-0.5">
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger
          asChild
          onPointerDownCapture={(event) => event.currentTarget.focus({ preventScroll: true })}
        >
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="justify-between sm:w-28"
            aria-label={'块类型，' + label}
          >
            <span className="hidden sm:inline">{label}</span>
            <Icon className="sm:hidden" />
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="w-44"
          onEscapeKeyDown={() => editor.commands.focus()}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <DropdownMenuLabel>转换为</DropdownMenuLabel>
          {blocks.slice(0, 4).map(([key, title], i) => {
            const Icon = icons[key]
            return (
              <DropdownMenuItem
                key={key}
                disabled={i > 0 && !state.headings}
                onSelect={() => {
                  if (i === 0) editor.chain().focus().setParagraph().run()
                  else
                    editor
                      .chain()
                      .focus()
                      .setHeading({ level: i as 1 | 2 | 3 })
                      .run()
                }}
              >
                <Icon />
                {title}
                <DropdownMenuShortcut>
                  {mod}
                  {mod === '⌘' ? '⌥' : 'Alt+'}
                  {i}
                </DropdownMenuShortcut>
                {state.level === i && <Check />}
              </DropdownMenuItem>
            )
          })}
        </DropdownMenuContent>
      </DropdownMenu>
      <Separator orientation="vertical" />
      {marks.map(([key, name, Icon], i) => (
        <Button
          type="button"
          key={key}
          size="icon-sm"
          variant={state.marks[i] ? 'secondary' : 'ghost'}
          aria-pressed={state.marks[i]}
          aria-label={name}
          title={name}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleMark(key).run()}
        >
          <Icon />
        </Button>
      ))}
      <Separator orientation="vertical" />
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger
          asChild
          onPointerDownCapture={(event) => event.currentTarget.focus({ preventScroll: true })}
        >
          <Button type="button" size="sm" variant="ghost" aria-label={'对齐方式，' + alignLabel}>
            <Align />
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="w-48"
          onEscapeKeyDown={() => editor.commands.focus()}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <DropdownMenuLabel>对齐方式</DropdownMenuLabel>
          {alignments.map(([key, title, Icon, shortcut]) => (
            <DropdownMenuItem
              key={key}
              onSelect={() => {
                alignText(editor, key)
              }}
            >
              <Icon />
              {title}
              <DropdownMenuShortcut>
                {mod}
                {key === 'justify' ? '' : mod === '⌘' ? '⇧' : 'Shift+'}
                {shortcut}
              </DropdownMenuShortcut>
              {key === align && <Check />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <Separator orientation="vertical" />
      <HighlightTool editor={editor} color={state.color} />
      <LinkTool editor={editor} href={state.href} />
    </div>
  )
}
