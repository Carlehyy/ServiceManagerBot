import { useCallback, useEffect, useRef, useState } from 'react'
import { BellRing, History, ListChecks, Webhook } from 'lucide-react'
import { toast } from 'sonner'
import { PageHead } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import {
  SMART_ROUTING_CHANGED_EVENT, getSmartRouting, saveSmartRoutingEnabled, saveSmartRoutingRules, smartRoutingErrorMessage,
  type SmartRoutingRule, type SmartRoutingView,
} from './smartRoutingApi'
import { sameRules } from './smartRoutingFlow'
import { AttentionPanel } from './AttentionPanel'
import { RoutingOverview } from './RoutingOverview'
import { RulesPanel } from './RulesPanel'
import { RunsPanel } from './RunsPanel'
import { WebhookPanel } from './WebhookPanel'

const TABS = [
  { id: 'rules', label: '规则', icon: ListChecks, tone: 'text-info-foreground dark:text-info' },
  { id: 'webhook', label: 'Webhook 接入', icon: Webhook, tone: 'text-success-foreground dark:text-success' },
  { id: 'runs', label: '执行记录', icon: History, tone: 'text-muted-foreground' },
  { id: 'attention', label: '需要你处理', icon: BellRing, tone: 'text-warning-foreground dark:text-warning' },
] as const
type TabId = (typeof TABS)[number]['id']

function notifyChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(SMART_ROUTING_CHANGED_EVENT))
}

/**
 * 智能路由（/smart-routing）：把外部事件按你自己的规则交给已启用的助手处理。
 * 页面只做四件事：配规则、接 Webhook、看处理结果、处理真正需要你决定的事项。
 */
export function SmartRoutingPage() {
  const [view, setView] = useState<SmartRoutingView | null>(null)
  const [draft, setDraft] = useState<SmartRoutingRule[]>([])
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [pending, setPending] = useState<'save' | 'toggle' | null>(null)
  const [tab, setTab] = useState<TabId>('rules')
  const [reloadToken, setReloadToken] = useState(0)
  const keepDraft = useRef(false)
  const sequence = useRef(0)

  /** 重新读取；keepDraft=true 时保留未保存的规则草稿（密钥、待办变化不该冲掉正在写的规则）。 */
  const reload = useCallback((keep: boolean) => {
    keepDraft.current = keep
    setReloadToken(value => value + 1)
  }, [])

  useEffect(() => {
    const request = ++sequence.current
    const controller = new AbortController()
    getSmartRouting(controller.signal)
      .then(next => {
        if (request !== sequence.current) return
        setView(next)
        if (!keepDraft.current) setDraft(next.rules)
        keepDraft.current = false
        setError('')
        setState('ready')
      })
      .catch(caught => {
        if (request !== sequence.current || controller.signal.aborted) return
        setError(smartRoutingErrorMessage(caught, '智能路由加载失败，请稍后重试'))
        setState('error')
      })
    return () => { controller.abort() }
  }, [reloadToken])

  const dirty = view !== null && !sameRules(draft, view.rules)

  const save = async () => {
    if (!view) return
    setPending('save')
    try {
      const next = await saveSmartRoutingRules(draft, view.revision)
      setView(next)
      setDraft(next.rules)
      setConflict(false)
      toast.success('规则已保存')
      notifyChanged()
    } catch (caught) {
      const message = smartRoutingErrorMessage(caught, '规则保存失败，请稍后重试')
      setConflict(message.includes('刷新'))
      setError(message)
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
      setView(next)
      toast.success(enabled ? '智能路由已启用' : '智能路由已暂停')
      notifyChanged()
    } catch (caught) {
      const message = smartRoutingErrorMessage(caught, '开关保存失败，请稍后重试')
      setError(message)
      toast.error(message)
    } finally {
      setPending(null)
    }
  }

  return <div className="flex flex-col gap-4">
    <PageHead title="智能路由" desc="把外部事件交给你的助手自动处理；只有需要你决定时才提醒。"
      right={view ? <div className="flex items-center gap-2">
        <Badge variant={view.enabled ? 'success-light' : 'outline'}>{view.enabled ? '已启用' : '已暂停'}</Badge>
        <Label htmlFor="smart-routing-enabled" className="text-sm">自动处理</Label>
        <Switch id="smart-routing-enabled" checked={view.enabled} disabled={pending !== null}
          aria-label="智能路由总开关" onCheckedChange={checked => void toggle(checked)} />
      </div> : null} />
    {error && <Alert variant="destructive">
      <AlertTitle>{conflict ? '规则已被更新' : state === 'error' ? '智能路由加载失败' : '操作未完成'}</AlertTitle>
      <AlertDescription>{error}</AlertDescription>
      <AlertAction>
        <Button type="button" variant="outline" size="sm" onClick={() => { setConflict(false); reload(false) }}>重新读取</Button>
      </AlertAction>
    </Alert>}
    {!view && state === 'loading' && <>
      <CardSkeleton />
      <Frame spacing="sm" aria-busy="true">
        <FrameHeader><FrameTitle role="heading" aria-level={2}>正在加载智能路由</FrameTitle></FrameHeader>
        <FramePanel className="p-0">
          <div className="flex flex-col gap-3 p-4" role="status" aria-live="polite">
            <span className="sr-only">正在加载智能路由</span>
            {[0, 1, 2, 3].map(item => <Skeleton key={item} className="h-12 w-full" />)}
          </div>
        </FramePanel>
      </Frame>
    </>}
    {view && <>
      <RoutingOverview view={view} />
      {view.agents.length === 0 && <Alert variant="info">
        <AlertTitle>还没有可用的助手</AlertTitle>
        <AlertDescription>智能路由只能把事件交给你名下已启用的助手。先到助手管理启用一个，再回来建规则。</AlertDescription>
        <AlertAction><Button asChild variant="outline" size="sm"><a href="/assistants">去助手管理</a></Button></AlertAction>
      </Alert>}
      <WorkspaceTabs value={tab} onValueChange={value => setTab(value as TabId)} className="gap-4">
        <TabsList className="w-full sm:w-fit" aria-label="智能路由视图">
          {TABS.map(({ id, label, icon: Icon, tone }) => <TabsTrigger key={id} value={id} className="group/trigger">
            <Icon data-icon="inline-start" aria-hidden className={cn('hidden opacity-70 group-data-[state=active]/trigger:opacity-100 sm:block', tone)} />
            {id === 'attention' ? <><span className="sm:hidden">待处理</span><span className="hidden sm:inline">{label}</span></> : label}
            {id === 'attention' && view.pendingCount > 0 && <Badge variant="warning-light" radius="full" className="tabular-nums">
              <span className="sr-only">待处理 {view.pendingCount} 条</span>
              <span aria-hidden>{view.pendingCount > 99 ? '99+' : view.pendingCount}</span>
            </Badge>}
          </TabsTrigger>)}
        </TabsList>
        <TabsContent value="rules">
          <RulesPanel rules={draft} agents={view.agents} dirty={dirty} pending={pending !== null}
            onChange={setDraft} onSave={() => void save()} onReset={() => setDraft(view.rules)} />
        </TabsContent>
        <TabsContent value="webhook">
          <WebhookPanel endpoint={view.endpoint} keys={view.keys} onChanged={() => { reload(true); notifyChanged() }} />
        </TabsContent>
        <TabsContent value="runs"><RunsPanel /></TabsContent>
        <TabsContent value="attention">
          <AttentionPanel onChanged={() => { reload(true); notifyChanged() }} />
        </TabsContent>
      </WorkspaceTabs>
    </>}
  </div>
}

/** 概览卡的占位骨架，和真实布局一致（4 列指标），避免加载时整页空白。 */
function CardSkeleton() {
  return <div className="grid grid-cols-2 gap-4 lg:grid-cols-4" role="status" aria-live="polite" aria-label="正在加载智能路由概览">
    <span className="sr-only">正在加载智能路由概览</span>
    {[0, 1, 2, 3].map(item => <Skeleton key={item} className="h-20 w-full" />)}
  </div>
}
