import { type ReactNode } from "react"
import { type BadgeProps } from "../../../components/reui/badge"
import {
  DatabaseIcon,
  LayersIcon,
  BlocksIcon,
  FolderIcon,
  TableIcon,
  EyeIcon,
  FileJson2Icon,
  KeyRoundIcon,
  FileSpreadsheetIcon,
  TypeIcon,
  ListIcon,
  HashIcon,
  BanknoteIcon,
  CalendarClockIcon,
  CalendarIcon,
  CircleCheckIcon,
} from "lucide-react"

import {
  ALERT_CHANNEL,
  CLI_NAME,
  CONSUMERS,
  CURRENT_USER_ID,
  FAILED_BY_DAY,
  HEALTHY_YESTERDAY,
  INTEGRATION_IDS,
  INTEGRATIONS,
  LINKED_LAST_WEEK,
  PEOPLE,
  RAW_CONNECTIONS,
  REFERENCE_MS,
  ROWS_BY_DAY,
  VAULT_NAME,
  type ConsumerId,
  type IntegrationId,
  type PersonId,
  type Team,
} from "../content"

export {
  ALERT_CHANNEL,
  CURRENT_USER_ID,
  FAILED_BY_DAY,
  HEALTHY_YESTERDAY,
  INTEGRATION_IDS,
  INTEGRATIONS,
  LINKED_LAST_WEEK,
  REFERENCE_MS,
  ROWS_BY_DAY,
  VAULT_NAME,
}
export type { ConsumerId, IntegrationId, PersonId, Team }

const MINUTE_MS = 60_000
export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000
/** Start of the hour the reference falls in; the last matrix column. */
const CURRENT_HOUR_MS = REFERENCE_MS - (REFERENCE_MS % HOUR_MS)
export const HOURS = 24

/** A token expiring inside this window shows up under Needs Attention. */
const EXPIRY_WARN_MS = 14 * DAY_MS
/** How long a renewed OAuth grant lives. */
export const RENEW_DAYS = 90
/** The shortest secret a rotate or a new connection accepts. */
export const MIN_SECRET = 12

// ── Types ──

export type IntegrationCategory = "database" | "warehouse" | "app" | "files"
type AuthKind = "password" | "apiKey" | "serviceAccount" | "oauth" | "githubApp"
export type Environment = "production" | "staging" | "sandbox"
export type EnvironmentScope = "all" | Environment
type SyncFrequency = "realtime" | "15m" | "1h" | "6h" | "24h"
type Health = "healthy" | "degraded" | "failing" | "pending"
export type ConnectionStatus =
  "healthy" | "syncing" | "pending" | "degraded" | "failing" | "paused"
export type SheetTab = "overview" | "datasets" | "preview" | "settings"
type DatasetKind =
  "table" | "view" | "resource" | "keyspace" | "sheet" | "folder"
export type ColumnType =
  | "id"
  | "text"
  | "enum"
  | "number"
  | "money"
  | "timestamp"
  | "date"
  | "boolean"
  | "json"
export type RunOutcome = "succeeded" | "partial" | "failed"
type HourOutcome = RunOutcome | "skipped" | "none"

export type Person = {
  id: PersonId
  name: string
  avatar: string
  role: string
  team: Team
  initials: string
}

/** How a sample value generates; the view formats it by `type`. */
export type ColumnSpec = {
  name: string
  type: ColumnType
  /** The dataset's primary key. */
  key?: boolean
  /** Personal data: the preview masks it until the reader unmasks. */
  pii?: boolean
  /** Pool for text, enum and json columns. */
  values?: string[]
  /** Id prefix: "le_", "ch_". */
  prefix?: string
  /** Inclusive range for numbers; money in minor units. */
  range?: [number, number]
  decimals?: number
  /** Timestamps after the reference instead of before it. */
  future?: boolean
  nullable?: boolean
}

export type DatasetSeed = {
  name: string
  kind: DatasetKind
  rows: number
  /** Bytes per row, for the size estimate. */
  rowBytes: number
  columns: ColumnSpec[]
  /** The incremental cursor; full refresh without one. */
  cursor?: string
  consumers?: ConsumerId[]
}

export type Dataset = DatasetSeed & {
  id: string
  linked: boolean
  /** Newest successful sync while linked; null when never synced. */
  syncedAt: number | null
  /** Columns that appeared upstream and wait for acceptance. */
  drift: ColumnSpec[]
  /** Found by the last Refresh Schema; cleared once linked. */
  discovered: boolean
}

export type SyncRun = {
  id: string
  startedAt: number
  durationSec: number
  rows: number
  outcome: RunOutcome
  message?: string
  /** Manual runs carry who started them. */
  by?: PersonId
}

export type HourCell = {
  start: number
  outcome: HourOutcome
  runs: number
  failed: number
  rows: number
}

type Credential = {
  kind: AuthKind
  /** The redacted tail: never the secret. */
  hint: string
  principal: string
  rotatedAt: number
  rotatedBy: PersonId | "JOB-290"
  expiresAt: number | null
}

export type Connection = {
  id: string
  name: string
  integration: IntegrationId
  environment: Environment
  endpoint: string
  frequency: SyncFrequency
  ownerId: PersonId
  health: Health
  /** What is wrong while degraded or failing. */
  issue?: string
  failingSince?: number
  paused: boolean
  pausedAt?: number
  pausedBy?: PersonId
  pauseNote?: string
  syncing: boolean
  alertOnFailure: boolean
  credential: Credential
  createdAt: number
  /** 24 hourly cells, oldest first; the last is the current, partial hour. */
  hours: HourCell[]
  /** Newest first, capped at RUN_HISTORY. */
  runs: SyncRun[]
  /** Typical run, for manual syncs and new connections. */
  rowsPerRun: number
  durationSec: number
  datasets: Dataset[]
  /** What the next Refresh Schema finds upstream. */
  discoverable: DatasetSeed[]
}

export type ConnectionDraft = Pick<
  Connection,
  | "name"
  | "environment"
  | "endpoint"
  | "frequency"
  | "ownerId"
  | "alertOnFailure"
>

export type NewConnectionInput = ConnectionDraft & {
  integration: IntegrationId
  secret: string
  /** Starter dataset names to link on create. */
  linked: string[]
}

type SampleValue = string | number | boolean | null
export type SampleRow = Record<string, SampleValue>

// ── People ──

export const PERSON_BY_ID = new Map<PersonId, Person>(
  PEOPLE.map((person) => [person.id, person])
)

export const PERSON_OPTIONS = PEOPLE.map((person) => ({
  value: person.id,
  label: person.name,
}))

// ── Catalog maps ──

// prettier-ignore
export const CATEGORIES: Record<IntegrationCategory, { label: string; plural: string; icon: ReactNode }> = {
  database:  { label: "数据库",  plural: "数据库",  icon: <DatabaseIcon aria-hidden="true" /> },
  warehouse: { label: "数据仓库", plural: "数据仓库", icon: <LayersIcon aria-hidden="true" /> },
  app:       { label: "应用",       plural: "应用",       icon: <BlocksIcon aria-hidden="true" /> },
  files:     { label: "文件",     plural: "文件",      icon: <FolderIcon aria-hidden="true" /> },
}

export const CATEGORY_ORDER: IntegrationCategory[] = [
  "database",
  "warehouse",
  "app",
  "files",
]

export const ENVIRONMENTS: Record<Environment, { label: string }> = {
  production: { label: "生产环境" },
  staging: { label: "预发布环境" },
  sandbox: { label: "沙箱环境" },
}

export const ENVIRONMENT_OPTIONS = (
  ["production", "staging", "sandbox"] satisfies Environment[]
).map((value) => ({ value, label: ENVIRONMENTS[value].label }))

/** `short` is the trigger's label on a phone; the list keeps `label`. */
export const SCOPE_OPTIONS: {
  value: EnvironmentScope
  label: string
  short?: string
}[] = [
  { value: "all", label: "全部环境", short: "全部" },
  ...ENVIRONMENT_OPTIONS,
]

export const FREQUENCIES: Record<
  SyncFrequency,
  { label: string; short: string; everyMs: number | null }
> = {
  realtime: { label: "流式同步", short: "流式同步", everyMs: null },
  "15m": {
    label: "每 15 分钟",
    short: "每 15 分钟",
    everyMs: 15 * MINUTE_MS,
  },
  "1h": { label: "每小时", short: "每小时", everyMs: HOUR_MS },
  "6h": { label: "每 6 小时", short: "每 6 小时", everyMs: 6 * HOUR_MS },
  "24h": { label: "每天", short: "每天", everyMs: DAY_MS },
}

export const FREQUENCY_OPTIONS = (
  ["realtime", "15m", "1h", "6h", "24h"] satisfies SyncFrequency[]
).map((value) => ({ value, label: FREQUENCIES[value].label }))

export const AUTH_KINDS: Record<
  AuthKind,
  { label: string; secret: string; renewable: boolean }
> = {
  password: { label: "密码", secret: "密码", renewable: false },
  apiKey: { label: "API 密钥", secret: "受限密钥", renewable: false },
  serviceAccount: {
    label: "服务账号",
    secret: "JSON 密钥",
    renewable: false,
  },
  oauth: { label: "OAuth", secret: "访问令牌", renewable: true },
  githubApp: { label: "GitHub App", secret: "安装实例", renewable: true },
}

export const CONNECTION_STATUS: Record<
  ConnectionStatus,
  {
    label: string
    variant: BadgeProps["variant"]
    tick: string
    text: string
  }
> = {
  healthy: {
    label: "正常",
    variant: "success-light",
    tick: "bg-success",
    text: "text-success",
  },
  syncing: {
    label: "同步中",
    variant: "primary-light",
    tick: "bg-primary",
    text: "text-primary",
  },
  pending: {
    label: "首次同步",
    variant: "info-light",
    tick: "bg-info",
    text: "text-info",
  },
  degraded: {
    label: "性能下降",
    variant: "warning-light",
    tick: "bg-warning",
    text: "text-warning",
  },
  failing: {
    label: "失败",
    variant: "destructive-light",
    tick: "bg-destructive",
    text: "text-destructive",
  },
  paused: {
    label: "已暂停",
    variant: "outline",
    tick: "bg-muted-foreground/40",
    text: "text-muted-foreground",
  },
}

/** Worst first: the triage order of the sheet, the matrix and the ticks. */
const STATUS_ORDER: ConnectionStatus[] = [
  "failing",
  "degraded",
  "paused",
  "pending",
  "syncing",
  "healthy",
]

export const OUTCOME_LABEL: Record<HourOutcome, string> = {
  succeeded: "成功",
  partial: "缓慢或部分完成",
  failed: "失败",
  skipped: "已暂停",
  none: "暂无计划运行",
}

// prettier-ignore
export const DATASET_KINDS: Record<DatasetKind, { label: string; icon: ReactNode }> = {
  table:    { label: "表",    icon: <TableIcon aria-hidden="true" /> },
  view:     { label: "视图",     icon: <EyeIcon aria-hidden="true" /> },
  resource: { label: "资源", icon: <FileJson2Icon aria-hidden="true" /> },
  keyspace: { label: "键空间", icon: <KeyRoundIcon aria-hidden="true" /> },
  sheet:    { label: "工作表",    icon: <FileSpreadsheetIcon aria-hidden="true" /> },
  folder:   { label: "文件夹",   icon: <FolderIcon aria-hidden="true" /> },
}

// prettier-ignore
export const COLUMN_TYPES: Record<ColumnType, { label: string; icon: ReactNode }> = {
  id:        { label: "ID",        icon: <KeyRoundIcon aria-hidden="true" /> },
  text:      { label: "文本",      icon: <TypeIcon aria-hidden="true" /> },
  enum:      { label: "枚举",      icon: <ListIcon aria-hidden="true" /> },
  number:    { label: "数字",    icon: <HashIcon aria-hidden="true" /> },
  money:     { label: "金额",     icon: <BanknoteIcon aria-hidden="true" /> },
  timestamp: { label: "时间戳", icon: <CalendarClockIcon aria-hidden="true" /> },
  date:      { label: "日期",      icon: <CalendarIcon aria-hidden="true" /> },
  boolean:   { label: "布尔",   icon: <CircleCheckIcon aria-hidden="true" /> },
  json:      { label: "JSON",      icon: <FileJson2Icon aria-hidden="true" /> },
}

// ── Integrations ──

export type Integration = {
  label: string
  /** What it speaks: "Postgres", "REST API". */
  engine: string
  category: IntegrationCategory
  auth: AuthKind
  /** Endpoint field label and placeholder on the form. */
  endpointLabel: string
  endpointHint: string
  principal: string
  frequency: SyncFrequency
  logo: ReactNode
  /** Discovered by a successful test; the New Connection sheet links from these. */
  starter: DatasetSeed[]
}

export const categoryOf = (connection: Pick<Connection, "integration">) =>
  INTEGRATIONS[connection.integration].category

// ── Seed ──

/** "s" succeeded, "p" slow or partial, "f" failed, "x" paused, "-" none due. */
export type RawConnection = {
  id: string
  name: string
  integration: IntegrationId
  environment: Environment
  endpoint: string
  frequency: SyncFrequency
  ownerId: PersonId
  createdAt: string
  credential: {
    hint: string
    principal?: string
    rotatedAt: string
    rotatedBy: Credential["rotatedBy"]
    expiresAt?: string
  }
  health: Health
  issue?: string
  failingSince?: string
  paused?: { at: string; by: PersonId; note: string }
  alertOnFailure?: boolean
  pattern: string
  /** Minute past the hour hourly runs start at. */
  offsetMin: number
  rowsPerRun: number
  durationSec: number
  /** Message failed runs carry when it differs from the issue. */
  failureNote?: string
  /** [seed, linked, drifted columns]. */
  datasets: [DatasetSeed, boolean, ColumnSpec[]?][]
  discoverable?: DatasetSeed[]
}

// ── Deterministic generation ──

/** Small seeded PRNG: the same seed always yields the same demo. */
function prng(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
  }
}

function hashOf(text: string) {
  let hash = 2_166_136_261
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16_777_619)
  }
  return hash >>> 0
}

const RUNS_PER_HOUR: Record<SyncFrequency, number> = {
  realtime: 12,
  "15m": 4,
  "1h": 1,
  "6h": 1,
  "24h": 1,
}
const RUN_HISTORY = 8
const OUTCOME_OF: Record<string, HourOutcome> = {
  s: "succeeded",
  p: "partial",
  f: "failed",
  x: "skipped",
  "-": "none",
}

/** Run start minutes inside an hour; the current hour stops at the reference. */
function slotsIn(raw: Pick<RawConnection, "frequency" | "offsetMin">) {
  const count = RUNS_PER_HOUR[raw.frequency]
  const step = 60 / count
  return Array.from(
    { length: count },
    (_, index) => (raw.offsetMin + index * step) % 60
  ).sort((a, b) => a - b)
}

function historyOf(raw: RawConnection) {
  const random = prng(hashOf(raw.id))
  const hours: HourCell[] = []
  const runs: SyncRun[] = []
  // Seed run ids stay below the store's RUN-64000 counter.
  let seq = 58_000 + (Number(raw.id.slice(4)) - 100) * 400
  for (let index = 0; index < HOURS; index++) {
    const start = CURRENT_HOUR_MS - (HOURS - 1 - index) * HOUR_MS
    const outcome = OUTCOME_OF[raw.pattern[index]] ?? "none"
    const slots = slotsIn(raw).filter(
      (minute) => start + minute * MINUTE_MS < REFERENCE_MS
    )
    const ran = outcome === "none" || outcome === "skipped" ? [] : slots
    let rows = 0
    let failed = 0
    for (const minute of ran) {
      const share = outcome === "failed" ? 0 : outcome === "partial" ? 0.55 : 1
      const runRows = Math.round(
        raw.rowsPerRun * (0.7 + random() * 0.6) * share
      )
      const slow = outcome === "partial" ? 1.4 : 1
      rows += runRows
      if (outcome === "failed") failed += 1
      runs.push({
        id: `RUN-${++seq}`,
        startedAt:
          start + minute * MINUTE_MS + Math.round(random() * 40) * 1000,
        durationSec: Math.round(
          raw.durationSec * (0.8 + random() * 0.4) * slow
        ),
        rows: runRows,
        outcome:
          outcome === "partial"
            ? "partial"
            : outcome === "failed"
              ? "failed"
              : "succeeded",
        message:
          outcome === "failed"
            ? (raw.failureNote ?? raw.issue)
            : outcome === "partial"
              ? (raw.failureNote ?? raw.issue)
              : undefined,
      })
    }
    hours.push({
      start,
      outcome,
      runs: ran.length,
      failed,
      rows,
    })
  }
  return {
    hours,
    runs: runs.sort((a, b) => b.startedAt - a.startedAt).slice(0, RUN_HISTORY),
  }
}

export function datasetOf(
  connectionId: string,
  seed: DatasetSeed,
  linked: boolean,
  syncedAt: number | null,
  drift: ColumnSpec[] = []
): Dataset {
  return {
    ...seed,
    id: `${connectionId}:${seed.name}`,
    linked,
    syncedAt: linked ? syncedAt : null,
    drift,
    discovered: false,
  }
}

/** Newest run that moved data: the time a dataset was last current. */
export const lastGoodSync = (runs: SyncRun[]) =>
  runs.find((run) => run.outcome !== "failed")?.startedAt ?? null

function seedConnections(): Connection[] {
  return RAW_CONNECTIONS.map((raw) => {
    const { hours, runs } = historyOf(raw)
    const synced = lastGoodSync(runs)
    return {
      id: raw.id,
      name: raw.name,
      integration: raw.integration,
      environment: raw.environment,
      endpoint: raw.endpoint,
      frequency: raw.frequency,
      ownerId: raw.ownerId,
      health: raw.health,
      issue: raw.issue,
      failingSince: raw.failingSince ? Date.parse(raw.failingSince) : undefined,
      paused: raw.paused !== undefined,
      pausedAt: raw.paused ? Date.parse(raw.paused.at) : undefined,
      pausedBy: raw.paused?.by,
      pauseNote: raw.paused?.note,
      syncing: false,
      alertOnFailure: raw.alertOnFailure ?? true,
      credential: {
        kind: INTEGRATIONS[raw.integration].auth,
        hint: raw.credential.hint,
        principal:
          raw.credential.principal ?? INTEGRATIONS[raw.integration].principal,
        rotatedAt: Date.parse(raw.credential.rotatedAt),
        rotatedBy: raw.credential.rotatedBy,
        expiresAt: raw.credential.expiresAt
          ? Date.parse(raw.credential.expiresAt)
          : null,
      },
      createdAt: Date.parse(raw.createdAt),
      hours,
      runs,
      rowsPerRun: raw.rowsPerRun,
      durationSec: raw.durationSec,
      datasets: raw.datasets.map(([seed, linked, drift]) =>
        datasetOf(raw.id, seed, linked, synced, drift)
      ),
      discoverable: raw.discoverable ?? [],
    }
  })
}

export const CONNECTIONS: Connection[] = seedConnections()

export const LAST_SEED_CONNECTION = Math.max(
  ...CONNECTIONS.map((connection) => Number(connection.id.slice(4)))
)

/** An empty day for a connection that has not synced yet. */
export function emptyHours(): HourCell[] {
  return Array.from({ length: HOURS }, (_, index) => ({
    start: CURRENT_HOUR_MS - (HOURS - 1 - index) * HOUR_MS,
    outcome: "none" as const,
    runs: 0,
    failed: 0,
    rows: 0,
  }))
}

export const newConnectionDraft = (
  integration: IntegrationId
): ConnectionDraft => ({
  name: "",
  environment: "production",
  endpoint: "",
  frequency: INTEGRATIONS[integration].frequency,
  ownerId: CURRENT_USER_ID,
  alertOnFailure: true,
})

export const draftOf = (connection: Connection): ConnectionDraft => ({
  name: connection.name,
  environment: connection.environment,
  endpoint: connection.endpoint,
  frequency: connection.frequency,
  ownerId: connection.ownerId,
  alertOnFailure: connection.alertOnFailure,
})

// ── Derived state ──

export function statusOf(connection: Connection): ConnectionStatus {
  if (connection.syncing) return "syncing"
  if (connection.paused) return "paused"
  if (connection.health === "failing") return "failing"
  if (connection.health === "degraded") return "degraded"
  if (connection.health === "pending") return "pending"
  return "healthy"
}

/** Failing first, then degraded, paused and the rest, each by name. */
export function triageOrder(connections: Connection[]) {
  return [...connections].sort(
    (a, b) =>
      STATUS_ORDER.indexOf(statusOf(a)) - STATUS_ORDER.indexOf(statusOf(b)) ||
      a.name.localeCompare(b.name)
  )
}

export const rowsOf = (connection: Connection) =>
  connection.hours.reduce((sum, hour) => sum + hour.rows, 0)

export const linkedOf = (connection: Connection) =>
  connection.datasets.filter((dataset) => dataset.linked)

/** When the token stops working, inside the warning window; else null. */
export function expiringIn(connection: Connection) {
  const { expiresAt } = connection.credential
  if (expiresAt === null) return null
  const left = expiresAt - REFERENCE_MS
  return left <= EXPIRY_WARN_MS ? left : null
}

/** The next scheduled run, or null while streaming or paused. */
export function nextSyncAt(connection: Connection) {
  const every = FREQUENCIES[connection.frequency].everyMs
  if (connection.paused || every === null) return null
  const last = connection.runs[0]?.startedAt ?? connection.createdAt
  let next = last + every
  while (next <= REFERENCE_MS) next += every
  return next
}

export const bytesOf = (dataset: Pick<Dataset, "rows" | "rowBytes">) =>
  dataset.rows * dataset.rowBytes

// ── Sample rows ──

export const PREVIEW_ROWS = 8

const ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789ABCDEFGHJKLMNPQRSTUVWXYZ"

function sampleValue(
  spec: ColumnSpec,
  random: () => number,
  rowIndex: number,
  gapMs: number
): SampleValue {
  const from = (values: string[]) =>
    values[Math.floor(random() * values.length)]
  switch (spec.type) {
    case "id":
      return `${spec.prefix ?? ""}${Array.from({ length: 10 }, () => ALPHABET[Math.floor(random() * ALPHABET.length)]).join("")}`
    case "text":
    case "enum":
    case "json":
      return from(spec.values ?? [spec.name])
    case "number": {
      const [min, max] = spec.range ?? [0, 100]
      const raw = min + Math.floor(random() * (max - min + 1))
      return spec.decimals ? raw / 10 ** spec.decimals : raw
    }
    case "money": {
      const [min, max] = spec.range ?? [0, 100_000]
      return min + Math.floor(random() * (max - min + 1))
    }
    case "timestamp":
    case "date": {
      const offset = (rowIndex + random()) * gapMs
      return spec.future ? REFERENCE_MS + offset : REFERENCE_MS - offset
    }
    case "boolean":
      return random() < 0.78
  }
}

/** Sample rows, newest first; `draw` re-rolls the sample on Refresh. */
export function sampleRows(
  dataset: Pick<Dataset, "id" | "rows" | "columns">,
  draw = 0
): SampleRow[] {
  const random = prng(hashOf(`${dataset.id}#${draw}`))
  // Rows sit as far apart as the table's volume implies over three years.
  const gapMs = Math.min(
    7 * DAY_MS,
    Math.max(1_000, Math.round((3 * 365 * DAY_MS) / dataset.rows))
  )
  return Array.from({ length: PREVIEW_ROWS }, (_, rowIndex) =>
    Object.fromEntries(
      dataset.columns.map((spec) => [
        spec.name,
        sampleValue(spec, random, rowIndex, gapMs),
      ])
    )
  )
}

// ── Formatting ──

const pad = (value: number) => String(value).padStart(2, "0")
const compactFormat = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
})
const countFormat = new Intl.NumberFormat("en-US")
const dayFormat = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
})

export const formatCompact = (value: number) =>
  compactFormat.format(Math.round(value))

export const formatCount = (value: number) => countFormat.format(value)

export function formatBytes(bytes: number) {
  const units = ["B", "KB", "MB", "GB", "TB"]
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

/** Seconds as a span: "41s", "2m 14s", "1h 03m" */
export function formatDuration(seconds: number) {
  const total = Math.max(0, Math.round(seconds))
  if (total < 60) return `${total}秒`
  if (total < 3600) return `${Math.floor(total / 60)}分 ${pad(total % 60)}秒`
  return `${Math.floor(total / 3600)}小时 ${pad(Math.floor((total % 3600) / 60))}分`
}

/** "14:20" UTC */
export function formatClock(ms: number) {
  const date = new Date(ms)
  return `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
}

/** "Sep 29" */
export const formatDay = (ms: number) => dayFormat.format(ms)

/** "Sep 29, 14:20 UTC" */
export const formatDateTime = (ms: number) =>
  `${formatDay(ms)}, ${formatClock(ms)} UTC`

/** "in 9m", "2h 10m ago", "6d ago", "just now" */
export function formatRelative(ms: number) {
  const diff = ms - REFERENCE_MS
  const minutes = Math.floor(Math.abs(diff) / MINUTE_MS)
  if (minutes < 1) return "刚刚"
  let span: string
  if (minutes < 60) span = `${minutes}分`
  else if (minutes < 1440) {
    const rest = minutes % 60
    span = rest ? `${Math.floor(minutes / 60)}小时 ${rest}分` : `${minutes / 60}小时`
  } else span = `${Math.floor(minutes / 1440)}天`
  return diff > 0 ? `${span}后` : `${span}前`
}

/** Change against a baseline: "6.1%", or null when there is no baseline. */
export function formatDelta(current: number, previous: number) {
  if (previous === 0) return null
  const change = Math.abs((current - previous) / previous) * 100
  return `${change >= 100 ? Math.round(change) : change.toFixed(1)}%`
}

/** "6 days", "18 hours" */
export function formatSpanDays(ms: number) {
  const hours = Math.max(0, Math.round(ms / HOUR_MS))
  if (hours < 48) return plural(hours, "hour")
  return plural(Math.round(hours / 24), "day")
}

/** The cell text of a sample value, by column type. */
export function formatSample(
  spec: ColumnSpec,
  value: SampleValue,
  row: SampleRow
) {
  if (value === null) return "NULL"
  switch (spec.type) {
    case "money": {
      const currency = String(row.currency ?? "usd").toUpperCase()
      return `${(Number(value) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`
    }
    case "number":
      return Number(value).toLocaleString("en-US", {
        minimumFractionDigits: spec.decimals ?? 0,
        maximumFractionDigits: spec.decimals ?? 0,
      })
    case "timestamp": {
      const date = new Date(Number(value))
      return `${date.toISOString().slice(0, 10)} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
    }
    case "date":
      return new Date(Number(value)).toISOString().slice(0, 10)
    case "boolean":
      return value ? "true" : "false"
    default:
      return String(value)
  }
}

/** Personal data keeps its shape and loses its content. */
export function maskSample(value: string) {
  if (value.includes("@")) {
    const [local, domain] = value.split("@")
    return `${local.slice(0, 1)}${"•".repeat(5)}@${domain}`
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(value)) {
    return `${value.split(".").slice(0, 3).join(".")}.•••`
  }
  return value
    .split(" ")
    .map(
      (word) => `${word.slice(0, 1)}${"•".repeat(Math.max(3, word.length - 1))}`
    )
    .join(" ")
}

/** The query the preview runs, for the copy action. */
export function previewQuery(connection: Connection, dataset: Dataset) {
  const category = categoryOf(connection)
  if (category === "database" || category === "warehouse") {
    if (dataset.kind === "keyspace")
      return `SCAN 0 MATCH ${dataset.name} COUNT ${PREVIEW_ROWS}`
    const order = dataset.cursor ? ` ORDER BY ${dataset.cursor} DESC` : ""
    return `SELECT * FROM ${dataset.name}${order} LIMIT ${PREVIEW_ROWS};`
  }
  return `${CLI_NAME} datasets preview ${connection.id} "${dataset.name}" --limit ${PREVIEW_ROWS}`
}

/** Jobs and objectives carry an id (JOB-214); services and pages go by name. */
const consumerHasId = (consumer: ConsumerId) =>
  consumer.startsWith("JOB-") || consumer.startsWith("SLO-")

export const consumerLabel = (consumer: ConsumerId) =>
  consumerHasId(consumer) ? consumer : CONSUMERS[consumer].label

const listFormat = new Intl.ListFormat("zh-CN", { type: "conjunction" })

/** "JOB-219 Import ad spend and attribution-model" */
export const consumerSentence = (consumers: ConsumerId[]) =>
  listFormat.format(
    consumers.map((consumer) =>
      consumerHasId(consumer)
        ? `${consumer} ${CONSUMERS[consumer].label}`
        : CONSUMERS[consumer].label
    )
  )

const units = {
  "linked dataset": "个已关联数据集",
  "New Column": "个新列",
  column: "列",
  item: "项",
  connection: "个连接",
  hour: "小时",
  day: "天",
  run: "次运行",
  dataset: "个数据集",
}

export const plural = (count: number, noun: keyof typeof units) =>
  `${count} ${units[noun]}`
