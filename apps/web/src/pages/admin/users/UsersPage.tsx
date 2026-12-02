import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, MessageSquare, Send } from 'lucide-react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import type { Cfg } from '@/lib/botConfig'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { PermissionPolicySections } from './RolesPage'
import { AccessControlCard, accessListKey } from './AccessListCard'
import { PERMISSION_SECTIONS, permissionSectionFromHash, type PermissionSection } from './permissionSections'

function PermissionFlow({ title, icon, steps, note }: { title: string; icon: ReactNode; steps: string[]; note: string }) {
  return <section className="min-w-0 rounded-lg border bg-card p-4 sm:p-5">
    <h2 className="flex items-center gap-2.5 text-sm font-bold">
      <span className="grid size-8 place-items-center rounded-md bg-mint text-green-strong">{icon}</span>
      {title}
    </h2>
    <ol className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
      {steps.map((step, index) => <li key={step} className="flex items-center gap-2">
        {index > 0 && <ArrowRight className="size-3.5 text-muted-foreground" aria-hidden />}
        {step}
      </li>)}
    </ol>
    <p className="mt-2 text-xs leading-5 text-muted-foreground">{note}</p>
  </section>
}

function AccessPanel() {
  const [cfg, setCfg] = useState<Cfg | null>(null)
  const [loadError, setLoadError] = useState(false)
  const load = useCallback(async () => {
    setLoadError(false)
    try {
      setCfg(await botApi<Cfg>('GET', '/config'))
    } catch (error) {
      setLoadError(true)
      toast.error(error instanceof Error ? error.message : '群名单加载失败')
    }
  }, [])
  useEffect(() => { void load() }, [load])

  return <div className="space-y-5">
    <section aria-labelledby="permission-inbound-title" className="rounded-lg border bg-card p-4 sm:p-5">
      <h2 id="permission-inbound-title" className="text-base font-bold">哪些消息可以触发机器人</h2>
      <dl className="mt-3 grid gap-3 sm:grid-cols-2">
        <div className="rounded-md bg-muted/40 p-3.5">
          <dt className="font-bold">可信私聊</dt>
          <dd className="mt-1 text-sm leading-6 text-muted-foreground">确认来源和发件工号后查人员名单。获准的会话只在该私聊中使用。</dd>
        </div>
        <div className="rounded-md bg-muted/40 p-3.5">
          <dt className="font-bold">开放群内单独点名</dt>
          <dd className="mt-1 text-sm leading-6 text-muted-foreground">群和发件人须通过群名单检查；还要能验证单独 @机器人，并能引用这条原消息。普通群消息和 @全体（即使同时 @机器人）都静默。</dd>
        </div>
      </dl>
      <Alert variant="warning" className="mt-4">
        <AlertTitle>真实群消息暂保持静默</AlertTitle>
        <AlertDescription>当前网关尚未接入可信点名验证。登记群名单后，真实群消息仍保持静默。</AlertDescription>
      </Alert>
    </section>
    {loadError && <Alert variant="destructive">
      <AlertTitle>群名单加载失败</AlertTitle>
      <AlertDescription>
        <Button type="button" variant="outline" size="sm" onClick={() => void load()}>重新加载群名单</Button>
      </AlertDescription>
    </Alert>}
    {cfg ? <AccessControlCard key={accessListKey(cfg.values)} cfg={cfg} onSaved={load} /> : !loadError && <Skeleton className="h-64" />}
  </div>
}

export function UsersPage() {
  const [section, setSection] = useState<PermissionSection>(() => permissionSectionFromHash(window.location.hash) ?? 'access')
  const sectionNav = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let frame = 0
    const syncSection = () => {
      const hash = window.location.hash
      const next = permissionSectionFromHash(hash)
      if (hash && !next) return
      setSection(next ?? 'access')
      window.cancelAnimationFrame(frame)
      if (next) frame = window.requestAnimationFrame(() => sectionNav.current?.scrollIntoView({ block: 'start' }))
    }
    syncSection()
    window.addEventListener('hashchange', syncSection)
    return () => {
      window.cancelAnimationFrame(frame)
      window.removeEventListener('hashchange', syncSection)
    }
  }, [])

  function selectSection(value: string) {
    const next = PERMISSION_SECTIONS.find(item => item.id === value)
    if (!next) return
    setSection(next.id)
    window.history.replaceState(window.history.state, '', next.hash)
  }

  return <>
    <PageHead title="权限配置" />
    <div className="mb-5 grid gap-3 md:grid-cols-2">
      <PermissionFlow
        title="收到消息"
        icon={<MessageSquare className="size-4" aria-hidden />}
        steps={['核实来源与触发', '查人员黑白名单', '按唯一角色处理']}
        note="私聊直回，群引用本轮消息。原路回复无需主动推送授权。"
      />
      <PermissionFlow
        title="主动发送"
        icon={<Send className="size-4" aria-hidden />}
        steps={['确认发起工号', '查角色的即时或定时授权', '私聊允许的收件人']}
        note="后台操作先绑定工号。管理员也必须通过授权检查。"
      />
    </div>
    <Tabs value={section} onValueChange={selectSection} activationMode="manual">
      <div ref={sectionNav} className="scroll-mt-4">
        <TabsList aria-label="权限配置分区" className="h-auto w-full flex-wrap border sm:w-fit">
          {PERMISSION_SECTIONS.map(item => <TabsTrigger key={item.id} value={item.id}>{item.label}</TabsTrigger>)}
        </TabsList>
      </div>
      <TabsContent value="access" forceMount className="mt-3 data-[state=inactive]:hidden">
        <AccessPanel />
      </TabsContent>
      <PermissionPolicySections section={section} />
    </Tabs>
  </>
}
