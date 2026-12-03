import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, MessageSquare, Send } from 'lucide-react'
import { PageHead } from '@/components/layout'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { PermissionPolicySections } from './RolesPage'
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

export function UsersPage() {
  const [section, setSection] = useState<PermissionSection>(() => permissionSectionFromHash(window.location.hash) ?? 'roles')
  const sectionNav = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let frame = 0
    const syncSection = () => {
      const hash = window.location.hash
      const next = permissionSectionFromHash(hash)
      if (hash && !next) return
      setSection(next ?? 'roles')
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
    <details className="mb-4 rounded-lg border bg-card">
      <summary className="cursor-pointer list-none px-4 py-2.5 text-sm font-medium text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        权限如何判断？（收到消息 / 主动发送规则）
      </summary>
      <div className="grid gap-3 border-t p-4 md:grid-cols-2">
        <PermissionFlow
          title="收到消息"
          icon={<MessageSquare className="size-4" aria-hidden />}
          steps={['核实来源与触发', '查人员黑白名单', '按归属角色处理']}
          note="私聊直回，群引用本轮消息。原路回复无需主动推送授权。"
        />
        <PermissionFlow
          title="主动发送"
          icon={<Send className="size-4" aria-hidden />}
          steps={['确认发起工号', '查角色的即时或定时授权', '只发角色允许的收件人']}
          note="后台操作先绑定工号。管理员也必须通过授权检查，收件人限白名单内。"
        />
      </div>
    </details>
    <Tabs value={section} onValueChange={selectSection} activationMode="manual">
      <div ref={sectionNav} className="scroll-mt-4">
        <TabsList aria-label="权限配置分区" className="h-auto w-full flex-wrap border sm:w-fit">
          {PERMISSION_SECTIONS.map(item => <TabsTrigger key={item.id} value={item.id}>{item.label}</TabsTrigger>)}
        </TabsList>
      </div>
      <PermissionPolicySections section={section} />
    </Tabs>
  </>
}
