import { NoticeSettings } from './NoticeSettings'
import { HubAccount } from './navigation'
import { PAGE_ANCHOR_EVENT } from '@/lib/router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Bot, FlaskConical, Settings2, LayoutDashboard, History, ListChecks, NotebookText, Webhook } from 'lucide-react'
import { api } from '@/lib/api'
import { toast } from 'sonner'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { IconTile } from '@/components/reui/icon-tile'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/spinner'
import { Switch } from '@/components/ui/switch'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  OPEN_ASSISTANT_BRIEFS_EVENT, SMART_ROUTING_CHANGED_EVENT, getSmartRouting, onAssistantSaved, saveAssistant, saveSmartRoutingEnabled, saveSmartRoutingRules, smartRoutingErrorMessage,
  type AssistantSettings, type SmartRoutingRule, type SmartRoutingView,
} from './smartRoutingApi'
import { routingToggleIsCurrent, sameRules } from './smartRoutingFlow'
import { AssistantPanel } from './AssistantPanel'
import { Workbench } from './Workbench'
import { RulesPanel } from './RulesPanel'
import { EventsPanel } from './EventsPanel'
import { WebhookPanel } from './WebhookPanel'

const TABS = [
  { id: 'overview', label: '事件总览', icon: LayoutDashboard },
  { id: 'rules', label: '路由规则', icon: ListChecks },
  { id: 'channels', label: '事件通道', icon: Webhook },
  { id: 'runs', label: '执行记录', icon: History },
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
  const [toggleRequest, setToggleRequest] = useState<{ enabled: boolean; revision: string } | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [focusTest, setFocusTest] = useState(false)
  const openStrategy = (test = false) => { setFocusTest(test); setSettingsOpen(true) }
  const [tab, changeTab] = useState<TabId>(
    () => TABS.find(item => typeof location !== 'undefined' && location.hash.split('/')[0] === '#' + item.id)?.id ?? 'overview',
  )
  const version = useRef(0)
  const saved = useRef(Promise.resolve())
  useEffect(() => {
    function navigate() {
      const next = TABS.find(t => location.hash.split('/')[0] === '#' + t.id)
      changeTab(next?.id ?? 'overview')
    }
    const names=['hashchange','popstate',PAGE_ANCHOR_EVENT]
    names.forEach(name=>window.addEventListener(name,navigate))
    return ()=>names.forEach(name=>window.removeEventListener(name,navigate))
  }, [])
  const [ruleSource, setRuleSource] = useState('')
  const setTab = (id: TabId, source = '') => {
    const url = new URL(location.href)
    url.hash = id === 'overview' ? '' : id
    // 焦点、按下和 click 可能属于同一次激活。地址同步更新，比 React 下一次渲染更早。
    if (!source && (id === tab || url.hash === location.hash)) return
    if ((id === 'channels' || id === 'rules') && !error && !pending) reload('keys')
    setRuleSource(source)
    changeTab(id)
    if (url.hash !== location.hash) {
      history.pushState({ ...history.state, hubParent: undefined }, '', url)
    }
  }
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
          setView(current => current && { ...current, assistant: next.assistant, previousAgentId: next.previousAgentId, personal: next.personal, agents: next.agents })
          setAssistant(next.assistant)
        } else if (scope === 'rules') {
          setView(current => current && { ...current, enabled: next.enabled, rules: next.rules, revision: next.revision, agents: next.agents })
          setDraft(next.rules)
        } else if (scope === 'keys') {
          setView(current => current ? { ...current, projects:next.projects,keys: next.keys } : next)
        } else {
          setView(next)
          version.current=next.savedDraft?.version??0
          const recover=next.savedDraft?.rules.length && next.savedDraft.base===next.revision
          setDraft(recover?next.savedDraft!.rules:next.rules)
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

  useEffect(() => onAssistantSaved(next => {
    // Keep unfinished edits. A conflicting save still has to pass the server revision check.
    if (pending || !view || assistant !== view.assistant) return
    setView(current => current && { ...current, assistant: next.assistant, previousAgentId: next.previousAgentId, personal: next.personal, agents: next.agents })
    setAssistant(next.assistant)
  }), [assistant, pending, view])

  const fallback = view?.assistant
  const lead = fallback?.agentId === '@personal' ? view?.personal && { name: view.personal.name, online: view.personal.ready }
    : view?.agents.find(a => a.id === fallback?.agentId)
  const dirty = view !== null && !sameRules(draft, view.rules)
  useEffect(()=>{
    const refresh=()=>{
      if(dirty || pending || assistant!==view?.assistant){
        toast.info('方案已更新，当前未保存的内容已保留')
        return
      }
      reload('all')
    }
    window.addEventListener('smbot:strategy-saved',refresh)
    const keys = () => reload('keys')
    window.addEventListener('smbot:channels-changed',keys)
    return ()=> {
      window.removeEventListener('smbot:strategy-saved',refresh)
      window.removeEventListener('smbot:channels-changed',keys)
    }
  },[dirty,pending,assistant,view,reload])
  const toggleCurrent = toggleRequest !== null && routingToggleIsCurrent(toggleRequest, view)

  const onCount = useCallback((total: number) => {
    if (view?.pendingCount === total) return
    setView(current => current && current.pendingCount !== total ? { ...current, pendingCount: total } : current)
    notifyChanged()
  }, [view?.pendingCount])

  function persist(rules: SmartRoutingRule[], base = view!.revision) {
    saved.current = saved.current
      .then(async () => {
        const result = await api<{ version: number }>('PUT', '/api/admin/smart-routing/draft', {
          base,
          rules,
          version: version.current,
        })
        version.current = result.version
      })
      .catch(() => {
        toast.error('草稿未保存，请保留当前页面并核对其他窗口的改动')
      })
  }
  function stage(rules: SmartRoutingRule[]) {
    setDraft(rules)
    persist(rules)
  }
  const save = async (rules = draft) => {
    if (!view) return
    setPending('save')
    setDraft(rules)
    try {
      const next = await saveSmartRoutingRules(rules, view.revision)
      setView(current => current && { ...current, revision: next.revision, rules: next.rules, legacyRules: next.legacyRules })
      setDraft(next.rules)
      setError('')
      setConflict(false)
      if (version.current || dirty) persist([], next.revision)
      toast.success(next.enabled ? '规则已保存' : '规则已保存，自动处理仍关闭')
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
    openStrategy()
    toast.success('已加入处理原则，请核对后保存设置')
  }

  const saveSettings = async () => {
    if (!assistant) return
    setPending('assistant')
    try {
      const next = await saveAssistant(assistant)
      setView(current => current && { ...current, assistant: next.assistant, previousAgentId: next.previousAgentId, personal: next.personal, agents: next.agents })
      setAssistant(next.assistant)
      setError('')
      setConflict(false)
      setSettingsOpen(false)
      toast.success('处理设置已保存')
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

  const toggle = async () => {
    if (!toggleRequest || pending || !toggleCurrent) return
    const { enabled, revision } = toggleRequest
    setPending('toggle')
    try {
      const next = await saveSmartRoutingEnabled(enabled, revision)
      setView(current => current && { ...current, enabled: next.enabled, revision: next.revision })
      setError('')
      toast.success(enabled ? '事件中枢已启用' : '事件中枢已暂停')
      notifyChanged()
    } catch (caught) {
      setRetryScope('rules')
      const message = smartRoutingErrorMessage(caught, '开关保存失败，请稍后重试')
      setConflict(message.includes('刷新'))
      setError(message)
      toast.error(message)
    } finally {
      setPending(null)
      setToggleRequest(null)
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
    {view && <HubAccount.Provider value={view.memberId}><WorkspaceTabs value={tab} onValueChange={value => setTab(value as TabId)} className="min-w-0 gap-4">
      <div className="@container flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="-m-1 flex min-w-0 max-w-full items-center overflow-x-auto p-1">
          <TabsList aria-label="事件中枢视图" className="shrink-0">
            {TABS.map(({ id, label, icon: Icon }) => <TabsTrigger key={id} value={id}
              onClick={event => {
                // Radix 处理按下、聚焦和键盘。辅助技术也可以只发 click。
                if (!event.defaultPrevented && event.button === 0 && !event.ctrlKey) setTab(id)
              }}>
              <Icon data-icon="inline-start" aria-hidden className="hidden @min-[25rem]:block" />
              {label}
              {id === 'overview' && view.pendingCount > 0 && <Badge variant="warning-light" radius="full"
                className="hidden tabular-nums @min-[42rem]:inline-flex">
                <span className="sr-only">待处理 {view.pendingCount} 条</span>
                <span aria-hidden>{view.pendingCount > 99 ? '99+' : view.pendingCount}</span>
              </Badge>}
            </TabsTrigger>)}
          </TabsList>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {tab === 'overview' && view.personal && <Button type="button" variant="outline" size="sm"
            aria-haspopup="dialog" onClick={event => window.dispatchEvent(new CustomEvent(OPEN_ASSISTANT_BRIEFS_EVENT, { detail: event.currentTarget }))}>
            <NotebookText data-icon="inline-start" aria-hidden />工作简报
          </Button>}
          {view.memberId && view.noticePreference && (
            <NoticeSettings key={view.memberId} memberId={view.memberId} preference={view.noticePreference} />
          )}
          <div className="flex items-center gap-2">
            <Label htmlFor="smart-routing-enabled">自动处理</Label>
            <Tooltip>
              <TooltipTrigger asChild>
                <Switch id="smart-routing-enabled" checked={view.enabled} disabled={pending !== null}
                  aria-label="事件中枢总开关" onCheckedChange={enabled => setToggleRequest({ enabled, revision: view.revision })} />
              </TooltipTrigger>
              <TooltipContent>开启后按路由规则处理消息。暂停后仍会接收消息并留档。</TooltipContent>
            </Tooltip>
            <Badge variant={view.enabled ? 'success-light' : 'outline'}>{view.enabled ? '已启用' : '已暂停'}</Badge>
          </div>
        </div>
      </div>
      <AlertDialog open={toggleRequest !== null} onOpenChange={open => { if (!open && !pending) setToggleRequest(null) }}>
        {toggleRequest && <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{toggleRequest.enabled ? '启用自动处理？' : '暂停自动处理？'}</AlertDialogTitle>
            <AlertDialogDescription>
              {toggleRequest.enabled
                ? '仅影响你的事件中枢。新收到的事件会按已保存的路由规则和处理策略交给助手。'
                : '仅影响你的事件中枢。新事件仍会留档，但暂停自动派发和续办。已交给助手的工作可能继续，规则和历史记录会保留。'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {!toggleCurrent && <p role="status" className="text-sm text-muted-foreground">规则或开关状态已更新，请关闭后重新确认。</p>}
          <AlertDialogFooter>
            <AlertDialogCancel variant="ghost" disabled={pending !== null}>取消</AlertDialogCancel>
            <AlertDialogAction disabled={pending !== null || !toggleCurrent} onClick={event => {
              event.preventDefault()
              void toggle()
            }}>
              {pending === 'toggle' && <Spinner data-icon="inline-start" />}
              {toggleRequest.enabled ? '确认启用' : '确认暂停'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>}
      </AlertDialog>
      {!view.personal && view.agents.length === 0 && tab === 'rules' && <Alert variant="info">
        <AlertTitle>还没有可用的助手</AlertTitle>
        <AlertDescription>事件中枢只能把事件交给你名下已启用的助手。先到助手管理启用一个，再回来配置。</AlertDescription>
        <AlertAction><Button asChild variant="outline" size="sm"><a href="/assistants">去助手管理</a></Button></AlertAction>
      </Alert>}
      <TabsContent tabIndex={-1} value="overview" className="min-w-0">
        <Workbench view={view} onCount={onCount} go={setTab} />
      </TabsContent>
      <TabsContent tabIndex={-1} value="rules" className="min-w-0">
        <div className="flex min-w-0 flex-col gap-4">
          <RulesPanel unsavedPolicy={assistant!==view.assistant} projects={view.projects} channels={view.keys} initialSource={ruleSource} rules={draft} assistant={assistant ?? undefined}
            onPrinciple={appendPrinciple} agents={view.agents} dirty={dirty} pending={pending !== null}
            onChange={stage} onSave={rules=>void save(rules)} onReset={() => {setDraft(view.rules);persist([])}} />
          <Frame spacing="sm">
            <FramePanel className="flex min-w-0 flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-1 basis-72 items-start gap-2">
                <IconTile variant="frame" size="sm" aria-hidden><Bot /></IconTile>
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <FrameTitle role="heading" aria-level={2}>未命中规则</FrameTitle>
                    {JSON.stringify(assistant) !== JSON.stringify(view.assistant) ? <Badge variant="warning-light">草稿未保存</Badge>
                      : fallback?.enabled && !lead?.online ? <Badge variant="warning-light">请检查助手连接</Badge>
                      : <Badge variant={fallback?.enabled && view.enabled ? 'success-light' : 'outline'}>
                        {!view.enabled ? '自动处理已暂停' : fallback?.enabled ? '已启用' : '未启用'}
                      </Badge>}
                  </div>
                  <p className="break-all text-sm text-muted-foreground">{fallback?.enabled
                    ? '规则未命中时，由' + (lead?.name || '已绑定的助手') + '判断。需要你决定的事项会出现在事件总览。'
                    : '未命中的消息只留记录。开启后，可由助理判断哪些事值得跟进。'}</p>
                  {fallback?.enabled && fallback.principles && <p className="line-clamp-2 break-all text-sm">
                    {fallback.principles}
                  </p>}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" onClick={() => openStrategy()}>
                  <Settings2 aria-hidden data-icon="inline-start" />编辑策略
                </Button>
                <Button type="button" variant="outline" onClick={() => openStrategy(true)}>
                  <FlaskConical aria-hidden data-icon="inline-start" />模拟测试
                </Button>
              </div>
            </FramePanel>
          </Frame>
          <Dialog open={settingsOpen} onOpenChange={open => { if (!pending) setSettingsOpen(open) }}>
            <DialogContent className="flex flex-col overflow-hidden sm:max-w-5xl">
              <DialogHeader>
                <DialogTitle>超级助理处理策略</DialogTitle>
                <DialogDescription>未命中规则时由助理判断，规则任务受阻时协助跟进。保存后与「工作事项」同步。</DialogDescription>
              </DialogHeader>
              <div className="-mx-1 flex min-h-0 flex-col gap-3 overflow-y-auto overscroll-contain px-1 py-1">
                {error && retryScope === 'assistant' && <Alert variant="destructive">
                  <AlertTitle>设置未保存</AlertTitle><AlertDescription>{error}</AlertDescription>
                  <AlertAction><Button type="button" variant="outline" size="sm" onClick={() => reload('assistant')}>重新读取</Button></AlertAction>
                </Alert>}
                {assistant && <AssistantPanel focusTest={focusTest} view={view} rules={draft} draft={assistant} pending={pending !== null}
                  saving={pending === 'assistant'} onChange={setAssistant} onSave={() => void saveSettings()} onAppend={appendPrinciple} />}
              </div>
            </DialogContent>
          </Dialog>
        </div>
      </TabsContent>
      <TabsContent tabIndex={-1} value="channels" className="min-w-0">
        <WebhookPanel autoEnabled={view.enabled} fallback={view.assistant.enabled} rules={view.rules} onRules={source => setTab('rules', source)} endpoint={view.endpoint} keys={view.keys} onChanged={() => { reload('keys'); notifyChanged() }} />
      </TabsContent>
      <TabsContent tabIndex={-1} value="runs" className="min-w-0"><EventsPanel onCount={onCount} /></TabsContent>
    </WorkspaceTabs></HubAccount.Provider>}
  </div>
}
