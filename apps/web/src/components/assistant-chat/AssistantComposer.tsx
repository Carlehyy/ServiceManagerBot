import type { RefObject, ReactNode } from 'react'
import { AtSign, FileText, FolderOpen, ListChecks, Monitor } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/reui/badge'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { PromptComposerDocked, type DockedAttachment } from '@/components/uistacks/prompt-composer-docked'
import type { Space } from '../personal-assistant'

export function AssistantComposer({ input, full, busy, running, readOnly, model, name, draft, edit, send, stop, preventSend, file, folder,
  toggleFiles, removeFile, hasMedia, computer, plugins = [], plugin, selectPlugin, follow, removeFollow, context }: {
  input: RefObject<HTMLTextAreaElement | null>; full: boolean; busy: boolean; running: boolean; readOnly: boolean
  model: string; name: string; draft: string; edit: (text: string) => void; send: () => void; stop: () => void
  preventSend?: boolean; folder?: boolean; hasMedia?: boolean; file: string; toggleFiles: () => void; removeFile: () => void; computer: () => void
  plugins: Space['plugins']; plugin: string; selectPlugin: (id: string) => void
  follow?: string; removeFollow: () => void; context: ReactNode
}) {
  const attachments: DockedAttachment[] = []
  if (file) attachments.push({ id: 'file', name: file, icon: folder ? <FolderOpen /> : <FileText />, removeLabel: (folder ? '移除范围 ' : '移除附件') + file })
  else if (plugin) attachments.push({ id: 'plugin', name: plugins.find(p => p.id === plugin)?.name ?? '插件已失效', icon: <AtSign />, removeLabel: '移除插件' })
  else if (follow) attachments.push({ id: 'follow', name: '跟进 · ' + follow, icon: <ListChecks />, removeLabel: '取消关联' })

  function choose(id: string) {
    if (busy) return
    edit(draft.replace(/@$/u, ''))
    selectPlugin(id)
    input.current?.focus()
  }
  const available = !hasMedia && !file && !plugin && plugins.length > 0
  return <div className="assistant-composer flex min-w-0 shrink-0 flex-col gap-2">
    {available && draft.endsWith('@') && !busy &&
      <div className="flex max-h-24 flex-wrap gap-2 overflow-auto p-1" role="group" aria-label="选择插件">
        {plugins.map(p => <Button key={p.id} type="button" size="sm" variant="outline" onClick={() => choose(p.id)}>{p.name}</Button>)}
      </div>}
    <PromptComposerDocked inputRef={input} value={running ? '' : draft} onValueChange={edit}
      size={full ? 'default' : 'compact'} streaming={running} disabled={busy} submitDisabled={!model || !!preventSend}
      placeholder={running ? '正在处理…' : '发消息给' + (name || '超级助理') + '…'} maxLength={4096}
      attachments={attachments} onRemoveAttachment={id => {
        if (busy) return
        if (id === 'file') removeFile()
        else if (id === 'plugin') selectPlugin('')
        else if (id === 'follow') removeFollow()
      }}
      onSubmit={send} onStop={stop} onAttach={toggleFiles} trailing={context}
      tools={<>
        <Button type="button" variant="ghost" size="sm" aria-label="我的电脑" title={folder ? "请先移除个人目录选择" : "我的电脑"} disabled={folder} onClick={computer}>
          <Monitor /><span className="hidden @[400px]/bar:inline">我的电脑</span>
        </Button>
        {available && <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="sm" aria-label="指定插件" title="指定插件" disabled={busy}>
              <AtSign /><span className="hidden @[400px]/bar:inline">插件</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" onCloseAutoFocus={event => {
            if (document.activeElement === input.current) event.preventDefault()
          }}>
            {plugins.map(p => <DropdownMenuItem key={p.id} onSelect={() => choose(p.id)}>{p.name}</DropdownMenuItem>)}
          </DropdownMenuContent>
        </DropdownMenu>}
        {readOnly && <Badge variant="outline">临时只读</Badge>}
      </>} />
    {!model && <p role="status" className="text-center text-xs text-muted-foreground">请先在超级助理设置中选择对话模型</p>}
  </div>
}
