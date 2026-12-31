import { useEffect, useReducer, useRef, useState, type ReactNode } from 'react'
import { IconTile } from '@/components/reui/icon-tile'
import { Laptop, Check, Copy, RefreshCw, ShieldCheck, Wifi } from 'lucide-react'
import { CodeWindow } from '@/components/layout'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { copyText } from '@/lib/clipboard'
import {
  ACP_HOST_NAME_MAX, createAcpPairing, daemonErrorText, getAcpPairing,
  type AcpDaemonInfo, type AcpHost,
} from './acpWorkspace'
import {
  initialPairingState, pairingBusy, pairingNameError, pairingPrimaryAction, pairingReducer, pairingStatusText,
  type PairingState,
} from './acpPairingFlow'

/** 只在对话框打开期间轮询，3 秒一次足够让电脑上线后立刻看到结果。 */
export const PAIRING_POLL_MS = 3000

const COPY_FAILED = '复制没有成功。点击上面的命令可以全选，再按 Ctrl+C 手动复制。'

/**
 * 对话框的纯展示层：三个分支（通道未启用 / 第一步填名称 / 第二步等待上线）都在这里，
 * 状态由外面传进来，因此每个分支都能直接用静态渲染测试覆盖。
 */
export function AcpPairingPanel({ state, daemon, repairName, platform, copied, copyHint, onNameChange, onGenerate, onCopy, onClose }: {
  platform?: ReactNode
  state: PairingState
  daemon: AcpDaemonInfo
  /** 重新配对时传入电脑名称；添加新电脑为 null。 */
  repairName?: string | null
  copied: boolean
  copyHint: string
  onNameChange: (name: string) => void
  onGenerate: () => void
  onCopy: () => void
  onClose: () => void
}) {
  const { phase, name, pairingCode, installCommand, message, expiresAt } = state
  const busy = pairingBusy(phase)
  const primary = pairingPrimaryAction(phase)
  const nameError = name.trim() ? pairingNameError(name) : null
  return <>
    <DialogHeader className="shrink-0">
      <div className="flex items-center gap-3 pe-7 text-start">
        <IconTile size="sm" variant="frame"><Laptop /></IconTile>
        <div className="min-w-0">
          <DialogTitle>{repairName ? '重新配对电脑' : '添加电脑'}</DialogTitle>
          <DialogDescription className="wrap-anywhere">{repairName
            ? `为「${repairName}」生成新的安装命令，配对成功后助手绑定保留。`
            : '在要添加的电脑上执行一条命令，Daemon 会自动连接平台。'}</DialogDescription>
        </div>
      </div>
    </DialogHeader>
    <div className="-mx-1 min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 py-1">
      {!daemon.pairingEnabled ? <Alert variant="warning">
        <ShieldCheck />
        <AlertTitle>Daemon 接入未启用</AlertTitle>
        <AlertDescription className="wrap-anywhere">{daemon.disabledReason ?? '平台还没有开启 Daemon 接入，暂时不能添加电脑。'}</AlertDescription>
      </Alert> : phase === 'idle' ? <Field data-invalid={Boolean(nameError) || undefined}>
        <FieldLabel htmlFor="acp-pairing-name">电脑名称</FieldLabel>
        <Input id="acp-pairing-name" value={name} maxLength={ACP_HOST_NAME_MAX} placeholder="例如：我的工作电脑"
          aria-invalid={Boolean(nameError) || undefined}
          onChange={event => onNameChange(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) onGenerate() }} />
        <FieldDescription>添加后，你的超级助理可在此电脑上读写文件，按你的任务自动生成并执行命令，无需逐条确认。可在「我的电脑」撤销授权。</FieldDescription>
        {nameError && <FieldError>{nameError}</FieldError>}
      </Field> : <div className="flex min-w-0 flex-col gap-3">
        {phase === 'waiting' && <>
          {!repairName && <p className="text-sm">在本人电脑上安装即授权超级助理以当前系统账号执行命令和传输文件。</p>}
          {platform}
          <CodeWindow>{installCommand}</CodeWindow>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" disabled={!installCommand} onClick={onCopy}>
              {copied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}{copied ? '已复制' : '复制命令'}
            </Button>
            {pairingCode && <p className="text-xs text-muted-foreground">配对码 <code className="font-mono text-foreground">{pairingCode}</code></p>}
          </div>
          <p className="text-sm leading-6 text-muted-foreground">{installCommand && installCommand === state.posixCommand
            ? '在终端执行。Mac 可使用 ChatGPT 自带的 Node.js，登录后自动运行 Daemon，正常打开 Codex 即可同步本人会话。Linux 需要 Node.js 22.13 或更高版本和 curl，请保持终端打开。'
            : '在要添加的电脑上打开 PowerShell，粘贴上面的命令并回车。安装完成后会自动连接，本页面可以关闭。'}</p>
          {copyHint && <p role="status" className="text-xs text-destructive">{copyHint}</p>}
        </>}
        {phase === 'generating' && <p role="status" aria-live="polite" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner />{pairingStatusText(phase, name)}
        </p>}
        {phase === 'waiting' && <div role="status" aria-live="polite" className="flex flex-wrap items-center justify-between gap-2">
          <p className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner />{pairingStatusText(phase, name)}</p>
          {expiresAt > 0 && <p className="text-xs text-muted-foreground">配对码 15 分钟内有效、只能使用一次；关闭窗口后仍然有效，到期自动作废</p>}
        </div>}
        {phase === 'paired' && <Alert variant="success">
          <Wifi />
          <AlertTitle>{pairingStatusText(phase, name)}</AlertTitle>
          <AlertDescription>电脑已出现在「我的电脑」列表中，可以关闭此窗口。</AlertDescription>
        </Alert>}
        {phase === 'expired' && <Alert variant="warning">
          <RefreshCw />
          <AlertTitle>配对码已过期</AlertTitle>
          <AlertDescription>{message || '请重新生成安装命令。'}</AlertDescription>
        </Alert>}
        {phase === 'failed' && <Alert variant="destructive">
          <RefreshCw />
          <AlertTitle>安装命令生成失败</AlertTitle>
          <AlertDescription className="wrap-anywhere">{message}</AlertDescription>
        </Alert>}
      </div>}
    </div>
    <DialogFooter>
      {!daemon.pairingEnabled || primary === null
        ? <Button type="button" variant="ghost" onClick={onClose}>关闭</Button>
        : <>
          {primary !== 'done' && <Button type="button" variant="ghost" onClick={onClose}>取消</Button>}
          {primary === 'generate' && <Button type="button" disabled={busy || Boolean(nameError) || !name.trim()} onClick={onGenerate}>
            {busy ? <Spinner data-icon="inline-start" /> : <ShieldCheck data-icon="inline-start" />}授权并生成安装命令
          </Button>}
          {primary === 'regenerate' && <Button type="button" onClick={onGenerate}>
            <RefreshCw data-icon="inline-start" />重新生成
          </Button>}
          {primary === 'retry' && <Button type="button" onClick={onGenerate}>
            <RefreshCw data-icon="inline-start" />重试
          </Button>}
          {primary === 'done' && <Button type="button" onClick={onClose}>完成</Button>}
        </>}
    </DialogFooter>
  </>
}

/**
 * 添加电脑 / 重新配对对话框。
 * 第一步填电脑名称，第二步展示后端下发的安装命令并轮询配对状态；`host` 存在时直接进入第二步。
 * 中途关闭不需要确认：配对码到期自动失效，若稍后仍配对成功，刷新后列表里会出现这台电脑。
 */
export function AcpPairingDialog({ host, daemon, onClose, onPaired }: {
  /** 重新配对时传入现有电脑；添加新电脑时为 null。 */
  host?: AcpHost | null
  daemon: AcpDaemonInfo
  onClose: () => void
  /** 配对成功（或重新配对成功）后刷新工作区。 */
  onPaired: () => void | Promise<void>
}) {
  // 重新配对一打开就停在第二步，避免第一步的输入框闪一下。
  const [state, dispatch] = useReducer(pairingReducer, host, repair => repair
    ? { ...initialPairingState(repair.name), phase: 'generating' as const }
    : initialPairingState())
  const [unix, setUnix] = useState(Boolean(host && host.os !== 'windows'))
  const [copied, setCopied] = useState(false)
  const [copyHint, setCopyHint] = useState('')
  const sequence = useRef(0)
  const notified = useRef(false)
  const { phase, name, pairingCode } = state

  const generate = async () => {
    const trimmed = name.trim()
    if (pairingNameError(trimmed)) return
    const request = ++sequence.current
    dispatch({ type: 'generateStarted' })
    try {
      const pairing = await createAcpPairing(host ? { hostId: host.id } : { name: trimmed, assistantControl: true })
      if (request === sequence.current) dispatch({ type: 'generated', pairing })
    } catch (error) {
      if (request === sequence.current) dispatch({ type: 'generateFailed', message: daemonErrorText(error, '生成安装命令失败') })
    }
  }

  // 重新配对跳过第一步；新建电脑先让用户填名称。
  useEffect(() => {
    if (!host || !daemon.pairingEnabled) return
    const timer = window.setTimeout(() => { void generate() }, 0)
    return () => { window.clearTimeout(timer); sequence.current++ }
  }, [])

  // 轮询只在等待阶段进行；轮询本身失败不打断等待，下一次自动重试。
  useEffect(() => {
    if (phase !== 'waiting' || !pairingCode) return
    const timer = window.setInterval(() => {
      const request = sequence.current
      getAcpPairing(pairingCode)
        .then(status => {
          if (request === sequence.current) dispatch({ type: 'status', state: status.state, now: Date.now() })
        })
        .catch(() => { /* 网络抖动下继续等待，3 秒后重试 */ })
    }, PAIRING_POLL_MS)
    return () => window.clearInterval(timer)
  }, [phase, pairingCode])

  // 配对成功后立刻刷新工作区，关闭对话框时列表已经是最新的。
  useEffect(() => {
    if (phase !== 'paired' || notified.current) return
    notified.current = true
    void onPaired()
  }, [phase, onPaired])

  const posix = Boolean(state.posixCommand && (unix || !state.installCommand))
  const installCommand = posix ? state.posixCommand! : state.installCommand
  const copy = async () => {
    if (!installCommand) return
    const ok = await copyText(installCommand)
    setCopied(ok)
    setCopyHint(ok ? '' : COPY_FAILED)
  }

  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="flex flex-col overflow-hidden sm:max-w-[min(40rem,calc(100%-2rem))]">
      <AcpPairingPanel platform={state.posixCommand && state.installCommand && !host && <div className="flex gap-2">
        {[false, true].map(value => <Button key={String(value)} size="sm" variant={posix === value ? 'secondary' : 'ghost'} aria-pressed={posix === value}
          onClick={() => { setUnix(value); setCopied(false); setCopyHint('') }}>{value ? 'macOS / Linux' : 'Windows'}</Button>)}
      </div>}
        state={{ ...state, installCommand }} daemon={daemon} repairName={host?.name ?? null} copied={copied} copyHint={copyHint}
        onNameChange={value => dispatch({ type: 'nameChanged', name: value })} onGenerate={() => void generate()}
        onCopy={() => void copy()} onClose={onClose} />
    </DialogContent>
  </Dialog>
}
