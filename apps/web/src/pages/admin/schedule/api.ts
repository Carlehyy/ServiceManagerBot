/**
 * 「定时任务」页专用 API 封装：只消费 /api/admin/schedule，
 * 返回形状与 apps/smbot/src/admin/schedule.ts 的 GET 对齐：
 * { ok, system, user, state, paths, userTasksPresent }；PUT 发 { system }。
 * 任务对象以「未知即原样」为原则，统一用 Record<string, unknown> 承载，
 * 未识别字段在编辑/保存时原样透传，不丢失。
 */
import { botApi } from '@/lib/botApi'

/** 单个任务对象：只声明已知字段的存在性，其余字段原样保留。 */
export type TaskDraft = Record<string, unknown>

/** tasks.json 根对象（timezone、tick_sec、tasks、_comment_* 等未知根字段一并保留）。 */
export type FileRoot = Record<string, unknown>

export interface ScheduleResp {
  ok: boolean
  system: FileRoot
  user: FileRoot
  /** scheduler_state.json 内容（文件不存在时为 {}）。 */
  state: unknown
  paths: { system: string; user: string; schedulerState: string }
  userTasksPresent: boolean
}

export const fetchSchedule = () => botApi<ScheduleResp>('GET', '/schedule')

/** 只保存系统任务；本页不发送 user（用户任务由 /定时 命令管理）。 */
export const saveSystemSchedule = (system: FileRoot) =>
  botApi<{ ok: boolean }>('PUT', '/schedule', { system })
