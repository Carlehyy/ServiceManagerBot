export interface Source {
  id: string
  name: string
  owner: string
  url: string
  format: "rss" | "json"
  mode: "report" | "signal"
  internal: boolean
  mediaAuth?: boolean
  fetchArticle?: boolean
  enabled: boolean
  interval: number
  limit: number
  mapping: string
  hasKey?: boolean
  key?: string
}
export interface Settings {
  revision: number
  legacy: boolean
  enabled: boolean
  endpoint: string
  model: string
  review: string
  focus: string
  threshold: number
  daily: number
  sources: Source[]
  key?: string
  hasKey?: boolean
}
export type MediaKind = "image" | "audio" | "video"
export type Content = string | { tag: string; nodes?: Content[]; href?: string; index?: number; alt?: string }
export interface Material {
  enriched?: boolean
  cover?: number
  external: string
  url: string
  title: string
  time: number
  text: string
  nodes: Content[]
  media: { kind: MediaKind; url: string; detailOnly?: boolean }[]
  withdrawn: boolean
}
export interface Analysis {
  title: string
  topic: string
  summary: string
  reason: string
  score: number
  relevant: boolean
  related: string
  relation: "same" | "follow" | "new" | "roundup"
}
export interface Article {
  canEnrich?: boolean
  id: string
  event: string
  revision: number
  source: string
  original: string
  title: string
  topic: string
  summary: string
  reason: string
  time: number
  status: string
  featured: boolean
  score: number
  url: string
}
export interface PreviewMedia {
  diagram?: string
  code?: string
  id: string
  version: string
  images: number[]
  video?: number
  audio?: number
}
export interface NewsItem {
  media?: PreviewMedia
  id: string
  title: string
  summary: string
  reason: string
  topic: string
  sources: string[]
  topics: string[]
  participants: number
  heat: number
  rising: boolean
  count: number
  time: number
  selected: boolean
}
export interface Details {
  item: NewsItem
  reports: (Pick<Article, "id" | "original" | "source" | "time" | "url" | "summary"> & {
    nodes: Content[]
    enriched?: boolean
    version: string
  })[]
}
export interface Activity {
  at: number
  ok: boolean
  message: string
  lastOk?: number
  retryMinutes?: number
  feedResults?: boolean[]
}
export interface Dashboard {
  settings: Settings
  activity: Record<string, Activity>
  calls: number
  tokens: number
  running: boolean
  articles: Article[]
  total: number
}
export const NEWS_SEARCH_LIMIT = 120

export interface NewsPage {
  legacy: boolean
  items: NewsItem[]
  total: number
  sources: string[]
  topics: string[]
  updated: number
  stale: boolean
}
