import { useContext, useEffect, useRef, useState } from 'react'
import { Plus } from 'lucide-react'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { Spinner } from '@/components/spinner'
import { DEFAULT_ASSISTANT_NAME } from '@/components/assistant-launcher'
import { LearnedMethods, Remove } from '@/components/assistant-learning'
import { AssistantSession } from '@/components/assistant-session'
import type { Space } from '@/components/personal-assistant'
import { settingsChange, settingsFor, type Settings } from './settings'

const url = '/api/personal-assistant'

export default function AssistantSettingsPage({ username }: { username: string }) {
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
  if (!space) return alert || <div role="status" aria-label="加载超级助理设置" className="flex flex-col gap-4">
    <Skeleton className="h-7 w-1/3" /><Skeleton className="h-32" /><Skeleton className="h-48" />
  </div>

  const settings = draft ? { ...draft, readOnly: draft.readOnly ?? readOnly } : settingsFor(space, readOnly)
  const { command, invalid, memorySize } = settingsChange(space, settings)
  const changed = !!command || invalid || settings.readOnly !== readOnly
  const busy = saving || !!space.run
  const rows = settings.memories
  function setSettings(next: Settings) {
    setDraft({ ...next, readOnly: next.readOnly === readOnly ? undefined : next.readOnly })
    if (!conflict) setError('')
  }
  function editEntry(index: number, update: Partial<Space['memories'][number]>) {
    setSettings({ ...settings, memories: rows.map((row, i) => i === index ? { ...row, ...update } : row) })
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
  return <div className="flex min-w-0 flex-col gap-6">
    <Frame>
      <FrameHeader className="sticky top-0 z-10 flex-row flex-wrap items-center justify-between gap-2 bg-background">
        <FrameTitle>对话与偏好</FrameTitle>
        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" disabled={busy || !draft} onClick={() => {
            if (conflict) reload()
            else { setDraft(undefined); setError('') }
          }}>取消</Button>
          <Button type="button" disabled={busy || !changed || invalid || conflict} onClick={saveSettings}>
            {saving && <Spinner data-icon="inline-start" />}保存设置
          </Button>
        </div>
        {alert}
        {space.run && <p role="status" className="w-full text-sm text-muted-foreground">助理正在执行任务，结束后可修改设置。</p>}
      </FrameHeader>
      <FramePanel>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="assistant-name">助理名称</FieldLabel>
            <Input id="assistant-name" maxLength={16} autoComplete="off" value={settings.assistantName}
              placeholder={DEFAULT_ASSISTANT_NAME} disabled={busy} onChange={e => setSettings({ ...settings, assistantName: e.target.value })} />
            <FieldDescription>最多 16 个字符，留空使用「{DEFAULT_ASSISTANT_NAME}」</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="assistant-model">对话模型</FieldLabel>
            {space.models.length ? <>
              <Select value={settings.model} onValueChange={model => {
                if (model) setSettings({ ...settings, model, fallback: model === settings.fallback ? undefined : settings.fallback })
              }} disabled={busy}>
                <SelectTrigger id="assistant-model" className="w-full min-w-0">
                  <SelectValue placeholder="请选择对话模型" />
                </SelectTrigger>
                <SelectContent>{space.models.map(m => <SelectItem key={m.id} value={m.id}>{m.label}</SelectItem>)}</SelectContent>
              </Select>
              <FieldDescription>此模型接收对话、启用的记忆和所选附件，并按需整理早期对话。</FieldDescription>
            </> : <FieldDescription>暂无可用模型，请先在<a href="/models">模型配置</a>中启用对话模型。</FieldDescription>}
          </Field>
          {space.models.length > 1 && <Field>
            <FieldLabel htmlFor="assistant-fallback">备用模型</FieldLabel>
            <Select value={settings.fallback ?? 'off'} disabled={busy || !settings.model}
              onValueChange={value => { if (value) setSettings({ ...settings, fallback: value === 'off' ? undefined : value }) }}>
              <SelectTrigger id="assistant-fallback" className="w-full min-w-0"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="off">不自动切换</SelectItem>
                {space.models.filter(m => m.id !== settings.model).map(m => <SelectItem key={m.id} value={m.id}>{m.label}</SelectItem>)}
              </SelectContent>
            </Select>
            <FieldDescription>主模型限流或服务暂不可用时，备用模型会收到相同的对话、记忆、附件和工具结果。下一轮优先使用主模型。</FieldDescription>
          </Field>}
        </FieldGroup>
      </FramePanel>
      <FramePanel>
        <FieldGroup>
          <Field>
            <div className="flex items-center justify-between gap-2">
              <FieldLabel htmlFor="assistant-read-only">临时只读</FieldLabel>
              <Switch id="assistant-read-only" checked={settings.readOnly} disabled={busy}
                onCheckedChange={value => setSettings({ ...settings, readOnly: value })} />
            </div>
            <FieldDescription>开启后只允许查询，停用写入、委派和脚本工具。关闭助理窗口后重置。</FieldDescription>
          </Field>
          <Field>
            <div className="flex items-center justify-between gap-2">
              <FieldLabel htmlFor="chat-summaries">自动概括新私聊</FieldLabel>
              <Switch id="chat-summaries" checked={settings.chatSummaries}
                disabled={busy || (!settings.model && !settings.chatSummaries)}
                onCheckedChange={chatSummaries => setSettings({ ...settings, chatSummaries, chatReplies: chatSummaries && settings.chatReplies })} />
            </div>
            <FieldDescription>开启后，即使关闭网页，助理也会用你的主模型概括「团队沟通」新收到的未读正文。不会标为已读或自动回复。</FieldDescription>
          </Field>
          {settings.chatSummaries && <Field>
            <div className="flex items-center justify-between gap-2">
              <FieldLabel htmlFor="chat-replies">自动拟回复</FieldLabel>
              <Switch id="chat-replies" checked={settings.chatReplies} disabled={busy}
                onCheckedChange={chatReplies => setSettings({ ...settings, chatReplies })} />
            </div>
            <FieldDescription>助理会参考双方最近 20 条私聊，学习你对这位同事的称呼、语气和用词。草稿可修改，确认后才发送。</FieldDescription>
          </Field>}
        </FieldGroup>
      </FramePanel>
      <FramePanel>
        <FieldGroup>
          <section aria-labelledby="memory-heading" className="flex min-w-0 flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id="memory-heading" className="text-sm font-medium">长期记忆</h3>
              <span className="flex-1 text-xs text-muted-foreground tabular-nums">{memorySize} / 4096</span>
              <Button type="button" size="sm" variant="outline" disabled={busy || rows.length >= 64 || memorySize >= 4095 || invalid}
                onClick={() => {
                  setSettings({ ...settings, memories: [...rows, { text: '', source: 'member', paused: false }] })
                }}>
                <Plus data-icon="inline-start" />添加记忆
              </Button>
            </div>
            {rows.map((entry, index) => <Field key={index}>
              <div className="flex flex-wrap items-center gap-2">
                <FieldLabel className="flex-1" htmlFor={'private-memory-' + index}>
                  {entry.source === 'assistant' ? '对话确认' : '本人填写'} · {index + 1}
                </FieldLabel>
                <Button type="button" size="sm" variant="ghost" disabled={busy}
                  onClick={() => editEntry(index, { paused: !entry.paused })}>{entry.paused ? '恢复' : '暂停'}</Button>
                <Remove title={'第 ' + (index + 1) + ' 条记忆'} busy={busy}
                  remove={() => setSettings({ ...settings, memories: rows.filter((_, i) => i !== index) })} />
              </div>
              <Textarea autoFocus={!entry.text && index === rows.length - 1} id={'private-memory-' + index} aria-label={'长期记忆 ' + (index + 1)}
                placeholder="例如，周报先写结论，再列待办事项。" className="max-h-48 overflow-auto"
                maxLength={4096} disabled={busy} value={entry.text}
                onChange={e => editEntry(index, { text: e.target.value, source: 'member' })} />
              <Input aria-label={'适用范围 ' + (index + 1)} maxLength={64} disabled={busy}
                placeholder="适用词，例如 青禾 客户（留空通用）" value={entry.scope ?? ''}
                onChange={e => editEntry(index, { scope: e.target.value })} />
              {entry.paused && <FieldDescription>已暂停，不会用于后续对话</FieldDescription>}
            </Field>)}
            <p className="text-xs text-muted-foreground" role="status">{memorySize > 4096 ? '请将记忆缩减到 4096 字以内' :
              invalid ? '请填写或删除空白记忆后再保存。' :
              '适用词用空格分隔。问题或选中的跟进事项须包含全部适用词。'}</p>
          </section>
          {space.indexStatus !== 'off' && <Field>
            <div className="flex flex-wrap items-center gap-2">
              <FieldLabel className="flex-1" htmlFor="index-memory">Hindsight 检索</FieldLabel>
              <Switch id="index-memory" checked={settings.indexing} disabled={busy}
                onCheckedChange={indexing => setSettings({ ...settings, indexing })} />
            </div>
            <FieldDescription>{space.indexStatus === 'offline' ? '检索暂不可用，已使用本地记忆。' :
              space.indexStatus === 'syncing' ? '正在同步记忆。' :
              space.indexStatus === 'shadow' ? '对照模式，检索不改变回答。' :
              space.indexStatus === 'recall' ? '按相关性优先提供匹配的记忆。' : ''}
              启用后向配置的服务同步已启用记忆并发送查询片段。关闭后清理索引。</FieldDescription>
          </Field>}
          <Field>
            <FieldLabel htmlFor="private-skill">个人技能</FieldLabel>
            <Textarea id="private-skill" maxLength={4096} value={settings.skill} disabled={busy}
              placeholder="例如，写周报时按成果、风险和下周计划分组。"
              onChange={e => setSettings({ ...settings, skill: e.target.value })} />
            <FieldDescription>不带附件时提供给模型。技能说明不会新增工具权限。</FieldDescription>
          </Field>
        </FieldGroup>
      </FramePanel>
    </Frame>
    <Frame>
      <FrameHeader><FrameTitle>技能与经验</FrameTitle></FrameHeader>
      <FramePanel className="flex min-w-0 flex-col gap-6">
        <LearnedMethods space={space} busy={busy || changed || conflict}
          submit={(action, args) => void submit({ action, ...args })} open={id => launcher.current?.open(id)} />
      </FramePanel>
    </Frame>
  </div>
}
