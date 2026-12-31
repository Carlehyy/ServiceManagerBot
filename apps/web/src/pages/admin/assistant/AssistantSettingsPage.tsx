import { useContext, useEffect, useRef, useState } from 'react'
import { useHashTabs } from '@/hooks/use-hash-tabs'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Spinner } from '@/components/spinner'
import { Experience, LearnedMethods, LearningReport, type MethodEdit } from '@/components/assistant-learning'
import { GeneralSettings } from './GeneralSettings'
import { ChatSettings, PreferenceRow, SkillSettings } from './Preferences'
import { MemorySettings } from './MemorySettings'
import { SettingsNavigation, sections, sectionIds, type SectionId } from './SettingsNavigation'
import { AssistantSession } from '@/components/assistant-session'
import { useSettingsSpace, url } from './useSettingsSpace'
import type { Space } from '@/components/personal-assistant'
import { settingsChange, settingsDraft, settingsFor, type Settings } from './settings'

export default function AssistantSettingsPage({ username }: { username: string }) {
  const [section] = useHashTabs(sectionIds, 'general')
  return <div className="@container/assistant h-full">
    <div className="flex h-full min-w-0 flex-col @3xl/assistant:flex-row">
      <SettingsEditor username={username} section={section} />
    </div>
  </div>
}

function SettingsEditor({ username, section }: { username: string; section: SectionId }) {
  const [editing, setEditing] = useState<MethodEdit>()
  const { launcher, chat, readOnly, setReadOnly } = useContext(AssistantSession)!
  const [saving, setSaving] = useState(false)
  const { space, setSpace, draft, setDraft, error, setError, fail, reset, refreshing, onConfigure, refresh } = useSettingsSpace(username, saving)
  const conflict = error?.kind === 'conflict'
  const active = useRef<AbortController | null>(null)

  useEffect(() => {
    launcher.current?.minimize()
    return () => active.current?.abort()
  }, [launcher])

  const alert = error && <Alert variant="destructive" role="alert">
    <AlertTitle>{!space ? '无法加载设置' : error.kind === 'refresh' ? '无法更新设置列表' : '设置未保存'}</AlertTitle>
    <AlertDescription>{error.message}</AlertDescription>
    {error.kind !== 'save' && <AlertAction>
      <Button type="button" size="sm" variant="outline" disabled={refreshing && !conflict} onClick={() => {
        if (error.kind === 'refresh') refresh()
        else { setEditing(undefined); reset() }
      }}>{conflict ? '放弃草稿并重新加载' : '重试'}</Button>
    </AlertAction>}
  </Alert>
  const heading = <h1 id="settings-heading" className="text-base font-semibold tracking-tight">
    {sections.find(item => item.id === section)?.label}
  </h1>
  const layout = 'min-h-0 min-w-0 flex-1 overflow-y-auto'
  if (!space) return <>
    <SettingsNavigation section={section} />
    <section aria-labelledby="settings-heading" className={layout}>
      <div className="mx-auto flex max-w-6xl flex-col gap-4 p-4">
        {heading}
        {alert || <div role="status" aria-label="加载超级助理设置" className="flex flex-col gap-4">
          <Skeleton className="h-32" /><Skeleton className="h-48" />
          {section === 'general' && <Skeleton className="h-32" />}
        </div>}
      </div>
    </section>
  </>

  const settings = draft ? { ...draft, readOnly: draft.readOnly ?? readOnly } : settingsFor(space, readOnly)
  const { command, invalid, invalidName, missingModel, dirty, memorySize } = settingsChange(space, settings, readOnly)
  const changed = dirty.length > 0
  const busy = saving || refreshing || (!!space.run && !conflict)
  const blocked = conflict || error?.kind === 'refresh'
  const canSave = !busy && !blocked && changed && !invalid && !invalidName && !missingModel
  function setSettings(next: Settings) {
    if (!space) return
    setDraft(settingsDraft(space, next, readOnly))
    if (!blocked) setError(undefined)
  }
  async function submit(command: { action: string }) {
    if (active.current || !space || busy || blocked) return
    const controller = new AbortController()
    active.current = controller
    setSaving(true)
    setError(undefined)
    const room = chat.current?.room
    try {
      const next = await api<Space>('POST', url, { username, revision: space.revision, focus: room ?? null, ...command },
        { signal: controller.signal })
      if (controller.signal.aborted) return
      setSpace(next)
      setDraft(undefined)
      if (draft?.readOnly !== undefined) setReadOnly(draft.readOnly)
      launcher.current?.refresh(next.assistantName)
      if (chat.current?.room === room) chat.current?.apply(next)
      toast.success('超级助理设置已保存')
    } catch (e) {
      if (controller.signal.aborted) return
      fail(e, 'save')
      if (command.action === 'reflection' || command.action === 'skill') toast.error('操作未完成，请检查页面提示。')
    } finally {
      active.current = null
      setSaving(false)
    }
  }
  function saveSettings() {
    if (!canSave) return
    if (command) void submit(command)
    else {
      setReadOnly(settings.readOnly)
      setDraft(undefined)
      toast.success('超级助理设置已保存')
    }
  }

  const preferences = { settings, setSettings, busy }
  const learning = {
    space, busy: busy || changed || blocked,
    submit: (action: string, args: object) => void submit({ action, ...args }),
    open: (id: string) => launcher.current?.open(id),
  }
  const immediate = section === 'reflection' || section === 'learned'
  // 切换分区只重建滚动容器，偏好和技能步骤的编辑状态留在上层。
  return <>
    <SettingsNavigation section={section} dirty={dirty} />
    <section key={section} aria-labelledby="settings-heading" className={layout}>
      <div className="mx-auto flex max-w-6xl flex-col gap-4 px-4 pb-4">
        <header className="sticky top-0 z-10 flex flex-col gap-2 bg-card pt-4 pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {heading}
            {((!immediate && section !== 'results') || changed) && <div className="flex items-center gap-2">
              <Button type="button" size="sm" variant="ghost" disabled={busy || conflict || !draft} onClick={() => {
                setDraft(undefined)
                if (!blocked) setError(undefined)
              }}>{dirty.some(id => id !== 'general') ? '取消全部' : '取消'}</Button>
              <Button type="button" size="sm" disabled={!canSave} onClick={saveSettings}>
                {saving && <Spinner data-icon="inline-start" />}{error?.kind === 'save' && changed ? '重试保存' : '保存全部修改'}
              </Button>
            </div>}
          </div>
          {alert}
          {refreshing && <p role="status" className="text-sm text-muted-foreground">正在更新设置…</p>}
          {space.run && !conflict && <p role="status" className="text-sm text-muted-foreground">助理正在执行任务，结束后可修改设置。</p>}
          {changed && <p role="status" className="text-sm text-muted-foreground">
            未保存 · {sections.filter(item => dirty.includes(item.id)).map(item => item.label).join('、')}
            {immediate ? '。请先保存或取消修改，再管理学习内容。' : dirty.length > 1 && '。保存或取消将同时影响以上分区。'}
          </p>}
          {(invalidName || missingModel) && section !== 'general' && <p role="status" className="text-sm text-destructive">
            {invalidName ? '请检查助理名称。' : '开启私聊处理前，请选择主模型。'}
            <a href="#general" className="underline underline-offset-4">返回常规设置</a>
          </p>}
          {invalid && <p role="status" className="text-sm text-destructive">
            {memorySize > 4096 ? '请将记忆缩减到 4096 字以内。' : '请填写或删除空白记忆后再保存。'}
            {section !== 'memory' && <a href="#memory" className="underline underline-offset-4">返回长期记忆</a>}
          </p>}
        </header>
        {section === 'general' && <GeneralSettings {...preferences} folders={space.folders} models={space.models} readOnly={readOnly} onConfigure={onConfigure} />}
        {section === 'chat' && <ChatSettings {...preferences} />}
        {section === 'memory' && <MemorySettings {...preferences} invalid={invalid} memorySize={memorySize} indexStatus={space.indexStatus} />}
        {section === 'skill' && <SkillSettings {...preferences} />}
        {section === 'reflection' && <>
          <Card>
            <PreferenceRow id="assistant-reflect" label="自主反思" toggle description={space.reflectionEnabled
              ? '从你的日常要求、纠正和已提交的项目中归纳。两次独立依据后用于同类场景，不会自动执行操作。'
              : '已停止归纳和使用经验。手动记忆和已学技能仍然可用。'}>
              <Switch id="assistant-reflect" checked={space.reflectionEnabled} disabled={learning.busy}
                onCheckedChange={value => learning.submit('reflection', { update: { change: value ? 'enable' : 'disable' } })} />
            </PreferenceRow>
          </Card>
          {space.insights.length > 0 && <Card><CardContent><Experience {...learning} /></CardContent></Card>}
        </>}
        {section === 'learned' && <Card><CardContent>
          <LearnedMethods {...learning} editing={editing} setEditing={setEditing} />
        </CardContent></Card>}
        {section === 'results' && <Card><CardContent><LearningReport quality={space.quality} /></CardContent></Card>}
      </div>
    </section>
  </>
}
