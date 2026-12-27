/**
 * 「优秀实践」标签下的页内地址：标签 id 后面的子路径决定显示哪个视图。
 *
 * - #best-practices                       列表（所有人的已发布帖子）
 * - #best-practices/mine                  我的帖子（草稿、已发布、已下线）
 * - #best-practices/saved[/materials]   收藏的案例 / 资料
 * - #best-practices/materials            实用资料
 * - #best-practices/new                   写帖子
 * - #best-practices/post/<帖子 ID>        阅读页
 * - #best-practices/post/<帖子 ID>/edit   编辑
 *
 * 这些地址可以刷新、分享，前进后退照常可用（由壳层的 history 路由保证）。
 * 不以标签 id 开头的锚点返回 null，表示与本标签无关。
 */
export const BEST_PRACTICES_TAB = 'best-practices'

const POST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const TAB_PREFIX = `${BEST_PRACTICES_TAB}/`

export type BestPracticesRoute =
  | { view: 'list' }
  | { view: 'mine' }
  | { view: 'saved' | 'savedFiles' | 'weekly' | 'materials' }
  | { view: 'new' }
  | { view: 'post', id: string }
  | { view: 'edit', id: string }

/** 从锚点解析视图；标签下的其它地址（含写错的帖子 ID）回落到列表。 */
export function parseBestPracticesRoute(hash: string): BestPracticesRoute | null {
  const value = hash.replace(/^#/, '')
  if (value === BEST_PRACTICES_TAB) return { view: 'list' }
  if (!value.startsWith(TAB_PREFIX)) return null
  const rest = value.slice(TAB_PREFIX.length)
  if (rest === '') return { view: 'list' }
  if (rest === 'saved/materials') return { view: 'savedFiles' }
  if (rest === 'saved' || rest === 'weekly' || rest === 'materials') return { view: rest }
  if (rest === 'mine') return { view: 'mine' }
  if (rest === 'new') return { view: 'new' }
  const parts = rest.split('/')
  if (parts.length === 2 && parts[0] === 'post' && POST_ID.test(parts[1] ?? '')) return { view: 'post', id: parts[1]! }
  if (parts.length === 3 && parts[0] === 'post' && POST_ID.test(parts[1] ?? '') && parts[2] === 'edit') return { view: 'edit', id: parts[1]! }
  return { view: 'list' }
}

/** 视图对应的锚点（带 #）。 */
export function bestPracticesHash(route: BestPracticesRoute): string {
  switch (route.view) {
    case 'list': return `#${BEST_PRACTICES_TAB}`
    case 'weekly': case 'materials': case 'saved': return '#' + TAB_PREFIX + route.view
    case 'savedFiles': return '#' + TAB_PREFIX + 'saved/materials'
    case 'mine': return `#${TAB_PREFIX}mine`
    case 'new': return `#${TAB_PREFIX}new`
    case 'post': return `#${TAB_PREFIX}post/${route.id}`
    case 'edit': return `#${TAB_PREFIX}post/${route.id}/edit`
  }
}

export const LIST_HASH = bestPracticesHash({ view: 'list' })
export const MINE_HASH = bestPracticesHash({ view: 'mine' })
export const NEW_POST_HASH = bestPracticesHash({ view: 'new' })

export function postHash(id: string): string {
  return `#${TAB_PREFIX}post/${id}`
}

export function editPostHash(id: string): string {
  return `#${TAB_PREFIX}post/${id}/edit`
}

export function isPostId(value: unknown): value is string {
  return typeof value === 'string' && POST_ID.test(value)
}
