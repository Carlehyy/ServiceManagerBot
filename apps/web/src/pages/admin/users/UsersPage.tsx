import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import type { Cfg } from '@/lib/botConfig'
import { PageHead } from '@/components/layout'
import { Skeleton } from '@/components/ui/skeleton'
import { BotRolesPage } from './RolesPage'
import { AccessControlCard, accessListKey } from './AccessListCard'

/** 用户配置壳页（00）：并列展示原「岗位与权限」块 + 从配置页拆出的「接入名单」块。不改名单语义、不改后端。 */
export function UsersPage() {
  const [cfg, setCfg] = useState<Cfg | null>(null)
  const load = () => botApi<Cfg>('GET', '/config').then(setCfg).catch((e: any) => toast.error(e.message))
  useEffect(() => { load() }, [])
  return <>
    <PageHead title="用户配置" desc="人员与角色的唯一入口：两份工号名单（一人一角色）、三种角色的 Pi 运行时权限、团队工作区根、对外派发与审计，以及按来源的收消息名单（私聊/群/群成员白黑名单）。" />
    <div className="space-y-8">
      <BotRolesPage />
      {cfg ? <AccessControlCard key={accessListKey(cfg.values)} cfg={cfg} onSaved={load} /> : <Skeleton className="h-64" />}
    </div>
  </>
}
