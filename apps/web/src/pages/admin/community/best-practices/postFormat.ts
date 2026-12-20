/**
 * 优秀实践的文案与状态映射（纯逻辑，不碰 DOM 与网络）。
 * 状态徽章的变体遵循 DESIGN.md「业务状态映射」里「列表里逐行重复的状态」一列：
 * 已发布与草稿用中性 outline，需要被看见的（已下线、有修改未发布）用 warning-light。
 */
import { ApiError } from '@/lib/api'
import type { PostMediaCounts, PostStatus } from './postsApi'

const pad = (value: number) => String(value).padStart(2, '0')

const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()

/** 帖子时间：今天与昨天带时刻，同年只写月日，跨年补年份；无效时间显示占位符。 */
export function formatPostTime(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const dayStart = startOfDay(date)
  const todayStart = startOfDay(now)
  const dayDiff = Math.round((todayStart - dayStart) / 86_400_000)
  if (dayDiff === 0) return `今天 ${clock}`
  if (dayDiff === 1) return `昨天 ${clock}`
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}

/** 机器可读的日期时间（<time dateTime>），无效时为 undefined。 */
export function postDateTime(iso: string | null | undefined): string | undefined {
  if (!iso || Number.isNaN(new Date(iso).getTime())) return undefined
  return new Date(iso).toISOString()
}

export type PostBadgeVariant = 'outline' | 'warning-light'

export function postBadge(status: PostStatus, hasUnpublishedChanges: boolean): { label: string, variant: PostBadgeVariant } {
  if (status === 'published' && hasUnpublishedChanges) return { label: '有修改未发布', variant: 'warning-light' }
  if (status === 'published') return { label: '已发布', variant: 'outline' }
  if (status === 'unpublished') return { label: '已下线', variant: 'warning-light' }
  return { label: '草稿', variant: 'outline' }
}

/** 媒体计数文案：「3 图 · 1 视频」；没有媒体时为空串。 */
export function mediaCountsText(counts: PostMediaCounts): string {
  const parts: string[] = []
  if (counts.image > 0) parts.push(`${counts.image} 图`)
  if (counts.audio > 0) parts.push(`${counts.audio} 音频`)
  if (counts.video > 0) parts.push(`${counts.video} 视频`)
  return parts.join(' · ')
}

export function isApiError(reason: unknown): reason is ApiError {
  return reason instanceof ApiError
}

/** 把失败原因换成一句能照着做的话：接口给的文案直接用，网络问题与未知错误用兜底文案。 */
export function postErrorMessage(reason: unknown, fallback: string): string {
  if (isApiError(reason)) return reason.message.trim() || fallback
  if (reason instanceof Error && reason.name === 'AbortError') return fallback
  if (reason instanceof TypeError) return '网络连接失败，请检查网络后重试'
  return fallback
}

/** 是否「在别处已被修改」的版本冲突：此时停止自动保存，等作者决定。 */
export function isRevisionConflict(reason: unknown): boolean {
  return isApiError(reason) && reason.status === 409 && reason.code === 'revision_conflict'
}

/** 是否「帖子已不存在」：被本人删掉，或账号下已经没有这篇帖子。 */
export function isPostNotFound(reason: unknown): boolean {
  return isApiError(reason) && reason.status === 404
}

export type PostSaveState = 'saved' | 'saving' | 'error' | 'conflict'

export function postSaveStateText(state: PostSaveState, savedAt: Date | null): string {
  switch (state) {
    case 'saving': return '正在保存…'
    case 'error': return '保存失败'
    case 'conflict': return '有未保存的修改'
    default: return savedAt ? `已自动保存 ${pad(savedAt.getHours())}:${pad(savedAt.getMinutes())}` : '已自动保存'
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(bytes >= 100 * 1024 * 1024 ? 0 : 1)} MB`
}
