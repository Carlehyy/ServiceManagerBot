import { routingTrace } from '../../../../../smbot/src/smart-routing/matcher'
import type { AssistantSettings, SmartRoutingAgent, SmartRoutingAttentionPolicy, SmartRoutingRule, SmartRoutingRunStatus } from './smartRoutingApi'

/** 纯逻辑：规则草稿校验、条件摘要、状态映射、时间与示例。不依赖 React，页面与测试共用。 */

export const MAX_RULES = 30
const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/

export type RuleDraft = SmartRoutingRule

export function emptyRuleDraft(agentId: string): RuleDraft {
  return { name: '', enabled: true, source: '', eventType: '', keyword: '', agentId, attention: 'first', useDefaultReminder: true, notifyResult: false }
}

/** 与服务端同一套规则：名称必填、至少一个条件、目标助手必选，来源与类型只认标识符写法。 */
export function ruleDraftError(draft: RuleDraft): string | null {
  if (!draft.name.trim()) return '请填写规则名称'
  if (draft.name.trim().length > 64) return '规则名称最多 64 个字符'
  if (draft.projectId && !draft.publicTitle?.trim()) return '请填写公开任务标题'
  if (draft.eventTypes?.some(t => !IDENTIFIER.test(t) || t.length > 100) || (draft.eventTypes?.length ?? 0) > 30)
    return '请核对消息类型，最多 30 项'
  if (!draft.channelId && !draft.eventTypes?.length && !draft.source.trim() && !draft.eventType.trim() && !draft.keyword.trim())
    return '至少填写一个条件：来源、类型或关键词'
  if (draft.source.trim() && !IDENTIFIER.test(draft.source.trim())) return '来源只能包含字母、数字与 . : / - _'
  if (draft.eventType.trim() && !IDENTIFIER.test(draft.eventType.trim())) return '类型只能包含字母、数字与 . : / - _'
  if (draft.keyword.trim().length > 100) return '关键词最多 100 个字符'
  if ((!draft.action || draft.action==='direct') && !draft.agentId) return '请选择一个已启用的助手'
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
  if (agentId === '@personal') return '我的超级助理'
  return agents.find(agent => agent.id === agentId)?.name ?? '（助手已不可用）'
}

export function attentionLabel(policy: SmartRoutingAttentionPolicy): string {
  return policy === 'urgent' ? '立即提醒' : policy === 'first' ? '首条立即，后续合并' : policy === 'needed' ? '五分钟后提醒' : '只留记录，不提醒'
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

/** 同类规则中，第一条命中的胜出。 */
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

export function routingToggleIsCurrent(
  request: { enabled: boolean; revision: string },
  view: { enabled: boolean; revision: string } | null,
): boolean {
  return view?.revision === request.revision && view.enabled !== request.enabled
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
    `  -d '{"event_id":"evt-1","thread_id":"INC-1024","source":"tickets","type":"created","title":"新工单待跟进","summary":"客户反馈无法登录"}'`,
  ].join(' \\\n')
}

/** 与服务端 matcher 的首条命中逻辑一致。预览不投递、不保存。 */
export function previewTrace(
  rules: readonly SmartRoutingRule[],
  source: string,
  type: string,
  title: string,
  body = '',
  summary = '',
  channel?: string,
) {
  return routingTrace(
    rules.map(rule => ({ ...rule, id: rule.id ?? '' })),
    { source: source.trim(), type: type.trim(), title, body, summary, event_id: 'sample' },
    channel,
  )
}
export function previewRule(
  rules: readonly SmartRoutingRule[],
  source: string,
  type: string,
  title: string,
  body = '',
  summary = '',
  channel?: string,
) {
  const { index } = previewTrace(rules, source, type, title, body, summary, channel)
  return index === null ? undefined : rules[index]
}

export function legacyPrinciple(rule: SmartRoutingRule, agents: readonly SmartRoutingAgent[]) {
  const conditions = [describeConditions(rule), rule.semantic].filter(Boolean).join('，且')
  return [
    `当${conditions}，交给${agentNameOf(agents, rule.agentId)}处理。`,
    rule.instruction,
    rule.completion && `完成条件：${rule.completion}`,
  ].filter(Boolean).join('\n')
}

export function assistantError(settings: AssistantSettings) {
  if (settings.enabled && !settings.agentId) return '请选择超级助理'
  if (settings.principles.length > 4000) return '处理原则最多 4000 个字符，请精简后保存'
  const used = new Set([settings.agentId])
  for (const delegate of settings.delegates) {
    if (!delegate.agentId || used.has(delegate.agentId)) return '协作助手不能重复或与超级助理相同'
    if (!delegate.capability.trim() || delegate.capability.length > 300) return '请为每位协作助手填写 1 至 300 个字符的擅长事项'
    used.add(delegate.agentId)
  }
  return null
}

export function isChannelIntent(text: string) {
  return /(?:新建|创建|接入|添加|配置|新增).{0,18}事件通道/u.test(text)
}

/** Only intercept explicit requests to change routing, never answers to a pending card. */
export function isStrategyIntent(text: string) {
  if (
    text.length > 1500 ||
    /[？?]|怎么|如何|为什么|哪些|多少|查[看一]|告诉我|是否|不要修改|先别|模拟|假如|举例/u.test(text)
  )
    return false
  return (
    isChannelIntent(text) ||
    /(?:配置|管理|修改|设置|新增|暂停|停用|启用|调整|更新).{0,18}(?:事件中枢|通道规则|路由规则|分派规则|工作策略|事件规则)/u.test(
      text,
    ) ||
    (/事件|通道|路由|工单|邮件|邮箱|github|issue|私信|未匹配|规则|消息/iu.test(text) &&
      /交给|转交|派给|分派|派发|归档|必须问我|先问我|自动处理|暂停|停用|启用|改成|改为|立即提醒|静默|修改规则/u.test(text))
  )
}

export function ruleSamples(rule:SmartRoutingRule) {
  const source=rule.source || 'sample'
  const type=rule.eventTypes?.[0] || rule.eventType || 'opened'
  const title=rule.keyword ? rule.keyword+' · 样例' : '新消息'
  const yes={source,type,title,summary:'',body:''}
  if(rule.keyword) return [yes,{...yes,title:rule.keyword==='例'?'A':'例'}]
  if(rule.eventTypes?.length || rule.eventType){
    let other='other'
    while(other===rule.eventType||rule.eventTypes?.includes(other))other+='1'
    return [yes,{...yes,type:other}]
  }
  return rule.source ? [yes,{...yes,source:source==='other'?'sample':'other'}] : [yes]
}

/** Only report full coverage. Overlapping examples alone do not prove a rule is unreachable. */
export function coveringRule(rules: readonly SmartRoutingRule[], index: number, now = Date.now()) {
  const target = rules[index]
  if (!target?.enabled) return -1
  const types = (r: SmartRoutingRule) => r.eventTypes?.length ? r.eventTypes : r.eventType ? [r.eventType] : []
  const current = types(target)
  return rules.findIndex((r, i) => {
    if (i >= index || !r.enabled || r.semantic || r.judgeId || (r.startsAt ?? 0) > Math.max(now, target.startsAt ?? 0)) return false
    if (r.channelId && r.channelId !== target.channelId || r.source && r.source !== target.source) return false
    if (r.keyword && !target.keyword.toLowerCase().includes(r.keyword.toLowerCase())) return false
    const covered = types(r)
    return covered.length ? current.length > 0 && current.every(t => covered.includes(t)) : !!(r.channelId || r.source || r.keyword)
  })
}

export function coverageWarning(rules: readonly SmartRoutingRule[], index: number) {
  const earlier = coveringRule(rules, index)
  return earlier < 0 ? '' : '第 ' + (earlier + 1) + ' 条「' + rules[earlier]!.name + '」会先接手全部符合条件的消息。请调整顺序或缩小前一条的范围。'
}
