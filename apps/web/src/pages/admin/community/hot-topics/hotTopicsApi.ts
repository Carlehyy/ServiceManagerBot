import { api } from '@/lib/api'

export type HotTopicsPageSize = 10 | 20 | 40

export const HOT_TOPICS_PAGE_SIZES = [10, 20, 40] satisfies HotTopicsPageSize[]
export const DEFAULT_HOT_TOPICS_PAGE_SIZE = 20 satisfies HotTopicsPageSize

export interface HotTopicItem {
  id: string
  url: string
  originalUrl: string | null
  sourceName: string
  /** 原文发布时间，上游可能缺失。 */
  publishedAt: string | null
  /** 收录时间：分组与展示优先用它，缺失或无效时回退 publishedAt；组内顺序沿用上游时间线。 */
  discoveredAt: string | null
  score: number | null
  title: string
  summary: string | null
  selected: boolean
  category: string | null
  attribution: {
    name: string
    url: string | null
  } | null
}

export interface HotTopicsResult {
  ok: true
  page: number
  pageSize: HotTopicsPageSize
  total: number
  totalExact: boolean
  pageCount: number
  stale: boolean
  fetchedAt: string
  items: HotTopicItem[]
}

export interface HotTopicsParams {
  page: number
  pageSize: HotTopicsPageSize
}

/** 热点话题列表走统一请求层；调用方负责取消过期请求。 */
export function fetchHotTopics(params: HotTopicsParams, signal?: AbortSignal): Promise<HotTopicsResult> {
  const query = new URLSearchParams({
    page: String(params.page),
    pageSize: String(params.pageSize),
  })
  return api<HotTopicsResult>('GET', `/api/admin/community/hot-topics?${query}`, undefined, { signal })
}
