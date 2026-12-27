import type { KnowledgeLibrariesResult, KnowledgeLibrary } from './memberApi'

export const initialCatalog = {
  scope: '全部', query: '', sort: '最近更新', starred: [] as string[],
}
export type CatalogView = typeof initialCatalog

export function accessibleLibraries(data: KnowledgeLibrariesResult | null) {
  if (!data) return []
  const owned = data.owned ?? (data.private.state === 'ready' && data.private.library ? [data.private.library] : [])
  return [...owned, ...data.shared]
}

export function catalogGroups(data: KnowledgeLibrariesResult | null, view: CatalogView) {
  const all = accessibleLibraries(data)
  // 星标只用于筛选，库的可见性始终以当前授权列表为准。
  const scopes: Record<string, KnowledgeLibrary[]> = {
    全部: all,
    星标: all.filter(l => view.starred.includes(l.id)),
    个人: all.filter(l => l.kind === 'private'),
    共享: all.filter(l => l.kind === 'shared'),
  }
  const query = view.query.trim().toLowerCase()
  const items = (scopes[view.scope] ?? []).filter(l =>
    [l.name, l.description].some(value => value?.toLowerCase().includes(query)))
  items.sort((a, b) => {
    if (view.sort === '名称升序') return a.name.localeCompare(b.name, 'zh-CN', { numeric: true })
    if (view.sort === '文档数量') return (b.count ?? -1) - (a.count ?? -1)
    return (b.updated ?? '').localeCompare(a.updated ?? '')
  })
  const sections: Record<string, KnowledgeLibrary[]> = {
    我创建的: items.filter(l => l.kind === 'private'),
    '共享给我 · 可编辑': items.filter(l => l.kind === 'shared' && l.canManage),
    '共享给我 · 仅查看': items.filter(l => l.kind === 'shared' && !l.canManage),
  }
  return {
    counts: Object.entries(scopes).map(([name, list]) => ({ name, count: list.length })),
    sections: Object.entries(sections).filter(([, list]) => list.length),
  }
}
