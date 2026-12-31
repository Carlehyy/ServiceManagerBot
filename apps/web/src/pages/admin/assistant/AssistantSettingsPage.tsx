import { useContext, useEffect, useRef, useState } from 'react'
import { useHashTabs } from '@/hooks/use-hash-tabs'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Spinner } from '@/components/spinner'
import { Experience, LearnedMethods, LearningReport, type MethodEdit } from '@/components/assistant-learning'
import { GeneralSettings, ChatSettings, PreferenceRow, SkillSettings } from './Preferences'
import { MemorySettings } from './MemorySettings'
import { SettingsNavigation, sections, sectionIds, type SectionId } from './SettingsNavigation'
import { AssistantSession } from '@/components/assistant-session'
import type { Space } from '@/components/personal-assistant'
import { settingsChange, settingsFor, type Settings } from './settings'

const url = '/api/personal-assistant'

export default function AssistantSettingsPage({ username }: { username: string }) {
  const [section] = useHashTabs(sectionIds, 'general')
  return <div className="@container/assistant h-full">
    <div className="flex h-full min-w-0 flex-col @3xl/assistant:flex-row">
      <SettingsNavigation section={section} />
      <SettingsEditor username={username} section={section} />
    </div>
  </div>
}

function SettingsEditor({ username, section }: { username: string; section: SectionId }) {
  const [editing, setEditing] = useState<MethodEdit>()
  const { launcher, chat, chatRevision, readOnly, setReadOnly } = useContext(AssistantSession)!
  const [space, setSpace] = useState<Space>()
  const [draft, setDraft] = useState<Omit<Settings, 'readOnly'> & { readOnly?: boolean }>()
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [saving, setSaving] = useState(false)
  const active = useRef<AbortController | null>(null)

  useEffect(() => {
    launcher.current?.minimize()
    return () => active.current?.abort()
  }, [launcher])

  // 对话结束、技能学习和索引同步会更新个人空间。编辑期间保留原有草稿和版本。
  useEffect(() => {
    if (draft || saving || error) return
    const pending = space?.training || space?.run || space?.indexStatus === 'syncing'
    if (space && !pending && chatRevision <= space.revision) return
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(async () => {
      try {
        const next = await api<Space | { requiresPhrase: true }>('POST', url,
          { action: 'open', username, focus: chat.current?.room ?? null },
          { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
        if (signal.aborted) return
        if ('requiresPhrase' in next) {
          setError('请先打开超级助理对话，验证原空间口令后重试。')
          return
        }
        setSpace(next)
      } catch (e) {
        if (signal.aborted) return
        setSpace(undefined)
        setError(e instanceof ApiError && [403, 404].includes(e.status) ? '当前账号无法使用超级助理。'
          : e instanceof ApiError ? e.message : '无法读取超级助理设置，请重试。')
      }
    }, space ? 1500 : 0)
    return () => { clearTimeout(timer); controller.abort() }
  }, [username, chat, chatRevision, space, draft, saving, error])

  function reload() {
    setError('')
    setEditing(undefined)
    setConflict(false)
    setDraft(undefined)
    setSpace(undefined)
  }
  const alert = error && <Alert variant="destructive" role="alert">
    <AlertTitle>{space ? '设置未更新' : '无法加载设置'}</AlertTitle>
    <AlertDescription>{error}</AlertDescription>
    {(!space || conflict) && <AlertAction>
      <Button type="button" size="sm" variant="outline" onClick={reload}>{space ? '放弃修改并重新加载' : '重试'}</Button>
    </AlertAction>}
  </Alert>
  const heading = <h1 id="settings-heading" className="text-base font-semibold tracking-tight">
    {sections.find(item => item.id === section)?.label}
  </h1>
  const layout = 'min-h-0 min-w-0 flex-1 overflow-y-auto'
  if (!space) return <section aria-labelledby="settings-heading" className={layout}>
    <div className="mx-auto flex max-w-6xl flex-col gap-4 p-4">
      {heading}
      {alert || <div role="status" aria-label="加载超级助理设置" className="flex flex-col gap-4">
        <Skeleton className="h-32" /><Skeleton className="h-48" />
      </div>}
    </div>
  </section>

  const settings = draft ? { ...draft, readOnly: draft.readOnly ?? readOnly } : settingsFor(space, readOnly)
  const { command, invalid, memorySize } = settingsChange(space, settings)
  const changed = !!command || invalid || settings.readOnly !== readOnly
  const busy = saving || !!space.run
  function setSettings(next: Settings) {
    setDraft({ ...next, readOnly: next.readOnly === readOnly ? undefined : next.readOnly })
    if (!conflict) setError('')
  }
  async function submit(command: { action: string }) {
    if (active.current || !space || busy || conflict) return
    const controller = new AbortController()
    active.current = controller
    setSaving(true)
    setError('')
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
      const stale = e instanceof ApiError && [403, 409].includes(e.status)
      setConflict(stale)
      const message = stale ? '个人空间或账号已变化，请重新加载后再编辑。' : e instanceof ApiError ? e.message : '保存失败，请重试。'
      setError(message)
      if (command.action === 'reflection' || command.action === 'skill') toast.error(message)
    } finally {
      active.current = null
      setSaving(false)
    }
  }
  function saveSettings() {
    if (busy || !changed || invalid || conflict) return
    if (command) void submit(command)
    else {
      setReadOnly(settings.readOnly)
      setDraft(undefined)
      toast.success('超级助理设置已保存')
    }
  }

  const preferences = { settings, setSettings, busy }
  const learning = {
    space, busy: busy || changed || conflict,
    submit: (action: string, args: object) => void submit({ action, ...args }),
    open: (id: string) => launcher.current?.open(id),
  }
  const immediate = section === 'reflection' || section === 'learned'
  // 切换分区只重建滚动容器，偏好和技能步骤的编辑状态留在上层。
  return <section key={section} aria-labelledby="settings-heading" className={layout}>
    <div className="mx-auto flex max-w-6xl flex-col gap-4 px-4 pb-4">
      <header className="sticky top-0 z-10 flex flex-col gap-2 bg-card pt-4 pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {heading}
          {((!immediate && section !== 'results') || draft) && <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={busy || !draft} onClick={() => {
              if (conflict) reload()
              else { setDraft(undefined); setError('') }
            }}>取消</Button>
            <Button type="button" size="sm" disabled={busy || !changed || invalid || conflict} onClick={saveSettings}>
              {saving && <Spinner data-icon="inline-start" />}保存设置
            </Button>
          </div>}
        </div>
        {alert}
        {space.run && <p role="status" className="text-sm text-muted-foreground">助理正在执行任务，结束后可修改设置。</p>}
        {invalid ? <p role="status" className="text-sm text-destructive">
          {memorySize > 4096 ? '请将记忆缩减到 4096 字以内。' : '请填写或删除空白记忆后再保存。'}
          {section !== 'memory' && <a href="#memory" className="underline underline-offset-4">返回长期记忆</a>}
        </p> : changed && !conflict && <p role="status" className="text-sm text-muted-foreground">
          {immediate ? '请先保存或取消其他设置的修改，再管理学习内容。' : '保存或取消将应用到所有已修改的设置。'}
        </p>}
      </header>
      {section === 'general' && <GeneralSettings {...preferences} models={space.models} />}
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
}
