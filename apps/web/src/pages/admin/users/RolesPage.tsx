import { useEffect, useMemo, useState } from 'react'
import { Send } from 'lucide-react'
import { PageHead } from '@/components/layout'
import { Button } from '@/components/ui/button'
import { ADMIN_ROLE_ID, deriveOperatorPush } from './policyFlow'
import { usePolicyDraft } from './policyDraftContext'
import { PolicyDraftFrame } from './policyDraftFrame'
import { PolicyRolesCard } from './PolicyEditor'
import { policyIsUsable } from './policyView'
import { AuditCard } from './AuditCard'
import { DispatchCard, OperatorPushCard } from './DispatchPanels'

/**
 * 角色配置：为每个角色分配 / 改绑 / 解除 ACP 助手、编辑行为提示与主动推送（即时派发），
 * 以及交办动作审计、当前账号推送权限与手动派发。助手本体（本机 / SSH / WSL）在助手配置页登记；
 * 策略草稿与用户配置共享，保存统一走顶部「保存权限策略」。
 */
export function RolesPage() {
  /** 页头「手动派发」的定位请求：每点一次加一，由手动派发卡消费。 */
  const [dispatchRequest, setDispatchRequest] = useState(0)

  return <>
    <PageHead
      title="角色配置"
      desc="为角色绑定助手，配置行为提示与主动推送"
      right={<Button type="button" variant="outline" onClick={() => setDispatchRequest(request => request + 1)}><Send data-icon="inline-start" />手动派发</Button>}
    />
    <PolicyDraftFrame migrationHintTo="users"><RolesSections dispatchRequest={dispatchRequest} /></PolicyDraftFrame>
  </>
}

function RolesSections({ dispatchRequest }: { dispatchRequest: number }) {
  const { view, draft, update, loading, saving, stale, loadError, auditKey, refreshAudit, refreshAgentRegistry } = usePolicyDraft()
  const [selectedRole, setSelectedRole] = useState(ADMIN_ROLE_ID)
  // 助手登记在助手配置页即时保存（不走本草稿）：进入本页时静默刷新快照里的登记表，
  // 让各角色「配置」里能选到最新登记的助手；草稿与策略版本不动。
  useEffect(() => { void refreshAgentRegistry() }, [refreshAgentRegistry])
  // 当前账号的推送权限随快照变化（含 409 后的只读刷新），同一份快照内保持引用稳定。
  const operatorPush = useMemo(
    () => view ? deriveOperatorPush(view.policy, view.operators, view.requestingUserId, view.candidates) : null,
    [view],
  )
  const activeRole = draft && Object.hasOwn(draft.roles, selectedRole) ? selectedRole : ADMIN_ROLE_ID
  const busy = loading || saving
  // 框架保证快照就绪后才挂载这些分区；兜底空值，避免把 null 传给只认快照的卡片。
  if (!draft || !view || !operatorPush) return null

  return <div className="flex flex-col gap-4 xl:flex-row xl:items-start xl:gap-6">
    {/* 左列：角色配置 + 交办动作审计。两列各自独立成列，窄屏合为单列并按视觉顺序排列。 */}
    <div className="contents xl:flex xl:min-w-0 xl:flex-[2] xl:flex-col xl:gap-4">
      <div className="order-1 min-w-0 xl:order-none">
        <PolicyRolesCard draft={draft} view={view} update={update} roleId={activeRole} onRoleChange={setSelectedRole} />
      </div>
      <div className="order-4 xl:order-none"><AuditCard refreshKey={auditKey} /></div>
    </div>
    {/* 右列：当前账号的推送权限 + 手动派发。窄屏单列时排在角色配置之后、审计之前；中等宽度并排成两列，xl 起收进右列。推送范围只认已保存策略，保存、冲突或读取失败期间暂停派发。 */}
    <div className="contents md:order-2 md:grid md:min-w-0 md:grid-cols-2 md:gap-4 xl:order-none xl:flex xl:min-w-0 xl:flex-1 xl:flex-col xl:gap-4">
      <div className="order-2 xl:order-none"><OperatorPushCard view={view} push={operatorPush} /></div>
      <div className="order-3 xl:order-none">
        <DispatchCard
          push={operatorPush}
          usable={policyIsUsable(view)}
          paused={busy || stale || Boolean(loadError)}
          focusRequest={dispatchRequest}
          onDone={refreshAudit}
        />
      </div>
    </div>
  </div>
}
