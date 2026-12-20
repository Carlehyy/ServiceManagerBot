/**
 * 成员知识库的弹窗：
 * - PrivatePassphraseDialog：设置口令（建库并解锁）、解锁、修改口令。口令只存在于这份表单的状态里，
 *   弹窗关闭即销毁；不写浏览器存储，不进地址栏。
 * - SharedUploadDialog：上传到共享库前确认可见范围。
 * - RemoveDocumentDialog：删除资料的危险确认。
 */
import { useEffect, useState, type ComponentProps, type FormEvent } from 'react'
import { KeyRound, Trash2, TriangleAlert, Upload } from 'lucide-react'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { RequiredMark } from '@/components/required-mark'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import type { KnowledgeDocument } from './memberApi'
import {
  formatBytes, PASSPHRASE_MAX, PASSPHRASE_MIN, passphraseChangeProblem, passphraseProblem,
  passphraseSetupProblem, PRIVATE_UNLOCK_MINUTES, type PassphraseProblem,
} from './memberFlow'

/** 服务端拒绝的结果：code 用于决定显示在哪个字段，message 已经是本地文案。 */
export interface DialogError {
  code: string
  message: string
}

type CloseAutoFocus = ComponentProps<typeof DialogContent>['onCloseAutoFocus']

function PassphraseField({ id, label, value, autoComplete, error, description, disabled, onChange }: {
  id: string
  label: string
  value: string
  autoComplete: string
  error: string
  description?: string
  disabled: boolean
  onChange: (value: string) => void
}) {
  return <Field data-invalid={Boolean(error)}>
    <FieldLabel htmlFor={id}>{label}<RequiredMark /></FieldLabel>
    <Input
      id={id}
      type="password"
      required
      autoComplete={autoComplete}
      autoCapitalize="none"
      spellCheck={false}
      value={value}
      disabled={disabled}
      aria-invalid={Boolean(error)}
      aria-describedby={error ? `${id}-error` : description ? `${id}-help` : undefined}
      onChange={event => onChange(event.target.value)}
    />
    {error
      ? <FieldError id={`${id}-error`}>{error}</FieldError>
      : description ? <FieldDescription id={`${id}-help`}>{description}</FieldDescription> : null}
  </Field>
}

export type PrivateDialogMode = 'setup' | 'unlock' | 'change'

export interface PrivatePassphraseValues {
  currentPassphrase: string
  passphrase: string
}

export function PrivatePassphraseDialog({ mode, open, busy, error, returnFocusTo, onCloseAutoFocus, onOpenChange, onSubmit, onClearError }: {
  mode: PrivateDialogMode
  open: boolean
  busy: boolean
  error: DialogError | null
  /** 触发按钮已经换掉时（设置口令、解锁成功）的焦点去处。 */
  returnFocusTo?: () => HTMLElement | null
  onCloseAutoFocus?: CloseAutoFocus
  onOpenChange: (open: boolean) => void
  onSubmit: (values: PrivatePassphraseValues) => void
  onClearError: () => void
}) {
  return <Dialog open={open} onOpenChange={next => { if (!next && busy) return; onOpenChange(next) }}>
    {/* 只在打开时挂载内容：口令只存在于这份表单的状态里，关闭即随之销毁。 */}
    {open && <DialogContent
      className="sm:max-w-md"
      showCloseButton={!busy}
      aria-busy={busy}
      returnFocusTo={returnFocusTo}
      onCloseAutoFocus={onCloseAutoFocus}
      onEscapeKeyDown={event => { if (busy) event.preventDefault() }}
      onInteractOutside={event => { if (busy) event.preventDefault() }}
    >
      <PrivatePassphraseForm mode={mode} busy={busy} error={error} onCancel={() => onOpenChange(false)} onSubmit={onSubmit} onClearError={onClearError} />
    </DialogContent>}
  </Dialog>
}

function PrivatePassphraseForm({ mode, busy, error, onCancel, onSubmit, onClearError }: {
  mode: PrivateDialogMode
  busy: boolean
  error: DialogError | null
  onCancel: () => void
  onSubmit: (values: PrivatePassphraseValues) => void
  onClearError: () => void
}) {
  const [passphrase, setPassphrase] = useState('')
  const [confirm, setConfirm] = useState('')
  const [currentPassphrase, setCurrentPassphrase] = useState('')
  const [problem, setProblem] = useState<PassphraseProblem | null>(null)

  const setup = mode === 'setup'
  const change = mode === 'change'
  const rejected = error?.code === 'invalid_passphrase'
  const reused = error?.code === 'passphrase_reused'

  // 解锁被拒：输错的口令清掉，原因显示在字段上，重新输入。
  useEffect(() => {
    if (mode === 'unlock' && rejected) setPassphrase('')
  }, [mode, rejected])

  // 设置或修改时，「与登录密码相同」是口令字段自己的问题，显示在字段上。
  const passphraseError = problem?.field === 'passphrase'
    ? problem.message
    : mode === 'unlock' && rejected
      ? '口令不正确，请重新输入'
      : mode !== 'unlock' && reused && error ? error.message : ''
  // 修改时同一个错误码分不清是当前口令还是新口令的问题：说明两种可能，不猜。
  const formError = !error || passphraseError
    ? ''
    : change && rejected ? '当前口令不正确，或新口令不符合要求。请检查后重试' : error.message

  const edit = (set: (value: string) => void) => (value: string) => {
    set(value)
    setProblem(null)
    onClearError()
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const own = passphraseProblem(passphrase)
    const found = setup
      ? passphraseSetupProblem(passphrase, confirm)
      : change
        ? passphraseChangeProblem(currentPassphrase, passphrase, confirm)
        : own ? { field: 'passphrase' as const, message: own } : null
    if (found) {
      setProblem(found)
      return
    }
    onSubmit({ currentPassphrase, passphrase })
  }

  const title = setup ? '为你的私人知识库设置口令' : change ? '修改口令' : '解锁我的知识库'
  const description = setup
    ? `一人一库，只有你自己可见。设置一个独立于登录密码的口令，提交后就会为你创建并解锁私人知识库，解锁后 ${PRIVATE_UNLOCK_MINUTES} 分钟内保持解锁。`
    : change
      ? `修改后知识库会重新锁定，需要用新口令解锁；新口令同样独立于登录密码，忘记后无法找回。`
      : `解锁后 ${PRIVATE_UNLOCK_MINUTES} 分钟内保持解锁，到期或退出登录后自动锁定。`

  return <form noValidate className="flex flex-col gap-4" onSubmit={submit}>
    <DialogHeader>
      <DialogTitle>{title}</DialogTitle>
      <DialogDescription>{description}</DialogDescription>
    </DialogHeader>

    {setup && <Alert variant="warning">
      <TriangleAlert aria-hidden />
      <AlertTitle>忘记口令后无法找回</AlertTitle>
      <AlertDescription>平台只保存口令的校验值，平台管理员也无法代为重置。请换一个你记得住的新口令。</AlertDescription>
    </Alert>}
    {!setup && !change && <p className="text-xs text-muted-foreground">忘记口令后无法找回，平台管理员也不能代为重置。</p>}

    <FieldGroup className="gap-4">
      {change && <PassphraseField
        id="knowledge-passphrase-current"
        label="当前口令"
        value={currentPassphrase}
        autoComplete="current-password"
        error={problem?.field === 'current' ? problem.message : ''}
        disabled={busy}
        onChange={edit(setCurrentPassphrase)}
      />}
      <PassphraseField
        id="knowledge-passphrase"
        label={change ? '新口令' : '口令'}
        value={passphrase}
        autoComplete={setup || change ? 'new-password' : 'current-password'}
        error={passphraseError}
        description={change
          ? `${PASSPHRASE_MIN} 到 ${PASSPHRASE_MAX} 个字符，不要与登录密码或当前口令相同。`
          : `${PASSPHRASE_MIN} 到 ${PASSPHRASE_MAX} 个字符，不要复用登录密码。`}
        disabled={busy}
        onChange={edit(setPassphrase)}
      />
      <PassphraseField
        id="knowledge-passphrase-confirm"
        label={change ? '确认新口令' : '确认口令'}
        value={confirm}
        autoComplete={setup || change ? 'new-password' : 'current-password'}
        error={problem?.field === 'confirm' ? problem.message : ''}
        disabled={busy}
        onChange={edit(setConfirm)}
      />
    </FieldGroup>

    {setup && <p className="text-xs text-muted-foreground">
      设置后立即解锁，平台只保存口令的校验值。之后可以随时手动锁定，也可以凭当前口令修改。
    </p>}

    {formError && <Alert variant="destructive">
      <AlertTitle>{setup ? '设置失败' : change ? '修改失败' : '解锁失败'}</AlertTitle>
      <AlertDescription>{formError}</AlertDescription>
    </Alert>}

    <DialogFooter>
      <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>{setup ? '稍后再说' : '取消'}</Button>
      <Button type="submit" disabled={busy}>
        {busy ? <Spinner data-icon="inline-start" /> : <KeyRound data-icon="inline-start" aria-hidden />}
        {busy ? (setup ? '正在设置…' : change ? '正在保存…' : '正在解锁…') : (setup ? '设置口令' : change ? '保存' : '解锁')}
      </Button>
    </DialogFooter>
  </form>
}

/** 上传到共享库前的确认：说明谁能看到这份资料，确认后才真正上传。 */
export function SharedUploadDialog({ open, libraryName, file, busy, error, returnFocusTo, onOpenChange, onConfirm }: {
  open: boolean
  libraryName: string
  /** 待确认的文件；由页面在关闭时清空。 */
  file: File | null
  busy: boolean
  error: string
  returnFocusTo?: () => HTMLElement | null
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}) {
  return <Dialog open={open} onOpenChange={next => { if (!next && busy) return; onOpenChange(next) }}>
    {open && file && <DialogContent
      className="sm:max-w-md"
      showCloseButton={!busy}
      aria-busy={busy}
      returnFocusTo={returnFocusTo}
      onEscapeKeyDown={event => { if (busy) event.preventDefault() }}
      onInteractOutside={event => { if (busy) event.preventDefault() }}
    >
      <DialogHeader>
        <DialogTitle>上传到共享知识库？</DialogTitle>
        <DialogDescription>
          「{libraryName}」是共享知识库：所有获授权的成员都能检索到其中的片段，并下载原文。请确认这份资料适合给他们看。
        </DialogDescription>
      </DialogHeader>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5 text-sm">
        <dt className="text-xs text-muted-foreground">文件</dt>
        <dd className="break-all">{file.name}</dd>
        <dt className="text-xs text-muted-foreground">大小</dt>
        <dd className="tabular-nums">{formatBytes(file.size)}</dd>
        <dt className="text-xs text-muted-foreground">可见范围</dt>
        <dd>这个共享知识库的全部获授权成员</dd>
      </dl>
      {error && <Alert variant="destructive">
        <AlertTitle>上传失败</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
      </Alert>}
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>取消</Button>
        <Button type="button" disabled={busy} onClick={onConfirm}>
          {busy ? <Spinner data-icon="inline-start" /> : <Upload data-icon="inline-start" aria-hidden />}
          {busy ? '正在上传…' : '确认上传'}
        </Button>
      </DialogFooter>
    </DialogContent>}
  </Dialog>
}

export function RemoveDocumentDialog({ target, shared, busy, error, returnFocusTo, onCloseAutoFocus, onOpenChange, onConfirm }: {
  target: KnowledgeDocument | null
  /** 共享库的删除会影响其他成员：说明里点名。 */
  shared: boolean
  busy: boolean
  error: string
  /** 触发删除的那一行已消失或被禁用时，焦点交给这个函数返回的元素。 */
  returnFocusTo?: () => HTMLElement | null
  onCloseAutoFocus?: CloseAutoFocus
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}) {
  return <AlertDialog open={target !== null} onOpenChange={next => { if (!next && busy) return; onOpenChange(next) }}>
    {target && <AlertDialogContent
      size="sm"
      aria-busy={busy}
      returnFocusTo={returnFocusTo}
      onCloseAutoFocus={onCloseAutoFocus}
      onEscapeKeyDown={event => { if (busy) event.preventDefault() }}
    >
      <AlertDialogHeader>
        <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 aria-hidden /></AlertDialogMedia>
        <AlertDialogTitle className="break-all">删除「{target.name}」？</AlertDialogTitle>
        <AlertDialogDescription>{shared
          ? '删除后无法恢复，这个共享知识库的成员都不能再检索或下载它。'
          : '删除后无法恢复，你将不能再检索或下载它。'}</AlertDialogDescription>
      </AlertDialogHeader>
      {error && <Alert variant="destructive">
        <AlertTitle>删除失败</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
      </Alert>}
      <AlertDialogFooter>
        <AlertDialogCancel variant="ghost" disabled={busy}>取消</AlertDialogCancel>
        <AlertDialogAction variant="destructive" disabled={busy} onClick={event => {
          event.preventDefault()
          onConfirm()
        }}>
          {busy ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" aria-hidden />}
          {busy ? '正在删除…' : '确认删除'}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>}
  </AlertDialog>
}
