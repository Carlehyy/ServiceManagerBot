import type { ReactNode } from 'react'
import { DEFAULT_ASSISTANT_NAME } from '@/components/assistant-launcher'
import type { Space } from '@/components/personal-assistant'
import { Card, CardContent } from '@/components/ui/card'
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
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

export function GeneralSettings({ settings, setSettings, busy, models }: PreferencesProps & { models: Space['models'] }) {
  return <>
    <Card>
      <PreferenceRow id="assistant-name" label="助理名称" description={<>最多 16 个字符，留空使用「{DEFAULT_ASSISTANT_NAME}」。</>}>
        <Input id="assistant-name" maxLength={16} autoComplete="off" value={settings.assistantName}
          placeholder={DEFAULT_ASSISTANT_NAME} disabled={busy} onChange={e => setSettings({ ...settings, assistantName: e.target.value })} />
      </PreferenceRow>
      <Separator />
      <PreferenceRow id="assistant-read-only" label="临时只读" toggle
        description="开启后只允许查询，停用写入、委派和脚本工具。关闭助理窗口后重置。">
        <Switch id="assistant-read-only" checked={settings.readOnly} disabled={busy}
          onCheckedChange={value => setSettings({ ...settings, readOnly: value })} />
      </PreferenceRow>
    </Card>
    <Card>
      <PreferenceRow id="assistant-model" label="对话模型" description="此模型接收对话、启用的记忆和所选附件，并按需整理早期对话。">
        {models.length ? <Select value={settings.model} onValueChange={model => {
          if (model) setSettings({ ...settings, model, fallback: model === settings.fallback ? undefined : settings.fallback })
        }} disabled={busy}>
          <SelectTrigger id="assistant-model" className="w-full min-w-0">
            <SelectValue placeholder="请选择对话模型" />
          </SelectTrigger>
          <SelectContent>{models.map(m => <SelectItem key={m.id} value={m.id}>{m.label}</SelectItem>)}</SelectContent>
        </Select> : <FieldDescription>暂无可用模型，请先在<a href="/models">模型配置</a>中启用对话模型。</FieldDescription>}
      </PreferenceRow>
      {models.length > 1 && <>
        <Separator />
        <PreferenceRow id="assistant-fallback" label="备用模型"
          description="主模型限流或服务暂不可用时，备用模型会收到相同的对话、记忆、附件和工具结果。下一轮优先使用主模型。">
          <Select value={settings.fallback ?? 'off'} disabled={busy || !settings.model}
            onValueChange={value => { if (value) setSettings({ ...settings, fallback: value === 'off' ? undefined : value }) }}>
            <SelectTrigger id="assistant-fallback" className="w-full min-w-0"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="off">不自动切换</SelectItem>
              {models.filter(m => m.id !== settings.model).map(m => <SelectItem key={m.id} value={m.id}>{m.label}</SelectItem>)}
            </SelectContent>
          </Select>
        </PreferenceRow>
      </>}
    </Card>
  </>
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
