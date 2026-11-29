import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import type { Cfg } from '@/lib/botConfig'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Skeleton } from '@/components/ui/skeleton'
import { BotRolesPage } from './RolesPage'
import { AccessControlCard, accessListKey } from './AccessListCard'
import { CommandPermitsCard, DeprecatedSenderListsCard, type UsersCfgView } from './UsersOwned'

/**
 * 用户配置壳页（04）：唯一的名单与角色管理面，单页四小节——
 * ① 角色名单（一人一角色） ② 角色策略（含派发与审计，保留在角色区之后）
 * ③ 接入名单（谁能被 Bot 回话，含弃用 sender_* 只读块） ④ 命令许可名单。
 * 统一页头在本页；子块不再自带 PageHead。接入/命令名单读写走 GET/PUT /api/admin/config
 * 的 values（键清单见 OWNERSHIP.md，系统配置表单已跳过）。
 */
export function UsersPage() {
  const [cfg, setCfg] = useState<Cfg | null>(null)
  const load = () => botApi<Cfg>('GET', '/config').then(setCfg).catch((e: any) => toast.error(e.message))
  useEffect(() => { load() }, [])
  return <>
    <PageHead title="用户配置" desc="名单与角色的唯一入口：管理员/团队成员两份工号名单（一人一角色）、三种角色的 Pi 运行时权限、按来源的接入黑白名单（私聊/群/群成员）、/定时 与 /监听 命令许可名单，以及管理员对外派发与交办审计。角色名单决定「谁是什么角色」；接入名单只决定「能不能被 Bot 回话」——白名单不能提升角色，黑名单不能代替除名，两层互不替代。" />
    <div className="space-y-8">
      <section aria-label="角色与策略区" className="space-y-6">
        <BotRolesPage onSaved={load} />
      </section>
      <section aria-label="接入名单区" className="space-y-3">
        <h2 id="users-access-lists" className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">③ 接入名单 · 谁能被 Bot 回话</h2>
        <Alert>
          <AlertDescription>
            这一层只控制消息入口：<strong>接入白名单不能把任何人提升为团队成员或管理员；接入黑名单也不能代替从上方角色名单除名</strong>
            （拉黑只是拒绝唤醒，除名才改变角色）。未列入两份角色名单的工号一律按游客处理，只能使用已发布 FAQ 问答。
          </AlertDescription>
        </Alert>
        {cfg ? <AccessControlCard key={accessListKey(cfg.values)} cfg={cfg} onSaved={load} /> : <Skeleton className="h-64" />}
        {cfg && <DeprecatedSenderListsCard cfg={cfg as UsersCfgView} />}
      </section>
      <section aria-label="命令许可区" className="space-y-3">
        <h2 id="users-command-permits" className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">④ 命令许可名单 · 允许谁用 /定时、/监听</h2>
        {cfg ? <CommandPermitsCard key={`cmd-${(cfg.values.schedule_allowed || []).join('|')}-${(cfg.values.watcher_allowed || []).join('|')}`} cfg={cfg as UsersCfgView} onSaved={load} /> : <Skeleton className="h-52" />}
      </section>
    </div>
  </>
}
