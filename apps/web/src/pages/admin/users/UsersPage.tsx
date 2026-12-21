import { useEffect } from 'react'
import { PageHead } from '@/components/layout'
import { usePolicyDraft } from './policyDraftContext'
import { PolicyDraftFrame, PolicySaveActions } from './policyDraftFrame'
import { PolicyPeopleTable } from './PeopleTable'

/**
 * 消息网关：一张人员名单管全部消息入站——群聊与私聊共用同一份工号黑白名单，不再按群设门禁。
 * 本页不显示顶部保存条，保存入口在人员名单标题右侧，有未保存改动时才出现。
 */
export function UsersPage() {
  return <div className="flex flex-col gap-4">
    <PageHead title="消息网关" desc="群聊与私聊共用一份工号名单。白名单可对话，黑名单静默拒收，名单外只收到开通提示。" />
    <PolicyDraftFrame showOverview={false} statusBar={false}><PeopleSections /></PolicyDraftFrame>
  </div>
}

function PeopleSections() {
  const { draft, view, update } = usePolicyDraft()
  useEffect(() => {
    // 权限快照和页面模块异步加载，书签目标可能在浏览器初次尝试滚动后才挂载。
    const id = window.location.hash.slice(1)
    document.getElementById(id)?.scrollIntoView({ block: 'start' })
  }, [])
  // 框架保证快照就绪后才挂载名单；兜底空值。
  if (!draft || !view) return null
  return <div className="flex flex-col gap-4">
    <PolicyPeopleTable draft={draft} saved={view.policy} operators={view.operators} update={update} actions={<PolicySaveActions />} />
  </div>
}
