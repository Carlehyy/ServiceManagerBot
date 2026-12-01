import { botApi } from '@/lib/botApi'

/** 系统 tasks.json / 用户任务文件里的一条任务；保留未知字段（params、created_by 等）。 */
export type TaskDraft = Record<string, unknown>
/** 任务 JSON 根对象（system 或 user 文件）。 */
export type FileRoot = Record<string, unknown>

/** 后端返回的数据文件位置；runs 为执行记录文件（旧版后端可能没有）。 */
export interface SchedulePaths {
  system: string
  user: string
  schedulerState: string
  runs?: string
}

export type SchedulerMode = 'shared' | 'isolated' | string

/**
 * GET /api/admin/schedule 的收件治理块（additive）：governed 时定时任务收件人
 * 只能从 recipientCandidates（当前登录账号角色的推送范围）里勾选，无自由输入。
 * owner 为当前账号绑定信息；schedule 为当前角色是否开启定时推送；
 * identity 为按任务 id 映射的归属/暂停信息（{owner, reason, origin, paused}，形状由 format.ts 容错解析）。
 */
export interface ScheduleAccess {
  governed?: boolean
  owner?: unknown
  schedule?: boolean
  recipientCandidates?: string[]
  identity?: unknown
}

/** GET /api/admin/schedule。 */
export interface ScheduleResp {
  ok: boolean
  system: FileRoot
  user: FileRoot
  state: unknown
  paths: SchedulePaths
  mode?: SchedulerMode
  schedulerEnabled?: boolean
  canWriteSystem?: boolean
  /** 旧字段；保留仅为兼容旧后端，不再用于「用户任务只读」文案。 */
  userTasksPresent?: boolean
  access?: ScheduleAccess
}

/** 用户任务（/api/admin/schedule/tasks 的读写对象）。 */
export interface ScheduleTask extends TaskDraft {
  id: string
  cron: string
  label?: string
  instruction?: string
  enabled?: boolean
  action?: string
  timeout_sec?: number
  retries?: number
  created_by?: string
  creator_role?: string
  created_at?: string
  recipients?: unknown
}

export interface ScheduleTaskInput {
  label: string
  instruction: string
  cron: string
  enabled?: boolean
  timeout_sec?: number
  retries?: number
  /** 结构化收件人（收件治理启用时随 POST/PATCH 提交；instruction 内不再写「收件人：」行）。 */
  recipients?: string[]
}

export interface TaskMutationResp {
  ok: boolean
  task?: ScheduleTask
  /** 保存后后端对「收件人：」行的非致命提示（如重复工号已去重）。 */
  warnings?: string[]
}

/** 预览里 recipients 兼容两种形状：工号字符串或 {id} 对象。 */
export type PreviewRecipient = string | { id?: string; recipient?: string }

export interface SchedulePreviewResp {
  ok: boolean
  nextRuns: string[]
  recipients: PreviewRecipient[]
  cleanedInstruction?: string
  /** 非致命提示：重复工号、超过 50 人被截断等。 */
  warnings?: string[]
  /** 致命错误：收件人行没填工号、工号非法、去掉收件人行后正文为空等。 */
  errors?: string[]
  /** 被推送范围拒绝的收件人（{id, reason}）：非空时本表单阻止保存。 */
  denied?: Array<{ id?: string; reason?: string }>
}

export type RunStatus = 'ok' | 'failed' | 'timeout' | 'skipped_overlap' | string
/** 汇总投递状态：无收件人 / 全部成功 / 部分成功 / 全部失败。 */
export type DeliveryStatus = 'none' | 'ok' | 'partial' | 'failed' | string
/** 单个收件人的投递状态。 */
export type RecipientStatus = 'sent' | 'failed' | 'skipped' | string

export interface RunRecipient {
  id: string
  status: RecipientStatus
  error?: string
}

/** GET /api/admin/schedule/runs 的一条执行记录。 */
export interface ScheduleRun {
  run_id: string
  task_id: string
  label?: string
  fired_at: string
  finished_at?: string
  duration_ms?: number
  status: RunStatus
  attempts?: number
  trigger?: string
  result?: string
  recipients?: RunRecipient[]
  delivery_status?: DeliveryStatus
}

export interface ScheduleRunsResp {
  ok: boolean
  runs: ScheduleRun[]
}

export const fetchSchedule = () => botApi<ScheduleResp>('GET', '/schedule')

export const saveSystemSchedule = (system: FileRoot) =>
  botApi<{ ok: boolean; message?: string }>('PUT', '/schedule', { system })

export const createScheduleTask = (input: ScheduleTaskInput) =>
  botApi<TaskMutationResp>('POST', '/schedule/tasks', input)

export const updateScheduleTask = (id: string, input: Partial<ScheduleTaskInput>) =>
  botApi<TaskMutationResp>('PATCH', `/schedule/tasks/${encodeURIComponent(id)}`, input)

export const deleteScheduleTask = (id: string) =>
  botApi<{ ok: boolean }>('DELETE', `/schedule/tasks/${encodeURIComponent(id)}`)

export const previewSchedule = (input: { cron?: string; instruction?: string }) =>
  botApi<SchedulePreviewResp>('POST', '/schedule/preview', input)

export const fetchScheduleRuns = (params: { taskId?: string; limit?: number } = {}) => {
  const qs = new URLSearchParams()
  if (params.taskId) qs.set('taskId', params.taskId)
  if (params.limit) qs.set('limit', String(params.limit))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return botApi<ScheduleRunsResp>('GET', `/schedule/runs${suffix}`)
}
