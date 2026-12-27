import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { AlertDialogContent } from '@/components/dialog-content'
import { LoginHeading } from '@/components/login-heading'
import { RequiredMark } from '@/components/required-mark'
import { Spinner } from '@/components/spinner'
import { BEFORE_PAGE_CHANGE } from '@/lib/router'
import { NAME_CHANGED } from '@/lib/team-name'
import { DEFAULT_TEAM_NAME, teamNameSchema } from '../../../../../smbot/src/admin/team-contract'
import TeamPage, { type TeamFormProps } from './TeamPage'

export default function TeamLoginPage() {
  return <TeamPage title="登录页面" form={LoginForm} />
}

function LoginForm({ saved, save, busy, conflict }: TeamFormProps) {
  const [name, setName] = useState(saved.name)
  const [leavingFor, setLeavingFor] = useState<string>()
  const validName = teamNameSchema.safeParse(name)
  const dirty = name.trim() !== saved.name

  useEffect(() => {
    if (!dirty) return
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault()
    }
    function beforePageChange(event: Event) {
      event.preventDefault()
      if (!busy) setLeavingFor((event as CustomEvent<string>).detail)
    }
    window.addEventListener('beforeunload', beforeUnload)
    window.addEventListener(BEFORE_PAGE_CHANGE, beforePageChange)
    return () => {
      window.removeEventListener('beforeunload', beforeUnload)
      window.removeEventListener(BEFORE_PAGE_CHANGE, beforePageChange)
    }
  }, [dirty, busy])

  async function submit() {
    if (!validName.success) return
    const next = await save({ name: validName.data })
    if (!next) return
    setName(next.name)
    window.dispatchEvent(new CustomEvent(NAME_CHANGED, { detail: next.name }))
    toast.success('团队名称已保存')
  }

  function discardAndLeave() {
    if (!leavingFor) return
    window.history.pushState({}, '', leavingFor)
    window.dispatchEvent(new PopStateEvent('popstate'))
  }

  return <>
    <Frame>
      <FrameHeader><FrameTitle>团队名称</FrameTitle></FrameHeader>
      <FramePanel className="grid min-w-0 items-center gap-6 md:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="team-name">显示名称<RequiredMark /></FieldLabel>
          <Input id="team-name" required maxLength={32} disabled={busy} value={name}
            onChange={e => setName(e.target.value)} aria-invalid={!validName.success} />
          {validName.success ? <FieldDescription>保存后同步到登录页、首次改密页、侧栏和浏览器标题</FieldDescription>
            : <FieldError>请输入 1 至 32 个字符的团队名称</FieldError>}
        </Field>
        <div className="flex min-w-0 flex-col gap-2" aria-live="polite">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">登录页预览</span>
            {dirty && <Badge variant="warning-light">未保存</Badge>}
          </div>
          <LoginHeading preview={name.trim() || saved.name} />
        </div>
      </FramePanel>
      <FrameFooter className="flex flex-row flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" disabled={busy || name === DEFAULT_TEAM_NAME} onClick={() => setName(DEFAULT_TEAM_NAME)}>恢复默认</Button>
        <Button type="button" disabled={busy || conflict || !validName.success || !dirty}
          onClick={() => void submit()}>{busy && <Spinner data-icon="inline-start" />}保存</Button>
      </FrameFooter>
    </Frame>
    <AlertDialog open={!!leavingFor} onOpenChange={open => { if (!open) setLeavingFor(undefined) }}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>放弃更改？</AlertDialogTitle>
          <AlertDialogDescription>团队名称尚未保存，离开后将丢失这次更改。</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost">继续编辑</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={discardAndLeave}>放弃更改</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>
}
