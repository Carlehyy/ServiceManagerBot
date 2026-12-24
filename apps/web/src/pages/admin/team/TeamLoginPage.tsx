import { useState } from 'react'
import { toast } from 'sonner'
import { Frame, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { LoginHeading } from '@/components/login-heading'
import { RequiredMark } from '@/components/required-mark'
import { Spinner } from '@/components/spinner'
import { NAME_CHANGED } from '@/lib/team-name'
import { DEFAULT_TEAM_NAME, teamNameSchema } from '../../../../../smbot/src/admin/team-contract'
import TeamPage, { type TeamFormProps } from './TeamPage'

export default function TeamLoginPage() {
  return <TeamPage title="登录页面" form={LoginForm} />
}

function LoginForm({ saved, save, busy, conflict }: TeamFormProps) {
  const [name, setName] = useState(saved.name)
  const validName = teamNameSchema.safeParse(name)

  async function submit() {
    const next = await save({ name: name.trim() })
    if (!next) return
    setName(next.name)
    window.dispatchEvent(new CustomEvent(NAME_CHANGED, { detail: next.name }))
    toast.success('团队名称已保存')
  }

  return (
    <Frame>
      <FrameHeader><FrameTitle>团队名称</FrameTitle></FrameHeader>
      <FramePanel className="grid min-w-0 items-center gap-6 md:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="team-name">显示名称<RequiredMark /></FieldLabel>
          <Input id="team-name" required maxLength={32} disabled={busy} value={name}
            onChange={e => setName(e.target.value)} aria-invalid={!validName.success} />
          {validName.success ? <FieldDescription>同步到登录页、首次改密、侧栏和浏览器标题</FieldDescription>
            : <FieldError>请输入 1 至 32 个字符的团队名称</FieldError>}
        </Field>
        <div className="flex min-w-0 flex-col gap-2" aria-live="polite">
          <span className="text-xs text-muted-foreground">登录页预览</span>
          <LoginHeading preview={name.trim() || saved.name} />
        </div>
      </FramePanel>
      <FrameFooter className="flex flex-row flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" disabled={busy || name === DEFAULT_TEAM_NAME} onClick={() => setName(DEFAULT_TEAM_NAME)}>恢复默认</Button>
        <Button type="button" disabled={busy || conflict || !validName.success || name.trim() === saved.name}
          onClick={() => void submit()}>{busy && <Spinner data-icon="inline-start" />}保存</Button>
      </FrameFooter>
    </Frame>
  )
}
