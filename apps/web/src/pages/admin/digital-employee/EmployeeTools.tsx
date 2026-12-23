import { island } from '@/lib/island'
import { EmployeeCatalogContext } from './useEmployeeCatalog'
import { useContext, useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Paperclip } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { api } from '@/lib/api'
import { DIGITAL_EMPLOYEE_PATH, modelLabel, type DigitalEmployeeAgent } from './digitalEmployeeApi'

const agentPath = (id: string) => DIGITAL_EMPLOYEE_PATH + '/agents/' + encodeURIComponent(id)
const errorText = (e: unknown) => e instanceof Error ? e.message : '操作失败，请重试'

type ModelProps = {
  agent: DigitalEmployeeAgent; model?: string; disabled: boolean; onChange: (model: string) => Promise<void>
}

export function ModelItems({ agent, model, disabled, onChange }: ModelProps) {
  const catalog = useContext(EmployeeCatalogContext)
  const { ids, error, started } = catalog?.state ?? {}
  const defaultModel = agent.defaultModel || catalog?.state?.defaultModel
  const refresh = catalog?.refresh
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    if (!started || error) return
    if (ids) {
      if (Date.now() - started >= 60_000) refresh?.()
      return
    }
    const update = () => setElapsed(Math.floor((Date.now() - started) / 1000))
    update()
    const timer = window.setInterval(update, 1000)
    return () => clearInterval(timer)
  }, [started, ids, error, refresh])
  return <>
    <DropdownMenuItem disabled={disabled} onSelect={() => void onChange('')}>
      <span className="min-w-0 flex-1 whitespace-normal wrap-anywhere" title={defaultModel}>
        助手默认{defaultModel && ' · ' + modelLabel(defaultModel)}
      </span>
      {!model && <Check aria-label="当前选择" />}
    </DropdownMenuItem>
    {!catalog?.state ? <DropdownMenuItem disabled>正在准备模型列表…</DropdownMenuItem>
      : error ? <DropdownMenuItem onSelect={event => { event.preventDefault(); refresh?.() }}>{error} · 重试</DropdownMenuItem>
      : !ids ? <DropdownMenuItem disabled>读取模型中…{elapsed >= 2 && ` 已等待 ${elapsed} 秒，最多 30 秒`}</DropdownMenuItem>
        : ids.length === 0 ? <DropdownMenuItem disabled>仅检测到默认模型，请检查电脑上的模型配置</DropdownMenuItem>
          : ids.map(id => <DropdownMenuItem key={id} title={id} disabled={disabled} onSelect={() => void onChange(id)}>
            <span className="min-w-0 flex-1 whitespace-normal wrap-anywhere">{modelLabel(id)}</span>
            {model === id && <Check aria-label="当前选择" />}
          </DropdownMenuItem>)}
  </>
}

export function ModelPicker({ agent, model, disabled, onChange }: ModelProps) {
  const [saving, setSaving] = useState(false)
  const catalog = useContext(EmployeeCatalogContext)?.state
  const selected = model || agent.defaultModel || catalog?.defaultModel
  const current = selected ? modelLabel(selected) : catalog && !catalog.ids && !catalog.error ? '读取模型中…' : '助手默认'
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button type="button" variant="ghost" size="sm" disabled={disabled || saving} aria-label={'切换模型，当前 ' + current} className="max-w-full" title={model ? current : selected ? '助手默认 · ' + current : current}>
        <span className={island ? 'truncate' : 'max-w-[min(11rem,32vw)] truncate @min-[640px]:max-w-56'}>{current}</span><ChevronDown />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" collisionPadding={12}
      className="w-max min-w-[min(14rem,85vw)] max-w-[min(26rem,calc(100vw-24px))] max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto">
      <ModelItems key={agent.id} agent={agent} model={model} disabled={disabled || saving} onChange={id => {
        setSaving(true)
        return onChange(id).finally(() => setSaving(false))
      }} />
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
