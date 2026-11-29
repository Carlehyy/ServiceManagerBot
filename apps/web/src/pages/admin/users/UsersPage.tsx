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
import { CommandPermitsCard, DeprecatedSenderListsCard, type UsersCfgView } from './UsersOwned'

const ACCESS_HASHES = new Set(['users-access-lists', 'users-command-permits'])

function hashId(): string {
  return window.location.hash.replace(/^#/, '')
}

function tabFromHash(): 'roles' | 'access' {
  return ACCESS_HASHES.has(hashId()) ? 'access' : 'roles'
}

/** 用户配置：角色与接入分层管理，派发与审计仍归属角色工作区。 */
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
        <TabsTrigger value="access" className="gap-2"><ListChecks />接入与命令名单</TabsTrigger>
      </TabsList>

      <TabsContent value="roles" className="mt-5">
        <BotRolesPage onSaved={load} />
      </TabsContent>

      <TabsContent value="access" className="mt-5 space-y-6">
        <Alert className="border-primary/15 bg-mint/35">
          <AlertDescription>接入名单只控制是否回应，不改变角色；名单外人员始终是游客。</AlertDescription>
        </Alert>
        <section aria-labelledby="users-access-lists" className="space-y-4">
          <div>
            <h2 id="users-access-lists" className="scroll-mt-20 text-base font-bold">消息接入名单</h2>
          </div>
          {cfg ? <AccessControlCard key={accessListKey(cfg.values)} cfg={cfg} onSaved={load} /> : <Skeleton className="h-64" />}
          {cfg && <DeprecatedSenderListsCard cfg={cfg as UsersCfgView} />}
        </section>
        <section aria-labelledby="users-command-permits" className="space-y-4">
          <div>
            <h2 id="users-command-permits" className="scroll-mt-20 text-base font-bold">旧版命令许可名单</h2>
            <p className="mt-1 text-xs text-muted-foreground"><code>schedule_allowed</code> 已弃用（定时任务仅管理员可用）；<code>watcher_allowed</code> 仍用于 <code>/监听</code>。</p>
          </div>
          {cfg ? <CommandPermitsCard key={`cmd-${(cfg.values.schedule_allowed || []).join('|')}-${(cfg.values.watcher_allowed || []).join('|')}`} cfg={cfg as UsersCfgView} onSaved={load} /> : <Skeleton className="h-52" />}
        </section>
      </TabsContent>
    </Tabs>
  </>
}
