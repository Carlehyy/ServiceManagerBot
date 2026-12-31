import type { ReactNode } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Separator } from '@/components/ui/separator'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import type { Settings } from './settings'

export type PreferencesProps = {
  settings: Settings
  busy: boolean
  setSettings: (next: Settings) => void
}

export function PreferenceRow({ id, label, description, toggle, children }: {
  id: string
  label: string
  description: ReactNode
  toggle?: boolean
  children: ReactNode
}) {
  return <CardContent>
    <FieldGroup>
      <Field orientation={toggle ? 'horizontal' : 'responsive'} className="@md/field-group:gap-6">
        <FieldContent className="min-w-0">
          <FieldLabel htmlFor={id}>{label}</FieldLabel>
          <FieldDescription>{description}</FieldDescription>
        </FieldContent>
        <div className="min-w-0 @md/field-group:flex-1">{children}</div>
      </Field>
    </FieldGroup>
  </CardContent>
}

export function ChatSettings({ settings, setSettings, busy }: PreferencesProps) {
  return <Card>
    <PreferenceRow id="chat-summaries" label="自动概括新私聊" toggle
      description={<>开启后，即使关闭网页，助理也会用你的主模型概括「团队沟通」新收到的未读正文。不会标为已读或自动回复。
        {!settings.model && <>请先在<a href="#general">常规设置</a>选择对话模型。</>}</>}>
      <Switch id="chat-summaries" checked={settings.chatSummaries}
        disabled={busy || (!settings.model && !settings.chatSummaries)}
        onCheckedChange={chatSummaries => setSettings({ ...settings, chatSummaries, chatReplies: chatSummaries && settings.chatReplies })} />
    </PreferenceRow>
    {settings.chatSummaries && <>
      <Separator />
      <PreferenceRow id="chat-replies" label="自动拟回复" toggle
        description="助理会参考双方最近 20 条私聊，学习你对这位同事的称呼、语气和用词。草稿可修改，确认后才发送。">
        <Switch id="chat-replies" checked={settings.chatReplies} disabled={busy}
          onCheckedChange={chatReplies => setSettings({ ...settings, chatReplies })} />
      </PreferenceRow>
    </>}
  </Card>
}

export function SkillSettings({ settings, setSettings, busy }: PreferencesProps) {
  return <Card>
    <PreferenceRow id="private-skill" label="技能说明" description="不带附件时提供给模型。技能说明不会新增工具权限。">
      <Textarea id="private-skill" maxLength={4096} value={settings.skill} disabled={busy} rows={6}
        placeholder="例如，写周报时按成果、风险和下周计划分组。"
        onChange={e => setSettings({ ...settings, skill: e.target.value })} />
    </PreferenceRow>
  </Card>
}
