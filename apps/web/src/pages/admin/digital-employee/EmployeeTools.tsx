import { useEffect, useRef, useState } from 'react'
import { ArrowRight, FolderRoot, ArrowUp, Check, ChevronDown, Download, File, Folder, Paperclip, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { api } from '@/lib/api'
import { DIGITAL_EMPLOYEE_PATH, employeeModels, modelLabel, type DigitalEmployeeAgent } from './digitalEmployeeApi'

const agentPath = (id: string) => DIGITAL_EMPLOYEE_PATH + '/agents/' + encodeURIComponent(id)
const errorText = (e: unknown) => e instanceof Error ? e.message : '操作失败，请重试'
type Entry = { name: string; directory: boolean }
type Page = { current: string; parent: string | null; entries: Entry[]; more: boolean }

export function EmployeeFiles({ agent, revision: uploads }: { agent: DigitalEmployeeAgent; revision: number }) {
  const base = agentPath(agent.id) + '/files'
  const [directory, setDirectory] = useState('')
  const [address, setAddress] = useState<string>()
  const [path, setPath] = useState('')
  const [offset, setOffset] = useState(0)
  const [revision, refresh] = useState(0)
  const [page, setPage] = useState<Page>()
  const [error, setError] = useState('')
  const navigate = (next: string, index = 0, target = directory) => {
    setAddress(undefined)
    setDirectory(target)
    setPage(undefined)
    setError('')
    setPath(next)
    setOffset(index)
    refresh(v => v + 1)
  }
  useEffect(() => {
    if (agent.shared || agent.enabled === false) return
    setError('')
    const controller = new AbortController()
    void api<Page>('GET', base + '?' + new URLSearchParams({ ...(directory && { directory }), path, offset: String(offset) }), undefined, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setPage(data) })
      .catch(reason => { if (!controller.signal.aborted) setError(errorText(reason)) })
    return () => controller.abort()
  }, [base, agent.shared, agent.enabled, directory, path, offset, revision, uploads])
  if (agent.shared || agent.enabled === false) return <p className="p-3 text-sm text-muted-foreground">仅助手所有者可在启用后浏览文件。</p>
  const location = address ?? page?.current ?? directory
  return <div className="flex min-h-0 flex-1 flex-col gap-2 p-3">
    <div className="flex items-center gap-1">
      <Button variant="ghost" size="icon-sm" disabled={!page?.parent} aria-label="上一级" title="上一级"
        onClick={() => path ? navigate(path.split('/').slice(0, -1).join('/')) : navigate('', 0, page?.parent ?? '')}><ArrowUp /></Button>
      <Button variant="ghost" size="sm" onClick={() => navigate('', 0, '')}><FolderRoot />回到工作目录</Button>
      <Button variant="ghost" className="ml-auto" size="icon-sm" aria-label="刷新文件" title="刷新文件" onClick={() => navigate(path, offset)}><RefreshCw /></Button>
    </div>
    <form className="flex items-center gap-1" onSubmit={event => {
      event.preventDefault()
      navigate('', 0, location)
    }}>
      <Input className="min-w-0 flex-1" aria-label="目标电脑目录" placeholder="输入绝对路径" title={location}
        value={location} onChange={event => setAddress(event.target.value)} onFocus={event => event.target.select()} />
      <Button variant="outline" type="submit" size="icon-sm" aria-label="前往目录" title="前往目录"><ArrowRight /></Button>
    </form>
    {error ? <div role="alert" className="text-sm">{error}<Button variant="outline" size="sm" onClick={() => navigate(path, offset)}>重试</Button></div>
      : !page ? <Skeleton className="h-16" /> : <>
        <ul className="min-h-0 flex-1 overflow-y-auto">
          {page.entries.map(entry => {
            const full = path ? path + '/' + entry.name : entry.name
            return <li key={entry.name}>
              {entry.directory ? <Button variant="ghost" size="sm" title={entry.name} className="w-full justify-start" onClick={() => navigate(full)}>
                <Folder /><span className="truncate">{entry.name}</span>
              </Button> : <Button variant="ghost" size="sm" className="w-full justify-start" asChild>
                <a href={base + '?' + new URLSearchParams({ ...(directory && { directory }), path: full, download: '1' })} download={entry.name} title={'下载 ' + entry.name}>
                  <File /><span className="truncate">{entry.name}</span><Download className="ml-auto" />
                </a>
              </Button>}
            </li>
          })}
          {!page.entries.length && <li className="text-sm text-muted-foreground">目录为空</li>}
        </ul>
        {(offset > 0 || page.more) && <div className="flex justify-between gap-2">
          <Button size="sm" variant="outline" disabled={!offset} onClick={() => navigate(path, offset - 100)}>上一页</Button>
          <Button size="sm" variant="outline" disabled={!page.more} onClick={() => navigate(path, offset + page.entries.length)}>下一页</Button>
        </div>}
      </>}
  </div>
}

export function ModelPicker({ agent, model, disabled, onChange }: {
  agent: DigitalEmployeeAgent; model?: string; disabled: boolean; onChange: (model: string) => Promise<void>
}) {
  const [ids, setIds] = useState<string[]>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const load = async () => {
    setError('')
    setIds(undefined)
    try { setIds(await employeeModels(agent.id)) }
    catch (e) { setError(errorText(e)) }
  }
  const current = modelLabel(model || agent.defaultModel || '助手默认')
  return <DropdownMenu onOpenChange={open => { if (open) void load() }}>
    <DropdownMenuTrigger asChild>
      <Button type="button" variant="ghost" size="sm" disabled={disabled || saving} aria-label={'切换模型，当前 ' + current} title={current}>
        <span className="max-w-[min(8rem,29vw)] truncate">{current}</span><ChevronDown />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" className="max-h-72 max-w-[85vw] overflow-y-auto">
      <DropdownMenuItem onSelect={() => { setSaving(true); void onChange('').finally(() => setSaving(false)) }}>
        {!model && <Check />}助手默认{agent.defaultModel && ' · ' + modelLabel(agent.defaultModel)}
      </DropdownMenuItem>
      {error ? <DropdownMenuItem onSelect={event => { event.preventDefault(); void load() }}>{error} · 重试</DropdownMenuItem>
        : !ids ? <DropdownMenuItem disabled>读取模型中…</DropdownMenuItem>
          : ids.length === 0 ? <DropdownMenuItem disabled>仅检测到默认模型，请检查电脑上的模型配置</DropdownMenuItem>
            : ids.map(id => <DropdownMenuItem key={id} onSelect={() => { setSaving(true); void onChange(id).finally(() => setSaving(false)) }}>
              {model === id && <Check />}<span className="truncate">{modelLabel(id)}</span>
            </DropdownMenuItem>)}
    </DropdownMenuContent>
  </DropdownMenu>
}

export function AttachFiles({ agent, disabled, onBusy, onAttach }: {
  agent: DigitalEmployeeAgent; disabled: boolean; onBusy: (busy: boolean) => void; onAttach: (path: string) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const upload = async (files: FileList | null) => {
    if (!files?.length) return
    const selection = Array.from(files)
    if (input.current) input.current.value = ''
    onBusy(true)
    try {
      for (const file of selection) {
        if (!file.size || file.size > 32 * 1024 * 1024) throw Error('文件不能为空或超过 32 MiB')
        const data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onerror = () => reject(Error('读取文件失败'))
          reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
          reader.readAsDataURL(file)
        })
        const result = await api<{ path: string }>('POST', agentPath(agent.id) + '/files', { name: file.name, data })
        onAttach(result.path)
      }
    } catch (e) { toast.error(errorText(e)) }
    finally { onBusy(false) }
  }
  return <>
    <Input ref={input} type="file" multiple className="hidden" aria-label="选择附件" onChange={event => void upload(event.target.files)} />
    <Button type="button" variant="ghost" size="icon-sm" disabled={disabled} aria-label="添加附件"
      title="上传到助手工作目录，单个文件不超过 32 MiB" onClick={() => input.current?.click()}><Paperclip /></Button>
  </>
}
