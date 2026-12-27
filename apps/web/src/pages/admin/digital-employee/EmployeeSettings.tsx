import { useRef, useState } from 'react'
import { KeyRound, Monitor, Pencil, SlidersHorizontal } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { assistantFields } from '../users/AcpWorkspacePanels'
import { ACP_NAME_MAX } from '../users/acpWorkspace'
import { AvatarField, EmployeeAvatar } from './EmployeeAvatar'
import { canViewConfig, ConfigSection, EmployeeConfig } from './EmployeeConfig'
import { employeeAgentBlock } from './employeeRoster'
import type { DigitalEmployeeAgent } from './digitalEmployeeApi'
import type { useEmployeeSettings } from './useEmployeeSettings'

export function EmployeeSettings({ agent, settings }: {
  agent: DigitalEmployeeAgent; settings: ReturnType<typeof useEmployeeSettings>
}) {
  const [details, setDetails] = useState(false)
  const [environment, setEnvironment] = useState(false)
  const [identity, setIdentity] = useState(false)
  const akInput = useRef<HTMLInputElement>(null)
  const skInput = useRef<HTMLInputElement>(null)
  const { current, edit, saving, error, dirty, retry, cancel, save } = settings
  if (!current) return <div className="flex flex-col gap-3 p-4">
    {error ? <><FieldError role="alert">{error}</FieldError>
      <Button type="button" variant="outline" size="sm" onClick={retry}>重试</Button></>
      : <div role="status" aria-label="正在读取助手配置" className="grid gap-4">
        <Skeleton className="h-12" /><Skeleton className="h-24" /><Skeleton className="h-16" />
      </div>}
  </div>
  const { workspace, profile, draft: { form, avatar, ak, sk } } = current
  const fields = assistantFields({
    compact: true, workspace, profile, saving, form, setForm: form => edit({ form }),
    ak, sk, setAk: ak => edit({ ak }), setSk: sk => edit({ sk }), akInput, skInput,
  })
  const host = workspace.hosts.find(item => item.id === form.hostId)
  const preset = workspace.presets.find(item => item.id === form.preset)
  const contact = { ...agent, online: fields.connected }
  const block = employeeAgentBlock(contact)
  const changedRuntime = form.hostId !== profile.hostId || form.preset !== profile.preset
  const editDetails = () => setDetails(open => !open)
  const label = details ? '收起助手详情' : '编辑头像和名称'
  return <form className="flex min-h-0 min-w-0 flex-1 flex-col text-sm wrap-anywhere"
    onSubmit={event => {
      event.preventDefault()
      if (fields.credentialsError) {
        setIdentity(true)
        requestAnimationFrame(() => (ak.trim() ? skInput : akInput).current?.focus())
        return
      }
      void save()
    }}>
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain p-4">
      <div className="flex min-w-0 items-center gap-2">
        <Button type="button" variant="ghost" size="icon-lg" title="编辑头像" aria-label="编辑头像" onClick={editDetails}>
          <EmployeeAvatar size="sm" agent={avatar ? { ...agent, avatar: { ...avatar, revision: avatar.revision ?? '', image: avatar.image === undefined && agent.avatar?.image } } : agent}
            photo={avatar?.image ?? undefined} />
        </Button>
        <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
          <Button type="button" variant="ghost" size="sm" className="max-w-full" onClick={editDetails}>
            <span className="truncate font-semibold" title={form.name}>{form.name || '填写助手名称'}</span>
          </Button>
          <Badge className="ms-2" variant={block ? 'outline' : 'success-light'}>{block === 'disabled' ? '已停用' : block ? '离线' : '在线'}</Badge>
        </div>
        <Button type="button" size="icon-sm" variant="outline" aria-label={label} title={label} aria-expanded={details} onClick={editDetails}>
          <Pencil />
        </Button>
      </div>
      {details && <>
        <Field><FieldLabel htmlFor="assistant-name">助手名称</FieldLabel>
          <Input id="assistant-name" value={form.name} maxLength={ACP_NAME_MAX} disabled={saving}
            onChange={event => edit({ form: { ...form, name: event.target.value } })} />
        </Field>
        <AvatarField hidePreview agent={agent} value={avatar} change={avatar => edit({ avatar })} disabled={saving} />
        <p className="text-xs text-muted-foreground">助手 ID　{profile.id}</p>
      </>}
      <ConfigSection title="基本配置" icon={SlidersHorizontal} defaultOpen>
        {fields.model}
        {fields.directory}
      </ConfigSection>
      <ConfigSection title="运行环境" icon={Monitor} defaultOpen detail={changedRuntime && <Badge variant="outline">待保存</Badge>}>
        {environment ? fields.environment : <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-2">
          <dt className="text-muted-foreground">电脑</dt><dd className="text-end">{host?.name || '未绑定'}</dd>
          <dt className="text-muted-foreground">Agent</dt><dd className="text-end">{preset?.name || form.preset || '未选择'}</dd>
        </dl>}
        <Button type="button" variant="outline" size="sm" aria-expanded={environment} onClick={() => setEnvironment(value => !value)}>
          {environment ? '收起编辑' : <><Pencil />编辑运行环境</>}
        </Button>
      </ConfigSection>
      {canViewConfig(agent) && !changedRuntime && <EmployeeConfig agent={contact} workspace={workspace} />}
      <ConfigSection title="WeLink 身份" icon={KeyRound} open={identity} onOpenChange={setIdentity}
        detail={<Badge variant={fields.credentialsUnavailable ? 'warning-light' : profile.welinkConfigured ? 'success-light' : 'outline'}>
          {fields.credentialsUnavailable ? '状态不可读' : ak || sk ? '待保存' : profile.welinkConfigured ? '已配置' : '未配置'}
        </Badge>}>
        {fields.identity}
      </ConfigSection>
    </div>
    {dirty && <div className="flex shrink-0 flex-col gap-2 border-t p-3">
      {error && <FieldError role="alert">{error}</FieldError>}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => {
          cancel()
          setDetails(false)
          setEnvironment(false)
          setIdentity(false)
        }}>取消</Button>
        <Button type="submit" size="sm" disabled={saving}>{saving ? '保存中…' : '保存配置'}</Button>
      </div>
    </div>}
  </form>
}
