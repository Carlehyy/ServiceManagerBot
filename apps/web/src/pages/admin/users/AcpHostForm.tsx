import { useState } from 'react'
import { CircleAlert } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  ACP_NAME_MAX, ACP_TARGET_MAX, hostFormError, hostFormFrom, profilesUsingHost, sanitizeHost, suggestAcpId,
  type AcpHost, type AcpWorkspaceView, type HostFormState,
} from './acpWorkspace'

export function AcpHostForm({ host, workspace, locked, onSave, onCancel }: {
  host: AcpHost | null
  workspace: AcpWorkspaceView
  locked: boolean
  onSave: (next: AcpHost) => void
  onCancel: () => void
}) {
  const [form, setForm] = useState(() => hostFormFrom(host))
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState(false)
  const uses = host ? profilesUsingHost(workspace.profiles, host.id).length : 0
  const patch = (fields: Partial<HostFormState>) => {
    setForm({ ...form, ...fields })
    setError('')
    setConfirm(false)
  }
  const submit = () => {
    const id = host?.id ?? suggestAcpId(form.name, workspace.hosts.map(item => item.id))
    const next = { ...form, id }
    const message = hostFormError(next, workspace.hosts, host?.id)
    if (message) return setError(message)
    if (uses && !confirm) return setConfirm(true)
    onSave(sanitizeHost(next))
  }
  return <Dialog open onOpenChange={open => { if (!open && !locked) onCancel() }}>
    <DialogContent className="sm:max-w-[min(36rem,calc(100%-2rem))]">
      <DialogHeader>
        <DialogTitle>{host ? '编辑主机' : '新增远程主机'}</DialogTitle>
        <DialogDescription>{form.kind === 'ssh' ? '使用服务账号已信任的 SSH 连接。无需填写密码、密钥或命令。' : '使用本机已安装的 WSL 发行版。'}</DialogDescription>
      </DialogHeader>
      <form className="grid gap-4" onSubmit={event => { event.preventDefault(); submit() }}>
        <div className="grid gap-4 sm:grid-cols-[1fr_9rem]">
          <Field><FieldLabel htmlFor="acp-host-name">主机名称</FieldLabel>
            <Input id="acp-host-name" value={form.name} maxLength={ACP_NAME_MAX} placeholder="例如：开发机" onChange={e => patch({ name: e.target.value })} />
          </Field>
          <Field><FieldLabel htmlFor="acp-host-kind">类型</FieldLabel>
            <Select value={form.kind} onValueChange={value => patch({ kind: value === 'ssh' ? 'ssh' : 'wsl', port: '', target: '' })}>
              <SelectTrigger id="acp-host-kind" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent position="popper"><SelectGroup><SelectItem value="ssh">SSH</SelectItem><SelectItem value="wsl">WSL</SelectItem></SelectGroup></SelectContent>
            </Select>
          </Field>
        </div>
        <div className={form.kind === 'ssh' ? 'grid gap-4 sm:grid-cols-[1fr_9rem]' : ''}>
          <Field><FieldLabel htmlFor="acp-host-target">{form.kind === 'ssh' ? 'SSH 连接目标' : 'WSL 发行版名称'}</FieldLabel>
            <Input id="acp-host-target" value={form.target} maxLength={ACP_TARGET_MAX} placeholder={form.kind === 'ssh' ? '别名或 user@host' : 'Ubuntu-22.04'} onChange={e => patch({ target: e.target.value })} />
          </Field>
          {form.kind === 'ssh' && <Field><FieldLabel htmlFor="acp-host-port">端口（可选）</FieldLabel>
            <Input id="acp-host-port" inputMode="numeric" value={form.port} placeholder="默认端口" onChange={e => patch({ port: e.target.value })} />
          </Field>}
        </div>
        {confirm && <Alert variant="warning">
          <CircleAlert />
          <AlertTitle>确认主机变更</AlertTitle>
          <AlertDescription>这台主机有 {uses} 个助手，修改会立即影响它们的连接。请确认目标无误。</AlertDescription>
        </Alert>}
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter><Button type="button" variant="ghost" disabled={locked} onClick={onCancel}>取消</Button>
          <Button type="submit" disabled={locked}>{confirm ? '确认修改' : host ? '保存主机' : '添加并检测'}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
