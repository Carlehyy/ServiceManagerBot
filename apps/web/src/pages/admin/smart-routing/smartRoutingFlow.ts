import type { SmartRoutingAgent, SmartRoutingAttentionPolicy, SmartRoutingRule, SmartRoutingRunStatus } from './smartRoutingApi'

/** 纯逻辑：规则草稿校验、条件摘要、状态映射、时间与示例。不依赖 React，页面与测试共用。 */

export const MAX_RULES = 30
const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/

export interface RuleDraft {
  id?: string
  name: string
  enabled: boolean
  source: string
  eventType: string
  keyword: string
  agentId: string
  attention: SmartRoutingAttentionPolicy
}

export function emptyRuleDraft(agentId: string): RuleDraft {
  return { name: '', enabled: true, source: '', eventType: '', keyword: '', agentId, attention: 'needed' }
}

/** 与服务端同一套规则：名称必填、至少一个条件、目标助手必选，来源与类型只认标识符写法。 */
export function ruleDraftError(draft: RuleDraft): string | null {
  if (!draft.name.trim()) return '请填写规则名称'
  if (draft.name.trim().length > 64) return '规则名称最多 64 个字符'
  if (!draft.source.trim() && !draft.eventType.trim() && !draft.keyword.trim()) return '至少填写一个条件：来源、类型或关键词'
  if (draft.source.trim() && !IDENTIFIER.test(draft.source.trim())) return '来源只能包含字母、数字与 . : / - _'
  if (draft.eventType.trim() && !IDENTIFIER.test(draft.eventType.trim())) return '类型只能包含字母、数字与 . : / - _'
  if (draft.keyword.trim().length > 100) return '关键词最多 100 个字符'
  if (!draft.agentId) return '请选择一个已启用的助手'
  return null
}

/** 条件摘要：让用户一眼看出这条规则什么时候会接手。 */
export function describeConditions(rule: Pick<SmartRoutingRule, 'source' | 'eventType' | 'keyword'>): string {
  const parts: string[] = []
  if (rule.source.trim()) parts.push(`来源是 ${rule.source.trim()}`)
  if (rule.eventType.trim()) parts.push(`类型是 ${rule.eventType.trim()}`)
  if (rule.keyword.trim()) parts.push(`内容包含「${rule.keyword.trim()}」`)
  return parts.join('，且 ')
}

/** 把命中条件拆成可单独展示的标签，界面里逐项展示更易扫读。 */
export function conditionParts(rule: Pick<SmartRoutingRule, 'source' | 'eventType' | 'keyword'>): string[] {
  const parts: string[] = []
  if (rule.source.trim()) parts.push(`来源 · ${rule.source.trim()}`)
  if (rule.eventType.trim()) parts.push(`类型 · ${rule.eventType.trim()}`)
  if (rule.keyword.trim()) parts.push(`关键词 · ${rule.keyword.trim()}`)
  return parts
}

export function agentNameOf(agents: readonly SmartRoutingAgent[], agentId: string): string {
  return agents.find(agent => agent.id === agentId)?.name ?? '（助手已不可用）'
}

export function attentionLabel(policy: SmartRoutingAttentionPolicy): string {
  return policy === 'needed' ? '需要时才提醒我' : '只留记录，不提醒'
}

/** 列表里逐行重复的状态：只有失败与需要被看见的少数行用彩色徽章，其余保持中性。 */
export const RUN_STATUS_VIEW: Record<SmartRoutingRunStatus, { label: string; variant: 'outline' | 'warning-light' | 'destructive-light' }> = {
  accepted: { label: '排队中', variant: 'outline' },
  running: { label: '处理中', variant: 'outline' },
  completed: { label: '已完成', variant: 'outline' },
  failed: { label: '失败', variant: 'destructive-light' },
  cancelled: { label: '已取消', variant: 'warning-light' },
  interrupted: { label: '已中断', variant: 'warning-light' },
  ignored: { label: '未执行', variant: 'outline' },
}

export function runStatusView(status: SmartRoutingRunStatus): { label: string; variant: 'outline' | 'warning-light' | 'destructive-light' } {
  return RUN_STATUS_VIEW[status] ?? { label: status, variant: 'outline' }
}

export function formatRoutingTime(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

/** 调整规则顺序：规则按顺序求值，第一条命中的胜出。 */
export function moveRule<T>(rules: readonly T[], index: number, delta: number): T[] {
  const target = index + delta
  if (index < 0 || index >= rules.length || target < 0 || target >= rules.length) return [...rules]
  const next = [...rules]
  const [moved] = next.splice(index, 1)
  next.splice(target, 0, moved!)
  return next
}

export function sameRules(left: readonly SmartRoutingRule[], right: readonly SmartRoutingRule[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

export function ingestUrl(endpoint: string, origin: string): string {
  try {
    return new URL(endpoint, origin).href
  } catch {
    return endpoint
  }
}

/** 给用户复制的最小可用请求：密钥用占位符，页面里不出现真实密钥。 */
export function ingestExample(url: string): string {
  return [
    `curl -X POST '${url}'`,
    "  -H 'Authorization: Bearer <你的 Webhook 密钥>'",
    "  -H 'Content-Type: application/json'",
    `  -d '{"event_id":"evt-1","source":"tickets","type":"created","title":"新工单待跟进","summary":"客户反馈无法登录"}'`,
  ].join(' \\\n')
}
