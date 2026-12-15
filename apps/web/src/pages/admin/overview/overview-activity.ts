/**
 * 运行总览活动卡片（最近会话 / 最近操作）的纯展示逻辑：不访问 DOM，便于在 node 环境单测。
 * 数据口径复用会话页与交办动作审计的既有函数；本文件只做安全格式化与行映射，
 * 任何异常输入都落到安全默认值，不抛错，也不补造示例数据。
 */
import type { SessionListItem } from '../sessions/sessionsApi'
import { kindLabel, outcomeBadgeVariant, outcomeLabel, type BadgeVariant } from '../sessions/sessionsFormat'
import { isExecutionFailed, rowOutcome } from '../sessions/sessionsFlow'
import { auditActionLabel } from '../users/policyView'

/** 活动卡片各自展示的条数（同时作为接口的 pageSize / limit）。 */
export const ACTIVITY_LIMIT = 4

/** 时间无法识别时的占位符。 */
export const UNKNOWN_TIME_TEXT = '—'

/** 头像可用色调数量（仅装饰，按工号稳定取色）。 */
export const AVATAR_TONE_COUNT = 4

/** 字符串安全化：非字符串一律视为空，字符串去首尾空白。 */
function safeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** 服务端本地时间字符串：YYYY-MM-DD[ HH:mm[:ss]]，不带时区标记。 */
const LOCAL_DATE_TIME = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/

/** 带时区标记的 ISO 8601 时间（如 2026-12-08T16:00:00.000Z），表示绝对时刻。 */
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i

/**
 * 解析活动时间：会话接口给 epoch 毫秒，执行记录给服务端本地时间字符串。
 * 本地时间字符串按浏览器本地时区解读（与执行记录页直接显示该字符串的口径一致），
 * 不依赖各浏览器对非标准格式的解析差异；无法识别的输入返回 null。
 */
export function parseActivityTime(value: unknown): Date | null {
  if (typeof value === 'string') {
    const raw = value.trim()
    if (!raw) return null
    if (/^\d+$/.test(raw)) return epochDate(Number(raw))
    const matched = LOCAL_DATE_TIME.exec(raw)
    if (matched) {
      const year = Number(matched[1])
      const month = Number(matched[2])
      const day = Number(matched[3])
      const hour = Number(matched[4] ?? 0)
      const minute = Number(matched[5] ?? 0)
      const second = Number(matched[6] ?? 0)
      const date = new Date(year, month - 1, day, hour, minute, second)
      // 逐项回读：月 13、时 25 这类越界值会被 Date 自动进位，必须按无效处理。
      const valid = date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
        && date.getHours() === hour && date.getMinutes() === minute && date.getSeconds() === second
      return valid ? date : null
    }
    // 只对形状明确的 ISO 字符串调用 Date.parse：引擎会把「-5」这类任意文本猜成 2001 年的日期。
    if (!ISO_DATE_TIME.test(raw)) return null
    const parsed = Date.parse(raw)
    return Number.isNaN(parsed) ? null : new Date(parsed)
  }
  if (typeof value === 'number') return epochDate(value)
  return null
}

/** 可信的最早时间戳（2000-01-01）：更小的数值只可能是 0、秒级时间戳或脏数据，不当作时间显示。 */
const MIN_EPOCH_MS = Date.UTC(2000, 0, 1)

function epochDate(ms: number): Date | null {
  if (!Number.isFinite(ms) || ms < MIN_EPOCH_MS) return null
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? null : date
}

export interface ActivityTime {
  /** 短格式：今天只显示时分，跨天补日期。 */
  text: string
  /** 完整本地时间（title 提示用）；无效时间为空串。 */
  full: string
  /** <time dateTime> 用的 ISO 值；无效时间为空串。 */
  iso: string
}

/** 活动卡片的时间列；now 可注入以便测试。 */
export function formatActivityTime(value: unknown, now: Date = new Date()): ActivityTime {
  const date = parseActivityTime(value)
  if (!date) return { text: UNKNOWN_TIME_TEXT, full: '', iso: '' }
  const day = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  const text = sameDay
    ? time
    : date.getFullYear() === now.getFullYear() ? `${day} ${time}` : `${date.getFullYear()}-${day} ${time}`
  return {
    text,
    full: `${date.getFullYear()}-${day} ${time}:${pad2(date.getSeconds())}`,
    iso: date.toISOString(),
  }
}

export type ActivityTone = 'ok' | 'error' | 'warning' | 'neutral'

export interface SessionBadge {
  label: string
  variant: BadgeVariant
}

type SessionOutcomeItem = Pick<SessionListItem, 'lastOutcome' | 'lastError' | 'executionStatus' | 'executionError'>

/**
 * 会话状态胶囊：失败判定与结果文案沿用会话页口径（isExecutionFailed / outcomeLabel）。
 * 没有任何结果信息时返回 null，由界面显示占位符。
 */
export function sessionBadge(item: SessionOutcomeItem): SessionBadge | null {
  if (isExecutionFailed(item)) return { label: '失败', variant: 'destructive' }
  if (item.lastOutcome) return { label: outcomeLabel(item.lastOutcome), variant: outcomeBadgeVariant(item.lastOutcome) }
  if (item.executionStatus === 'normal') return { label: '执行正常', variant: 'default' }
  if (item.executionStatus === 'unknown') return { label: '历史记录', variant: 'outline' }
  return null
}

export interface RecentSession {
  key: string
  /** 人员工号（接口只提供工号，没有姓名）；缺失时回退为会话键。 */
  person: string
  /** 场景说明：私聊 / 群聊（群聊带群标识）。 */
  scene: string
  /** 最近任务：优先最近提问，其次最近回答；都没有时为空串。 */
  summary: string
  /** 执行失败时的错误说明；其余情况为空串。 */
  failure: string
  badge: SessionBadge | null
  /** 最近活跃时间（epoch 毫秒；无效为 0）。 */
  activeAt: number
  /** 头像色调序号（按工号稳定取色，仅装饰）。 */
  avatar: number
}

/** 会话列表接口结果 → 最近会话行；形状不符（非对象、items 非数组）时返回空数组。 */
export function toSessionRows(result: unknown): RecentSession[] {
  const source = result && typeof result === 'object' ? (result as { items?: unknown }).items : undefined
  const items = Array.isArray(source) ? source : []
  const rows: RecentSession[] = []
  items.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') return
    const item = raw as Partial<SessionListItem>
    const outcomeItem: SessionOutcomeItem = {
      lastOutcome: safeText(item.lastOutcome),
      lastError: safeText(item.lastError),
      executionStatus: item.executionStatus === 'normal' || item.executionStatus === 'failed' || item.executionStatus === 'unknown'
        ? item.executionStatus
        : undefined,
      executionError: safeText(item.executionError),
    }
    const kind = safeText(item.kind)
    const groupId = safeText(item.groupId)
    rows.push({
      key: `${safeText(item.key) || 'session'}:${index}`,
      person: safeText(item.person) || safeText(item.key) || '未识别会话',
      scene: kind === 'group' && groupId ? `群聊 · 群 ${groupId}` : kindLabel(kind),
      summary: safeText(item.lastQuestion) || safeText(item.lastAnswer),
      failure: isExecutionFailed(outcomeItem) ? rowOutcome(outcomeItem).text : '',
      badge: sessionBadge(outcomeItem),
      activeAt: typeof item.lastActiveAt === 'number' && Number.isFinite(item.lastActiveAt) ? item.lastActiveAt : 0,
      avatar: avatarTone(safeText(item.person)),
    })
  })
  return rows.slice(0, ACTIVITY_LIMIT)
}

export interface RecentAction {
  key: string
  /** 动作中文名：沿用审计卡的登记表（auditActionLabel），未登记时不猜测、原样显示动作码。 */
  action: string
  /** 操作人后台账号；缺失时显示占位符。 */
  operator: string
  /** 操作对象（工号 / 角色等）；缺失时显示占位符。 */
  target: string
  /** true = 记录为成功；false = 被拒绝 / 失败。 */
  allowed: boolean
  /** 时间原文（服务端本地时间字符串 YYYY-MM-DD HH:mm:ss），展示时交给 formatActivityTime。 */
  at: unknown
}

/** 审计接口记录的形状（与角色配置页交办动作审计卡共用同一接口与字段）。 */
type AuditSourceRecord = Partial<Record<'ts' | 'operator' | 'action' | 'target', unknown>> & { allowed?: unknown }

/** 审计接口结果（{ records: [...] }）→ 最近操作行；形状不符（非对象、records 非数组）时返回空数组。 */
export function toActionRows(response: unknown): RecentAction[] {
  const source = response && typeof response === 'object' ? (response as { records?: unknown }).records : undefined
  const records = Array.isArray(source) ? source : []
  const rows: RecentAction[] = []
  records.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') return
    const record = raw as AuditSourceRecord
    const ts = safeText(record.ts)
    rows.push({
      key: `${ts}:${index}`,
      action: auditActionLabel(safeText(record.action)).label || '未知操作',
      operator: safeText(record.operator) || '—',
      target: safeText(record.target) || '—',
      allowed: record.allowed === true,
      at: record.ts,
    })
  })
  return rows.slice(0, ACTIVITY_LIMIT)
}

/** 头像取色（仅装饰）：按工号稳定映射到 AVATAR_TONE_COUNT 种浅色，空值固定为第 0 种。 */
export function avatarTone(seed: unknown): number {
  const text = typeof seed === 'string' ? seed.trim() : ''
  if (!text) return 0
  let hash = 0
  for (let index = 0; index < text.length; index++) hash = (hash * 31 + text.charCodeAt(index)) >>> 0
  return hash % AVATAR_TONE_COUNT
}
