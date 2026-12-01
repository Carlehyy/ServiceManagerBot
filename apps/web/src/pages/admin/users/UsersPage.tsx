import { useEffect, useState } from 'react'
import { ListChecks, ShieldCheck } from 'lucide-react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import type { Cfg } from '@/lib/botConfig'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { BotRolesPage } from './RolesPage'
import { AccessControlCard, accessListKey } from './AccessListCard'

/** 兼容旧深链锚点（users-command-permits 的区块已随旧命令名单入口移除，仅保留切页语义）。 */
const ACCESS_HASHES = new Set(['users-access-lists', 'users-command-permits'])

function hashId(): string {
  return window.location.hash.replace(/^#/, '')
}

function tabFromHash(): 'roles' | 'access' {
  return ACCESS_HASHES.has(hashId()) ? 'access' : 'roles'
}

/**
 * 用户配置：① 角色与访问策略（policy.people 即人员白名单）、② 群接入名单。
 * 私聊人员白/黑名单与旧命令许可名单（schedule_allowed / watcher_allowed）不再提供编辑入口：
 * 人员一律在「角色、派发与审计」的 policy.people / policy.blocked 中维护，本页不写旧键。
 */
export function UsersPage() {
  const [cfg, setCfg] = useState<Cfg | null>(null)
  const [tab, setTab] = useState<'roles' | 'access'>(tabFromHash)
  const load = () => botApi<Cfg>('GET', '/config').then(setCfg).catch((e: any) => toast.error(e.message))
  useEffect(() => { load() }, [])

  useEffect(() => {
    const syncTab = () => {
      const next = tabFromHash()
      setTab(current => (current === next ? current : next))
    }
    window.addEventListener('hashchange', syncTab)
    return () => window.removeEventListener('hashchange', syncTab)
  }, [])

  useEffect(() => {
    const scrollToHash = () => {
      const id = hashId()
      if (tab !== 'access' || !ACCESS_HASHES.has(id)) return
      document.getElementById(id)?.scrollIntoView({ block: 'start' })
    }
    const timer = window.setTimeout(scrollToHash, 0)
    window.addEventListener('hashchange', scrollToHash)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('hashchange', scrollToHash)
    }
  }, [tab, cfg])

  return <>
    <PageHead title="用户配置" />
    <Tabs value={tab} onValueChange={value => setTab(value as 'roles' | 'access')}>
      <TabsList className="w-full sm:w-fit">
        <TabsTrigger value="roles" className="gap-2"><ShieldCheck />角色、派发与审计</TabsTrigger>
        <TabsTrigger value="access" className="gap-2"><ListChecks />群接入名单</TabsTrigger>
      </TabsList>

      <TabsContent value="roles" className="mt-5">
        <BotRolesPage />
      </TabsContent>

      <TabsContent value="access" className="mt-5 space-y-6">
        <Alert className="border-primary/15 bg-mint/35">
          <AlertDescription>群名单只控制哪些群可响应，不提升角色；私聊人员白/黑名单已并入「角色、派发与审计」的人员指派与拉黑。</AlertDescription>
        </Alert>
        <section aria-labelledby="users-access-lists" className="space-y-4">
          <div>
            <h2 id="users-access-lists" className="scroll-mt-20 text-base font-bold">群接入名单</h2>
          </div>
          {cfg ? <AccessControlCard key={accessListKey(cfg.values)} cfg={cfg} onSaved={load} /> : <Skeleton className="h-64" />}
        </section>
      </TabsContent>
    </Tabs>
  </>
}
