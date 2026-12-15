/**
 * 07 系统配置：运行状态 / 日志摘要的纯展示函数（无副作用、不发请求）。
 *
 * 输入即现有接口的返回形状：GET /api/admin/status 与 GET /api/admin/logs
 * （见 apps/smbot/src/admin/routes.ts）。侧栏摘要与「运行与日志」页共用，不新增接口、不造数据；
 * 缺失的字段一律返回空值，由界面显示空态。
 */

/** GET /api/admin/status 的返回形状。 */
export type Pm2Info = {
  name?: string
  status?: string
  pid?: number | null
  restarts?: number | null
  uptimeSec?: number | null
  memory?: number
  cpu?: number
  cwd?: string
}

export type RuntimeStatus = {
  ok?: boolean
  time?: string
  bot?: { displayName?: string; adminAcct?: string; selfSender?: string; hotReloadEnabled?: boolean }
  /** 端口号 → 是否在听（本机只读探测；隔离环境下为空对象）。 */
  ports?: Record<string, unknown>
  pm2?: Pm2Info | null
  pm2Error?: string | null
  pm2Note?: string
}

/** GET /api/admin/logs 的返回形状：未知源返回 ok:false（HTTP 200）。 */
export type LogView = { ok: true; source: string; path: string; lines: string[] } | { ok: false; error: string; sources?: string[] }

/** 既有 6 个日志源（与后端 /api/admin/logs 的 source 取值一一对应，顺序与标签沿用原「运行」页）。 */
export const LOG_SOURCES = [
  { id: 'pm-out', label: 'PM2 标准输出' },
  { id: 'pm-err', label: 'PM2 错误' },
  { id: 'data', label: '业务日志 data.log' },
  { id: 'config-audit', label: '配置审计' },
  { id: 'tool-audit', label: '工具审计' },
  { id: 'admin-audit', label: '后台审计' },
] as const

export type LogSourceId = (typeof LOG_SOURCES)[number]['id']

export function isLogSource(id: string): id is LogSourceId {
  return LOG_SOURCES.some(s => s.id === id)
}

/** 侧栏摘要展示的三个日志源（后台审计 / 业务日志 / 错误日志），全部取自既有日志源。 */
export const LOG_SUMMARY_SOURCES: ReadonlyArray<{ id: LogSourceId; label: string }> = [
  { id: 'admin-audit', label: '后台审计' },
  { id: 'data', label: '业务日志' },
  { id: 'pm-err', label: '错误日志' },
]

export type StatusTone = 'success' | 'warning' | 'destructive' | 'neutral'

/** 服务进程徽标：只依据 PM2 实际状态，取不到时不推断。 */
export function serviceStatus(pm2?: Pm2Info | null): { label: string; tone: StatusTone } {
  const status = typeof pm2?.status === 'string' ? pm2.status.trim() : ''
  if (!status) return { label: '状态未知', tone: 'neutral' }
  if (status === 'online') return { label: '运行正常', tone: 'success' }
  if (status === 'errored') return { label: status, tone: 'destructive' }
  return { label: status, tone: 'warning' }
}

/** 服务进程一行：沿用 PM2 的原始状态词与 PID；取不到时返回 null（界面显示 pm2Error 或空态）。 */
export function serviceProcessText(pm2?: Pm2Info | null): string | null {
  if (!pm2 || typeof pm2.status !== 'string' || !pm2.status.trim()) return null
  const pid = typeof pm2.pid === 'number' ? String(pm2.pid) : '—'
  return `${pm2.status} · PID ${pid}`
}

/** 「运行与日志」页的粗粒度时长（沿用原文案规则，未改动）。 */
export function fmtUptime(sec?: number | null): string {
  if (sec == null) return '—'
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60)
  if (h > 24) return `${Math.floor(h / 24)} 天 ${h % 24} 小时`
  if (h) return `${h} 小时 ${m} 分`
  return `${m} 分`
}

/** 侧栏用的精确时长：「N 天 HH:MM:SS」（不足一天省略天数）；缺失或非法返回 null。 */
export function fmtUptimeClock(sec?: number | null): string | null {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return null
  const total = Math.floor(sec)
  const days = Math.floor(total / 86400)
  const clock = [Math.floor((total % 86400) / 3600), Math.floor((total % 3600) / 60), total % 60]
    .map(n => String(n).padStart(2, '0')).join(':')
  return days > 0 ? `${days} 天 ${clock}` : clock
}

export type PortsSummary = {
  /** 端口列表文案（按数值升序），如「3111 / 4181 / 4182」。 */
  label: string
  listening: number
  total: number
  badge: { label: string; tone: StatusTone }
}

/** 端口汇总：全部在听 / 全部未听 / 部分在听；没有探测结果时返回 null（界面显示空态）。 */
export function summarizePorts(ports?: Record<string, unknown> | null): PortsSummary | null {
  const entries = Object.entries(ports ?? {}).map(([p, ok]) => [String(p).trim(), ok === true] as const).filter(([p]) => p !== '')
  if (!entries.length) return null
  const sorted = [...entries].sort((a, b) => Number(a[0]) - Number(b[0]))
  const total = sorted.length
  const listening = sorted.filter(([, ok]) => ok).length
  const badge: PortsSummary['badge'] = listening === total
    ? { label: '均在听', tone: 'success' }
    : listening === 0
      ? { label: '均未听', tone: 'destructive' }
      : { label: `${listening} / ${total} 在听`, tone: 'warning' }
  return { label: sorted.map(([p]) => p).join(' / '), listening, total, badge }
}

export type LogLevel = 'info' | 'warn' | 'error' | 'other'

export type LogLineView = { time: string | null; level: LogLevel; text: string }

/** 行首时间戳：可带 [ 及日期，日期与时间之间为 T 或空格；时间后接「 - 」「: 」「] 」或空格。 */
const TS_PREFIX_RE = /^\[?(?:\d{4}-\d{2}-\d{2}[T ])?(\d{2}:\d{2}(?::\d{2})?)(?:\s*[-:]\s*|\s*\]\s*|\s+)(.*)$/
/** 第二层时间戳（PM2 前缀之后再跟一个带括号 / 日期的时间戳）：只认明确的分隔符，避免把正文里的时刻当成前缀。 */
const TS_NESTED_RE = /^\[?(?:\d{4}-\d{2}-\d{2}[T ])?(\d{2}:\d{2}(?::\d{2})?)(?:\s*[-:]\s*|\s*\]\s*)(.*)$/
const TIME_RE = /\b(\d{2}:\d{2}(?::\d{2})?)\b/
const LEVEL_PREFIX_RE = /^\s*(FATAL|ERROR|WARN(?:ING)?|INFO)\b\s*[-:—]?\s*/i
const LEVEL_OF: Record<string, LogLevel> = { FATAL: 'error', ERROR: 'error', WARN: 'warn', WARNING: 'warn', INFO: 'info' }

const text = (v: unknown) => typeof v === 'string' ? v.trim() : ''

/** 结构化审计行（jsonl）压成一句摘要：只取已有的操作人 / 类别 / 动作 / 对象等字段，被拒绝的记为告警级。 */
function summarizeJsonRecord(rec: Record<string, unknown>): { level: LogLevel; text: string } | null {
  const denied = rec.allowed === false
  // 后台审计 admin-audit.jsonl：操作人 · 类别 · 动作 · 对象
  if (text(rec.action)) {
    return { level: denied ? 'warn' : 'info', text: [text(rec.operator), text(rec.category), text(rec.action), text(rec.target)].filter(Boolean).join(' · ') }
  }
  // 工具审计 tool-audit.jsonl：账号 · 工具
  if (text(rec.tool)) {
    const who = [text(rec.requester_id), text(rec.tool)].filter(Boolean).join(' · ')
    return { level: denied ? 'warn' : 'info', text: denied ? `${who}（已拒绝）` : who }
  }
  // 配置审计 config-audit.jsonl：事件 · 变更键
  if (text(rec.event)) {
    const changes = rec.changes && typeof rec.changes === 'object' ? Object.keys(rec.changes as object) : []
    return { level: 'info', text: [text(rec.event), changes.join(', ')].filter(Boolean).join(' · ') }
  }
  return null
}

/**
 * 把一行日志拆成 时间 / 级别 / 正文 用于侧栏摘要；正文只做「去掉时间戳前缀」的裁剪，不改写内容。
 * 识别不了时间戳或级别的行原样返回（time 为 null、level 为 other）。
 */
export function parseLogLine(line: string): LogLineView {
  const raw = typeof line === 'string' ? line : ''
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) {
    try {
      const rec: unknown = JSON.parse(trimmed)
      if (rec && typeof rec === 'object' && !Array.isArray(rec)) {
        const summary = summarizeJsonRecord(rec as Record<string, unknown>)
        if (summary) {
          const ts = text((rec as Record<string, unknown>).ts)
          return { time: ts ? TIME_RE.exec(ts)?.[1] ?? null : null, level: summary.level, text: summary.text }
        }
      }
    } catch { /* 不是合法 JSON：按普通文本处理 */ }
  }
  let rest = trimmed
  let time: string | null = null
  for (let i = 0; i < 3; i++) {
    const m: RegExpExecArray | null = (time === null ? TS_PREFIX_RE : TS_NESTED_RE).exec(rest)
    if (!m) break
    time = time ?? m[1]
    rest = m[2].trim()
  }
  const lv = LEVEL_PREFIX_RE.exec(rest)
  if (!lv) return { time, level: 'other', text: rest }
  return { time, level: LEVEL_OF[lv[1].toUpperCase()], text: rest.slice(lv[0].length).trim() }
}

/** 摘要只展示最后几行（保持文件顺序，最新在底部）。 */
export function tailLines<T>(lines: readonly T[], count: number): T[] {
  if (!Number.isFinite(count) || count <= 0) return []
  return lines.slice(-Math.floor(count))
}
