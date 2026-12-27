import { defaultCategory } from '../../../../../smbot/src/knowledge/category'
import type { KnowledgeLibrariesResult, KnowledgeLibrary } from './memberApi'

export const initialCatalog = {
  access: '全部权限', category: '全部类型', scope: '全部', query: '', sort: '最近更新', starred: [] as string[],
}
export type CatalogView = typeof initialCatalog

export function accessibleLibraries(data: KnowledgeLibrariesResult | null) {
  if (!data) return []
  const owned = data.owned ?? (data.private.state === 'ready' && data.private.library ? [data.private.library] : [])
  return [...owned, ...data.shared]
}

export const accessOptions = ['我创建的', '共享给我 · 可编辑', '共享给我 · 仅查看'] as const

export function accessOf(library: KnowledgeLibrary): typeof accessOptions[number] {
  if (library.kind === 'private') return '我创建的'
  return library.canManage ? '共享给我 · 可编辑' : '共享给我 · 仅查看'
}

export function catalogRows(data: KnowledgeLibrariesResult | null, view: CatalogView) {
  const query = view.query.trim().toLowerCase()
  // 先以当前授权为准，再取类型、权限、关键词和星标的交集。
  const matches = (l: KnowledgeLibrary) =>
    (view.category === '全部类型' || (l.category ?? defaultCategory) === view.category) &&
    [l.name, l.description].some(value => value?.toLowerCase().includes(query))
  const all = accessibleLibraries(data).filter(l => matches(l) && (view.access === '全部权限' || accessOf(l) === view.access))
  const trash = (data?.trash ?? []).filter(matches)
  const starred = all.filter(l => view.starred.includes(l.id))
  const items = view.scope === '回收站' ? trash : view.scope === '星标' ? starred : all
  items.sort((a, b) => {
    if (view.sort === '名称升序') return a.name.localeCompare(b.name, 'zh-CN', { numeric: true })
    if (view.sort === '文档数量') return (b.count ?? -1) - (a.count ?? -1)
    return (b.updated ?? '').localeCompare(a.updated ?? '')
  })
  return {
    counts: [{ name: '全部', count: all.length }, { name: '星标', count: starred.length }, { name: '回收站', count: trash.length }],
    items,
  }
}
