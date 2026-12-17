import { useEffect, useReducer, useRef, useState } from 'react'
import { Check, CircleAlert, RefreshCw, ShieldCheck } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { SshFailureNotice, SshSetupSteps, SshTrustNotice } from './AcpSshSetupSteps'
import {
  ACP_NAME_MAX, ACP_TARGET_MAX, checkHostSsh, createHostSshKey, hostFormError, hostFormFrom,
  hostTargetText, profilesUsingHost, sanitizeHost, suggestAcpId, trustHostSsh,
  type AcpHost, type AcpHostInput, type AcpHostOs, type AcpWorkspaceView, type HostFormState,
} from './acpWorkspace'
import { errorText } from './policyView'
import {
  initialSshSetupState, showSshSteps, sshBusy, sshPrimaryAction, sshSetupReducer, type SshPhase,
} from './sshSetupFlow'
import { cn } from '@/lib/utils'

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

const COPY_FAILED = '复制没有成功。点击上方的内容可以全选，再按 Ctrl+C 手动复制。'

export function AcpSshSetupDialog({ host, workspaceRevision, onClose, onReady, completeLabel = '完成并检测环境' }: {
  host: AcpHostInput
  workspaceRevision: string
  onClose: () => void
  onReady: () => void
  completeLabel?: string
}) {
  const [state, dispatch] = useReducer(sshSetupReducer, workspaceRevision, initialSshSetupState)
  const [os, setOs] = useState<AcpHostOs>(host.os)
  const [copyHint, setCopyHint] = useState('')
  const body = useRef<HTMLDivElement>(null)
  const primaryButton = useRef<HTMLButtonElement>(null)
  // 关闭或开始新的请求后，旧请求迟到的结果一律丢弃。
  const sequence = useRef(0)
  const { phase, publicKey, fingerprint, revision, message } = state
  const busy = sshBusy(phase)
  const showSteps = showSshSteps(phase, publicKey)
  const primary = sshPrimaryAction(phase, publicKey)
  const onCopy = (ok: boolean) => setCopyHint(ok ? '' : COPY_FAILED)

  const generate = async () => {
    const request = ++sequence.current
    dispatch({ type: 'generateStarted' })
    try {
      const result = await createHostSshKey(host.id, workspaceRevision)
      if (request === sequence.current) dispatch({ type: 'keyGenerated', publicKey: result.publicKey })
    } catch (error) {
      if (request === sequence.current) dispatch({ type: 'generateFailed', message: errorText(error, '生成 SSH 公钥失败') })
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
    dispatch({ type: 'checkStarted' })
    try {
      const result = await checkHostSsh(host.id, workspaceRevision)
      if (request !== sequence.current) return
      if (result.ok) {
        dispatch({ type: 'connectionReady' })
      } else {
        dispatch({ type: 'trustRequired', fingerprint: result.fingerprint, revision: result.revision })
      }
    } catch (error) {
      if (request === sequence.current) dispatch({ type: 'checkFailed', message: errorText(error, 'SSH 连接检查失败') })
    }
  }

  const trust = async () => {
    if (!fingerprint) return
    const request = ++sequence.current
    dispatch({ type: 'trustStarted' })
    try {
      await trustHostSsh(host.id, revision, fingerprint)
      if (request !== sequence.current) return
      await check()
    } catch (error) {
      if (request === sequence.current) dispatch({ type: 'trustFailed', message: errorText(error, '信任主机指纹失败') })
    }
  }

  const previous = useRef<SshPhase>(phase)
  // 焦点被移到正文上时记下来：同一个按钮恢复可用后把焦点还给它，键盘用户可以直接再按一次。
  const parked = useRef(false)
  useEffect(() => {
    const from = previous.current
    previous.current = phase
    if (from === phase) return
    // 指引第一次出现时把焦点移到正文：键盘用户从第 1 步读起，而不是停在「稍后设置」上。
    if (from === 'loading') { body.current?.focus(); return }
    // 之后各个阶段里，原来聚焦的按钮可能被禁用或替换（例如「确认指纹并信任」换成「已执行，检查连接」）。
    // 浏览器要到下一次绘制才收回禁用按钮上的焦点，所以放到本轮渲染之后判断，并把禁用中的按钮也算作落空。
    const timer = window.setTimeout(() => {
      const active = document.activeElement as HTMLElement | null
      const lost = !active || active === document.body || (active as HTMLButtonElement).disabled === true
      // 与上一阶段是同一个动作（例如检查失败后回到「已执行，检查连接」）且按钮可用时，把焦点还给它。
      const sameAction = primary !== null && primary === sshPrimaryAction(from, publicKey) && !primaryButton.current?.disabled
      if (lost) {
        if (sameAction) { parked.current = false; primaryButton.current?.focus() }
        else { parked.current = true; body.current?.focus() }
      } else if (parked.current && active === body.current && sameAction) {
        parked.current = false
        primaryButton.current?.focus()
      }
    }, 0)
    return () => { clearTimeout(timer) }
  }, [phase])

  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    {/* 指引比一般对话框长：正文单独滚动，页脚的「检查连接」始终留在屏幕内。 */}
    <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col overflow-hidden sm:max-w-[min(46rem,calc(100%-2rem))]">
      <DialogHeader className="shrink-0">
        <DialogTitle className="wrap-anywhere pr-6">设置 {host.name} 的 SSH 连接</DialogTitle>
        <DialogDescription className="wrap-anywhere">
          <span className="block">{hostTargetText(host)}</span>
          <span>在目标电脑执行命令，再回来检查连接。</span>
        </DialogDescription>
      </DialogHeader>
        {/* 没有两步指引时（核对指纹、连接成功、只剩报错）正文自己滚动；有指引时留给指引内部滚动，报错固定在它下方。
            报错里的「目标电脑还没开启 SSH 服务？」展开后比正文还高：报错区自己滚动，高度不超过屏幕的 45%，上面的指引不会被挤没；
            与指引区一样外扩一格再留出内边距，贴边的按钮焦点环不会被滚动容器裁掉。 */}
      <div ref={body} tabIndex={-1}
        className={cn('flex min-h-0 flex-1 flex-col gap-4 outline-none', !showSteps && 'overscroll-contain overflow-y-auto')}>
        {/* 等公钥时按指引的真实版式占位，内容到了不会跳动。 */}
        {phase === 'loading' && <div role="status" className="flex min-h-0 flex-1 flex-col gap-6">
          <span className="sr-only">正在生成服务公钥…</span>
          <div className="flex flex-col gap-3"><Skeleton className="h-5 w-40" /><Skeleton className="h-56 w-full" /><Skeleton className="h-8 w-28" /></div>
          <Skeleton className="h-px w-full" />
          <div className="flex flex-col gap-3"><Skeleton className="h-5 w-40" /><Skeleton className="h-4 w-full" /><Skeleton className="h-8 w-44" /></div>
        </div>}
        {/* 两侧各留出一格并整体外扩一格：贴边的按钮和代码块的焦点环不会被滚动容器裁掉。 */}
        {showSteps && <div className="-m-1 flex min-h-0 min-w-0 flex-1 flex-col gap-6 overflow-y-auto p-1 overscroll-contain">
          <SshSetupSteps host={host} publicKey={publicKey} os={os} onOsChange={setOs} onCopy={onCopy} />
        </div>}
        {(phase === 'trust' || phase === 'trusting') && <div className="shrink-0">
          <SshTrustNotice os={os} fingerprint={fingerprint} onCopy={onCopy} />
        </div>}
        {phase === 'checking' && <p role="status" className="flex shrink-0 items-center gap-2 text-muted-foreground"><Spinner />正在检查 SSH 连接与主机指纹…</p>}
        {phase === 'trusting' && <p role="status" className="flex shrink-0 items-center gap-2 text-muted-foreground"><Spinner />正在保存指纹并重新检查…</p>}
        {phase === 'success' && <Alert variant="success"><Check /><AlertTitle>SSH 连接已就绪</AlertTitle>
          <AlertDescription>公钥与主机指纹验证完成，可以继续检测 Agent 运行环境。</AlertDescription></Alert>}
        {message && <div className="-m-1 max-h-[calc(45dvh+0.5rem)] shrink-0 overflow-y-auto overscroll-contain p-1"><SshFailureNotice host={showSteps ? host : undefined} os={os} message={message} onCopy={onCopy} /></div>}
        {copyHint && <p role="status" className="shrink-0 text-xs text-destructive">{copyHint}</p>}
      </div>
      <DialogFooter className="shrink-0">
        {primary === null ? <Button type="button" onClick={onReady}><Check data-icon="inline-start" />{completeLabel}</Button> : <>
          <Button type="button" variant="outline" onClick={close}>稍后设置</Button>
          {primary === 'regenerate' && <Button ref={primaryButton} type="button" disabled={busy} onClick={() => void generate()}>
            {busy ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" />}{busy ? '生成中…' : '重新生成公钥'}
          </Button>}
          {primary === 'trust' && <Button ref={primaryButton} type="button" disabled={busy} onClick={() => void trust()}>
            {phase === 'trusting' ? <Spinner data-icon="inline-start" /> : <ShieldCheck data-icon="inline-start" />}{phase === 'trusting' ? '确认中…' : '确认指纹并信任'}
          </Button>}
          {primary === 'check' && <Button ref={primaryButton} type="button" disabled={busy} onClick={() => void check()}>
            {phase === 'checking' ? <Spinner data-icon="inline-start" /> : <Check data-icon="inline-start" />}{phase === 'checking' ? '检查中…' : '已执行，检查连接'}
          </Button>}
        </>}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
