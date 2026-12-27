import { accessibleLibraries, initialCatalog, type CatalogView } from './catalogFlow'
import {
  KnowledgeApiError, saveCatalogPreferences,
  type CatalogPreferences, type KnowledgeLibrariesResult,
} from './memberApi'

function differs(view: CatalogView, base: CatalogPreferences) {
  return view.query !== base.query || view.sort !== base.sort || view.starred.length !== base.starred.length
    || view.starred.some(id => !base.starred.includes(id))
}

// 只把本窗口改过的字段和星标叠到新版本，保留另一个窗口修改的其余内容。
function mergeEdits(view: CatalogView, base: CatalogPreferences | CatalogView, latest: CatalogPreferences): CatalogView {
  const starred = new Set(latest.starred)
  for (const id of base.starred) if (!view.starred.includes(id)) starred.delete(id)
  for (const id of view.starred) if (!base.starred.includes(id)) starred.add(id)
  return {
    scope: view.scope,
    query: view.query === base.query ? latest.query : view.query,
    sort: view.sort === base.sort ? latest.sort : view.sort,
    starred: [...starred],
  }
}

/** 每个页面一条写入队列。输入合并保存，星标、排序和清空立即提交。 */
export class CatalogSession {
  private base: CatalogPreferences | null = null
  private view = initialCatalog
  private timer?: ReturnType<typeof setTimeout>
  private saving = false
  private resolvingConflict = false
  private generation = 0

  constructor(
    private publish: (view: CatalogView) => void,
    private issue: (message: string) => void,
    private reload: () => void,
  ) {}

  restore(data: KnowledgeLibrariesResult) {
    const latest = data.preferences
    if (!latest) {
      this.issue('暂时无法读取目录偏好，当前更改仅在本页有效')
      return
    }
    if (this.base && this.base.accountId !== latest.accountId) this.reset()
    if (this.base && latest.revision < this.base.revision) return
    const allowed = new Set(accessibleLibraries(data).map(row => row.id))
    if (!this.saving) {
      this.view = mergeEdits(this.view, this.base ?? initialCatalog, latest)
      this.base = latest
    }
    this.view = { ...this.view, starred: this.view.starred.filter(id => allowed.has(id)) }
    this.publish(this.view)
    if (this.saving) return
    if (!differs(this.view, latest)) {
      this.resolvingConflict = false
      this.issue('')
    } else if (!this.timer) void this.flush()
  }

  update(next: CatalogView) {
    const typing = next.query !== this.view.query && next.query !== ''
    const scopeOnly = next.query === this.view.query && next.sort === this.view.sort && next.starred === this.view.starred
    this.view = next
    this.publish(next)
    if (scopeOnly) return
    this.resolvingConflict = false
    clearTimeout(this.timer)
    if (typing) this.timer = setTimeout(() => void this.flush(), 320)
    else void this.flush()
  }

  async flush() {
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.base || this.saving) return
    if (!differs(this.view, this.base)) {
      this.issue('')
      return
    }
    const generation = this.generation
    const { query, sort, starred } = this.view
    this.saving = true
    try {
      const saved = await saveCatalogPreferences({ ...this.base, query, sort, starred })
      if (generation !== this.generation) return
      this.base = saved
      this.resolvingConflict = false
      this.issue('')
    } catch (error) {
      if (generation !== this.generation) return
      this.saving = false
      // 复用有代次保护的列表请求，及时移除被撤权的行。重读后最多自动合并重试一次。
      if (!this.resolvingConflict && error instanceof KnowledgeApiError && [409, 404].includes(error.status)) {
        this.resolvingConflict = true
        this.reload()
        return
      }
      this.resolvingConflict = false
      this.issue('目录偏好未保存，请重试')
      return
    }
    this.saving = false
    if (!this.timer && differs(this.view, this.base)) await this.flush()
  }

  reset() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.generation++
    this.resolvingConflict = false
    this.saving = false
    this.base = null
    this.view = initialCatalog
  }
}
