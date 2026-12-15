import { useEffect } from 'react'
import { PageHead } from '@/components/layout'
import { usePolicyDraft } from './policyDraftContext'
import { PolicyDraftFrame } from './policyDraftFrame'
import { PolicyBindingsCard, PolicyPeopleCard } from './PolicyEditor'
import { AccessPanel } from './AccessListCard'
import { PolicyMigrationCard } from './PolicyMigrationCard'
import { McpAccessCard } from './McpAccessCard'

/**
 * 用户配置：人员白名单与黑名单、群接入（启用群列表）、后台账号绑定、MCP 令牌与旧名单迁移。
 * 策略草稿与角色配置 / 助手配置共享，保存统一走顶部「保存权限策略」。
 */
export function UsersPage() {
  return <>
    <PageHead title="用户配置" desc="人员名单与黑名单、群接入与后台绑定" />
    <PolicyDraftFrame><PeopleSections /></PolicyDraftFrame>
  </>
}

function PeopleSections() {
  const { draft, view, update } = usePolicyDraft()
  useEffect(() => {
    // 权限快照和页面模块异步加载，书签目标可能在浏览器初次尝试滚动后才挂载。
    const id = window.location.hash.slice(1)
    document.getElementById(id)?.scrollIntoView({ block: 'start' })
  }, [])
  // 框架保证快照就绪后才挂载这些分区；兜底空值，避免把 null 传给只认快照的卡片。
  if (!draft || !view) return null
  return <div className="flex flex-col gap-4">
    <div id="users-people">
      <div id="users-command-permits" />
      <PolicyPeopleCard draft={draft} view={view} update={update} />
    </div>
    <div id="users-access-lists"><AccessPanel /></div>
    <div id="users-bindings"><PolicyBindingsCard draft={draft} view={view} update={update} /></div>
    {/* MCP 令牌跟随登录账号而不是策略草稿；放在后台绑定之后，提示「能发给谁」沿用绑定的工号与角色。 */}
    <McpAccessCard origin={window.location.origin} />
    <PolicyMigrationCard draft={draft} view={view} update={update} />
  </div>
}
