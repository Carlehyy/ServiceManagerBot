import { useEffect, useRef, useState } from 'react'
import { Check, CircleAlert, Copy, RefreshCw, ShieldCheck } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import {
  ACP_NAME_MAX, ACP_TARGET_MAX, checkHostSsh, createHostSshKey, hostFormError, hostFormFrom,
  hostTargetText, profilesUsingHost, sanitizeHost, suggestAcpId, trustHostSsh,
  type AcpHost, type AcpHostInput, type AcpHostOs, type AcpWorkspaceView, type HostFormState,
} from './acpWorkspace'
import { errorText } from './policyView'

export function AcpHostForm({ host, workspace, locked, onSave, onCancel }: {
  host: AcpHost | null
  workspace: AcpWorkspaceView
  locked: boolean
  onSave: (next: AcpHostInput) => void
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
    <DialogContent showCloseButton={!locked} className="sm:max-w-[min(36rem,calc(100%-2rem))]">
      <DialogHeader>
        <DialogTitle>{host ? '编辑 SSH 主机' : '新增远程主机'}</DialogTitle>
        <DialogDescription>仅使用远程 SSH。保存后配置服务公钥并确认首次连接指纹，无需在此填写密码或私钥。</DialogDescription>
      </DialogHeader>
      <form className="flex min-w-0 flex-col gap-5" onSubmit={event => { event.preventDefault(); submit() }}>
        <FieldGroup>
          <div className="grid min-w-0 gap-4 sm:grid-cols-[minmax(0,1fr)_10rem]">
            <Field data-disabled={locked || undefined}>
              <FieldLabel htmlFor="acp-host-name">主机名称</FieldLabel>
              <Input id="acp-host-name" value={form.name} disabled={locked} maxLength={ACP_NAME_MAX} placeholder="例如：Windows 开发机" onChange={e => patch({ name: e.target.value })} />
            </Field>
            <Field data-disabled={locked || undefined}>
              <FieldLabel htmlFor="acp-host-os">操作系统</FieldLabel>
              <Select value={form.os} disabled={locked} onValueChange={value => patch({ os: value as AcpHostOs })}>
                <SelectTrigger id="acp-host-os" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent position="popper"><SelectGroup>
                  <SelectItem value="windows">Windows</SelectItem>
                  <SelectItem value="linux">Linux</SelectItem>
                </SelectGroup></SelectContent>
              </Select>
            </Field>
          </div>
          <div className="grid min-w-0 gap-4 sm:grid-cols-[minmax(0,1fr)_9rem]">
            <Field data-disabled={locked || undefined}>
              <FieldLabel htmlFor="acp-host-target">用户名@主机地址</FieldLabel>
              <Input id="acp-host-target" value={form.target} disabled={locked} maxLength={ACP_TARGET_MAX} placeholder="h00914276@192.168.1.10" onChange={e => patch({ target: e.target.value })} />
              <FieldDescription>使用目标操作系统的登录账号，以及 IP 或 DNS 地址；不读取本机 SSH 别名。</FieldDescription>
            </Field>
            <Field data-disabled={locked || undefined}>
              <FieldLabel htmlFor="acp-host-port">端口（可选）</FieldLabel>
              <Input id="acp-host-port" inputMode="numeric" disabled={locked} value={form.port} placeholder="22" onChange={e => patch({ port: e.target.value })} />
            </Field>
          </div>
          {confirm && <Alert variant="warning"><CircleAlert /><AlertTitle>确认修改连接目标</AlertTitle>
            <AlertDescription>这台主机有 {uses} 个助手，修改会立即影响它们的连接。再次点击确认修改。</AlertDescription></Alert>}
          {error && <FieldError>{error}</FieldError>}
        </FieldGroup>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={locked} onClick={onCancel}>取消</Button>
          <Button type="submit" disabled={locked}>{locked && <Spinner data-icon="inline-start" />}{locked ? '保存中…' : confirm ? '确认修改' : host ? '保存主机' : '保存并设置 SSH'}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}

type SshPhase = 'loading' | 'ready' | 'checking' | 'trust' | 'trusting' | 'success'

export function AcpSshSetupDialog({ host, workspaceRevision, onClose, onReady, completeLabel = '完成并检测环境' }: {
  host: AcpHostInput
  workspaceRevision: string
  onClose: () => void
  onReady: () => void
  completeLabel?: string
}) {
  const [phase, setPhase] = useState<SshPhase>('loading')
  const [publicKey, setPublicKey] = useState('')
  const [fingerprint, setFingerprint] = useState('')
  const [revision, setRevision] = useState(workspaceRevision)
  const [message, setMessage] = useState('')
  const [copied, setCopied] = useState(false)
  const sequence = useRef(0)
  const busy = phase === 'loading' || phase === 'checking' || phase === 'trusting'

  const generate = async () => {
    const request = ++sequence.current
    setPhase('loading')
    setMessage('')
    setCopied(false)
    try {
      const result = await createHostSshKey(host.id, workspaceRevision)
      if (request !== sequence.current) return
      setPublicKey(result.publicKey)
      setPhase('ready')
    } catch (error) {
      if (request !== sequence.current) return
      setMessage(errorText(error, '生成 SSH 公钥失败'))
      setPhase('ready')
    }
  }

  useEffect(() => {
    const timer = setTimeout(() => { void generate() }, 0)
    return () => { clearTimeout(timer); sequence.current++ }
  }, [])

  const close = () => {
    sequence.current++
    onClose()
  }

  const check = async () => {
    if (!publicKey) return
    const request = ++sequence.current
    setPhase('checking')
    setMessage('')
    try {
      const result = await checkHostSsh(host.id, workspaceRevision)
      if (request !== sequence.current) return
      if (result.ok) {
        setPhase('success')
      } else {
        setFingerprint(result.fingerprint)
        setRevision(result.revision)
        setPhase('trust')
      }
    } catch (error) {
      if (request !== sequence.current) return
      setMessage(errorText(error, 'SSH 连接检查失败'))
      setPhase('ready')
    }
  }

  const trust = async () => {
    if (!fingerprint) return
    const request = ++sequence.current
    setPhase('trusting')
    setMessage('')
    try {
      await trustHostSsh(host.id, revision, fingerprint)
      if (request !== sequence.current) return
      await check()
    } catch (error) {
      if (request !== sequence.current) return
      setMessage(errorText(error, '信任主机指纹失败'))
      setPhase('trust')
    }
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(publicKey)
      setCopied(true)
      setMessage('')
    } catch {
      setMessage('自动复制失败，请手动选择公钥复制。')
    }
  }

  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent className="sm:max-w-[min(42rem,calc(100%-2rem))]">
      <DialogHeader>
        <DialogTitle>设置 {host.name} 的 SSH 连接</DialogTitle>
        <DialogDescription className="wrap-anywhere">{hostTargetText(host)} · 公钥只用于授权本服务连接目标账号。</DialogDescription>
      </DialogHeader>
      {phase === 'loading' && <div role="status" className="flex items-center justify-center gap-2 py-8 text-muted-foreground"><Spinner />正在生成服务公钥…</div>}
      {publicKey && <FieldGroup>
        <Field>
          <FieldLabel htmlFor="acp-host-public-key">服务公钥</FieldLabel>
          <Textarea id="acp-host-public-key" readOnly value={publicKey} onFocus={event => event.currentTarget.select()} className="font-mono leading-5 wrap-anywhere" />
          <FieldDescription>将完整公钥追加到目标账号的 authorized_keys。Windows 管理员账号可能使用 administrators_authorized_keys。</FieldDescription>
        </Field>
        <div className="flex justify-end"><Button type="button" variant="outline" onClick={() => void copy()}>
          {copied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}{copied ? '已复制' : '复制公钥'}
        </Button></div>
      </FieldGroup>}
      {phase === 'checking' && <p role="status" className="flex items-center gap-2 text-muted-foreground"><Spinner />正在检查 SSH 连接与主机指纹…</p>}
      {(phase === 'trust' || phase === 'trusting') && <Alert variant="warning">
        <ShieldCheck /><AlertTitle>首次连接需要确认主机指纹</AlertTitle>
        <AlertDescription><p>请通过可信渠道核对指纹。只有完全一致时才继续，确认后服务会固定信任此指纹。</p>
          <code className="block font-mono text-xs leading-5 wrap-anywhere">{fingerprint}</code></AlertDescription>
      </Alert>}
      {phase === 'trusting' && <p role="status" className="flex items-center gap-2 text-muted-foreground"><Spinner />正在保存指纹并重新检查…</p>}
      {phase === 'success' && <Alert variant="success"><Check /><AlertTitle>SSH 连接已就绪</AlertTitle>
        <AlertDescription>公钥与主机指纹验证完成，可以继续检测 Agent 运行环境。</AlertDescription></Alert>}
      {message && <Alert variant="destructive"><AlertTitle>SSH 设置未完成</AlertTitle><AlertDescription>{message}</AlertDescription></Alert>}
      <DialogFooter>
        {phase === 'success' ? <Button type="button" onClick={onReady}><Check data-icon="inline-start" />{completeLabel}</Button> : <>
          <Button type="button" variant="ghost" onClick={close}>稍后设置</Button>
          {!publicKey ? <Button type="button" disabled={busy} onClick={() => void generate()}>{busy ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" />}{busy ? '生成中…' : '重新生成公钥'}</Button>
            : phase === 'trust' || phase === 'trusting' ? <Button type="button" disabled={busy} onClick={() => void trust()}>{phase === 'trusting' ? <Spinner data-icon="inline-start" /> : <ShieldCheck data-icon="inline-start" />}{phase === 'trusting' ? '确认中…' : '确认指纹并信任'}</Button>
              : <Button type="button" disabled={busy} onClick={() => void check()}>{phase === 'checking' ? <Spinner data-icon="inline-start" /> : <Check data-icon="inline-start" />}{phase === 'checking' ? '检查中…' : '已配置公钥，检查连接'}</Button>}
        </>}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
