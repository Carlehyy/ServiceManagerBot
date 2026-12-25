import { useCallback, useEffect, useRef, useState } from 'react'
import { Bot, Ellipsis, LayoutDashboard, History, ListChecks, Webhook } from 'lucide-react'
import { toast } from 'sonner'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { Spinner } from '@/components/spinner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  SMART_ROUTING_CHANGED_EVENT, getSmartRouting, saveAssistant, saveSmartRoutingEnabled, saveSmartRoutingRules, smartRoutingErrorMessage,
  type AssistantSettings, type SmartRoutingRule, type SmartRoutingView,
} from './smartRoutingApi'
import { sameRules } from './smartRoutingFlow'
import { AssistantPanel } from './AssistantPanel'
import { Workbench } from './Workbench'
import { RulesPanel } from './RulesPanel'
import { RunsPanel } from './RunsPanel'
import { WebhookPanel } from './WebhookPanel'

const TABS = [
  { id: 'workbench', label: '工作台', icon: LayoutDashboard },
  { id: 'assistant', label: '超级助理', icon: Bot },
  { id: 'rules', label: '规则', icon: ListChecks },
  { id: 'runs', label: '执行记录', icon: History },
  { id: 'webhook', label: 'Webhook 接入', icon: Webhook },
] as const
type TabId = (typeof TABS)[number]['id']

function notifyChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(SMART_ROUTING_CHANGED_EVENT))
}

/**
 * 事件中枢（/smart-routing）：把外部事件按你自己的规则交给已启用的助手处理。
 * 超级助理设置与直接规则各自有版本，跨标签保存时不替换另一份草稿。
 */
export function SmartRoutingPage() {
  const [view, setView] = useState<SmartRoutingView | null>(null)
  const [assistant, setAssistant] = useState<AssistantSettings | null>(null)
  const [draft, setDraft] = useState<SmartRoutingRule[]>([])
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [pending, setPending] = useState<'save' | 'toggle' | 'assistant' | null>(null)
  const [tab, setTab] = useState<TabId>('workbench')
  const [reloadToken, setReloadToken] = useState(0)
  const reloadScope = useRef<'all' | 'keys' | 'rules' | 'assistant'>('all')
  const [retryScope, setRetryScope] = useState<'all' | 'keys' | 'rules' | 'assistant'>('all')
  const sequence = useRef(0)

  const reload = useCallback((scope: typeof reloadScope.current) => {
    reloadScope.current = scope
    setReloadToken(value => value + 1)
  }, [])

  useEffect(() => {
    const request = ++sequence.current
    const controller = new AbortController()
    const scope = reloadScope.current
    getSmartRouting(controller.signal)
      .then(next => {
        if (request !== sequence.current) return
        // 更新密钥不应把另一个窗口的新规则版本赋给本地旧草稿。
        if (scope === 'assistant') {
          setView(current => current && { ...current, assistant: next.assistant, agents: next.agents })
          setAssistant(next.assistant)
        } else if (scope === 'rules') {
          setView(current => current && { ...current, enabled: next.enabled, rules: next.rules, revision: next.revision, agents: next.agents })
          setDraft(next.rules)
        } else if (scope === 'keys') {
          setView(current => current ? { ...current, keys: next.keys } : next)
        } else {
          setView(next)
          setDraft(next.rules)
          setAssistant(next.assistant)
        }
        setConflict(false)
        setError('')
        setState('ready')
      })
      .catch(caught => {
        if (request !== sequence.current || controller.signal.aborted) return
        setError(smartRoutingErrorMessage(caught, '事件中枢加载失败，请稍后重试'))
        setRetryScope(scope)
        setState('error')
      })
    return () => { controller.abort() }
  }, [reloadToken])

  const dirty = view !== null && !sameRules(draft, view.rules)

  const onCount = useCallback((total: number) => {
    if (view?.pendingCount === total) return
    setView(current => current && current.pendingCount !== total ? { ...current, pendingCount: total } : current)
    notifyChanged()
  }, [view?.pendingCount])

  const save = async () => {
    if (!view) return
    setPending('save')
    try {
      const next = await saveSmartRoutingRules(draft, view.revision)
      setView(current => current && { ...current, revision: next.revision, rules: next.rules, legacyRules: next.legacyRules })
      setDraft(next.rules)
      setError('')
      setConflict(false)
      toast.success('规则已保存')
      notifyChanged()
    } catch (caught) {
      const message = smartRoutingErrorMessage(caught, '规则保存失败，请稍后重试')
      setRetryScope('rules')
      setConflict(message.includes('刷新'))
      setError(message)
      toast.error(message)
    } finally {
      setPending(null)
    }
  }

  const appendPrinciple = (text: string) => {
    if (!assistant) return
    setAssistant({ ...assistant, principles: [assistant.principles.trimEnd(), text].filter(Boolean).join('\n') })
    setTab('assistant')
    toast.success('已加入处理原则，请核对后保存设置')
  }

  const saveSettings = async () => {
    if (!assistant) return
    setPending('assistant')
    try {
      const next = await saveAssistant(assistant)
      setView(current => current && { ...current, assistant: next.assistant })
      setAssistant(next.assistant)
      setError('')
      setConflict(false)
      toast.success('超级助理设置已保存')
    } catch (caught) {
      const message = smartRoutingErrorMessage(caught, '助理设置未保存，请稍后重试')
      setRetryScope('assistant')
      setError(message)
      setConflict(false)
      toast.error(message)
    } finally {
      setPending(null)
    }
  }

  const toggle = async (enabled: boolean) => {
    if (!view) return
    setPending('toggle')
    try {
      const next = await saveSmartRoutingEnabled(enabled, view.revision)
      setView(current => current && { ...current, enabled: next.enabled, revision: next.revision })
      setError('')
      toast.success(enabled ? '事件中枢已启用' : '事件中枢已暂停')
      notifyChanged()
    } catch (caught) {
      setRetryScope('rules')
      const message = smartRoutingErrorMessage(caught, '开关保存失败，请稍后重试')
      setError(message)
      toast.error(message)
    } finally {
      setPending(null)
    }
  }

  return <div className="flex flex-col gap-4">
    {error && <Alert variant="destructive">
      <AlertTitle>{conflict ? '规则已被更新' : state === 'error' ? '事件中枢加载失败' : '操作未完成'}</AlertTitle>
      <AlertDescription>{error}</AlertDescription>
      <AlertAction>
        <Button type="button" variant="outline" size="sm" onClick={() => { setConflict(false); reload(retryScope) }}>重新读取</Button>
      </AlertAction>
    </Alert>}
    {!view && state === 'loading' && <>
      <Skeleton className="h-8 w-64" />
      <Frame spacing="sm" aria-busy="true">
        <FrameHeader><FrameTitle role="heading" aria-level={2}>正在加载事件中枢</FrameTitle></FrameHeader>
        <FramePanel className="p-0">
          <div className="flex flex-col gap-3 p-4" role="status" aria-live="polite">
            <span className="sr-only">正在加载事件中枢</span>
            {[0, 1, 2, 3].map(item => <Skeleton key={item} className="h-12 w-full" />)}
          </div>
        </FramePanel>
      </Frame>
    </>}
    {view && <WorkspaceTabs value={tab} onValueChange={value => setTab(value as TabId)} className="min-w-0 gap-4">
      <div className="@container flex min-w-0 items-center justify-between gap-2 border-b">
        <div className="flex min-w-0 items-center gap-1 overflow-x-auto pb-1">
          <TabsList variant="line" aria-label="事件中枢视图">
            {TABS.map(({ id, label, icon: Icon }) => <TabsTrigger key={id} value={id}
              className={id === 'workbench' || id === tab ? undefined : 'hidden @min-[42rem]:inline-flex'}>
              <Icon data-icon="inline-start" aria-hidden className="hidden @min-[42rem]:block" />
              {id === 'webhook' ? <span><span className="@max-[42rem]:sr-only">Webhook </span>接入</span> : label}
              {id === 'workbench' && view.pendingCount > 0 && <Badge variant="warning-light" radius="full"
                className={tab === 'workbench' ? 'tabular-nums' : 'hidden tabular-nums @min-[42rem]:inline-flex'}>
                <span className="sr-only">待处理 {view.pendingCount} 条</span>
                <span aria-hidden>{view.pendingCount > 99 ? '99+' : view.pendingCount}</span>
              </Badge>}
            </TabsTrigger>)}
          </TabsList>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" size="icon-sm" variant="ghost" aria-label="更多视图" className="@min-[42rem]:hidden">
                <Ellipsis aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {TABS.filter(({ id }) => id !== 'workbench' && id !== tab).map(({ id, label, icon: Icon }) =>
                <DropdownMenuItem key={id} onSelect={() => setTab(id)}><Icon aria-hidden />{label}</DropdownMenuItem>)}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div className="flex shrink-0 items-center gap-2 pb-1">
          <Badge variant={view.enabled ? 'success-light' : 'outline'}>{view.enabled ? '已启用' : '已暂停'}</Badge>
          <Label htmlFor="smart-routing-enabled">自动处理</Label>
          <Switch id="smart-routing-enabled" checked={view.enabled} disabled={pending !== null}
            aria-label="事件中枢总开关" onCheckedChange={checked => void toggle(checked)} />
        </div>
      </div>
      {view.agents.length === 0 && tab !== 'workbench' && <Alert variant="info">
        <AlertTitle>还没有可用的助手</AlertTitle>
        <AlertDescription>事件中枢只能把事件交给你名下已启用的助手。先到助手管理启用一个，再回来配置。</AlertDescription>
        <AlertAction><Button asChild variant="outline" size="sm"><a href="/assistants">去助手管理</a></Button></AlertAction>
      </Alert>}
      <TabsContent value="workbench" className="min-w-0">
        <Workbench view={view} onCount={onCount} go={setTab} />
      </TabsContent>
      <TabsContent value="assistant" className="min-w-0">
        {assistant && <AssistantPanel view={view} rules={draft} draft={assistant} pending={pending !== null}
          saving={pending === 'assistant'} onChange={setAssistant} onSave={() => void saveSettings()} onAppend={appendPrinciple} />}
      </TabsContent>
      <TabsContent value="rules" className="min-w-0">
        <div className="flex min-w-0 flex-col gap-4">
          <RulesPanel rules={draft} assistantId={view.assistant.enabled ? view.assistant.agentId : undefined}
            onPrinciple={appendPrinciple} agents={view.agents} dirty={dirty} pending={pending !== null}
            onChange={setDraft} onSave={() => void save()} onReset={() => setDraft(view.rules)} />
        </div>
      </TabsContent>
      <TabsContent value="webhook">
        <WebhookPanel endpoint={view.endpoint} keys={view.keys} onChanged={() => { reload('keys'); notifyChanged() }} />
      </TabsContent>
      <TabsContent value="runs"><RunsPanel /></TabsContent>
    </WorkspaceTabs>}
  </div>
}
