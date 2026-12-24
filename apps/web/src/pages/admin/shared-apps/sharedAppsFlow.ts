import { APP_CATEGORIES, defaultAppCategory } from '../../../../../smbot/src/admin/shared-app-categories'
import type { SharedApp, SharedAppField, SharedAppKind, SharedAppRecord } from './sharedAppsApi'

export const FIELD_TYPE_LABELS = {
  text: '短文本', number: '数字', date: '日期', select: '单选',
} as const

export const SHARED_APP_KIND_LABELS = {
  web: '网页应用', form: '表单 / 清单', aihot: 'AI Hot 热点资讯',
} as const satisfies Record<SharedAppKind, string>

export function sharedAppKindLabel(kind: SharedAppKind): string {
  return SHARED_APP_KIND_LABELS[kind] ?? SHARED_APP_KIND_LABELS.form
}

export function sharedAppOpenLabel(): string {
  return '进入应用'
}

/** 卡片与详情页展示共享人；未开启共享的个人应用显示创建者。 */
export function sharedAppOwnerLabel(app: Pick<SharedApp, 'published' | 'owner'>): string {
  const name = app.owner.displayName.trim() || '平台成员'
  return app.published ? `共享人：${name}` : `创建者：${name}`
}

export const SHARED_APP_QUERY_KEY = 'app'

export function sharedAppIdFromSearch(search: string): string | null {
  const id = new URLSearchParams(search).get(SHARED_APP_QUERY_KEY)?.trim()
  return id || null
}

export function sharedAppSearch(search: string, appId: string | null): string {
  const params = new URLSearchParams(search)
  if (appId) params.set(SHARED_APP_QUERY_KEY, appId)
  else params.delete(SHARED_APP_QUERY_KEY)
  const query = params.toString()
  return query ? `?${query}` : ''
}

export type SharedAppHistoryMode = 'push' | 'replace'

export function sharedAppHistoryState(state: unknown, appId: string | null, mode: SharedAppHistoryMode): unknown {
  const base = state && typeof state === 'object' ? state as Record<string, unknown> : null
  if (appId === null) {
    if (!base || !Object.hasOwn(base, 'sharedAppDetail')) return state
    const next = { ...base }
    delete next.sharedAppDetail
    return next
  }
  if (mode === 'push') return { ...(base ?? {}), sharedAppDetail: true }
  return state
}

export function emptyRecordValues(fields: readonly SharedAppField[]): Record<string, string> {
  return Object.fromEntries(fields.map(field => [field.id, '']))
}

export function displayedRecordValue(record: SharedAppRecord, fieldId: string): string {
  return record.values[fieldId] ?? '—'
}

export function visibleSharedApps(apps: readonly SharedApp[], mine: boolean): SharedApp[] {
  return apps.filter(app => mine ? app.ownedByMe : app.published)
}

export function appCategory(app: SharedApp) {
  return app.category ?? defaultAppCategory(app.kind)
}

export function filterCatalog(apps: readonly SharedApp[], query: string, category: string) {
  const term = query.trim().toLowerCase()
  return apps.filter(app => {
    const group = appCategory(app)
    return (category === 'all' || group === category)
      && [app.name, app.description, app.owner.displayName, APP_CATEGORIES[group], sharedAppKindLabel(app.kind)]
        .some(value => value.toLowerCase().includes(term))
  })
}

export function sortSharedApps(apps: readonly SharedApp[]): SharedApp[] {
  return [...apps].sort((left, right) => right.updatedAt - left.updatedAt || left.name.localeCompare(right.name, 'zh-CN'))
}

export function sharedAppStatusLabel(app: Pick<SharedApp, 'published' | 'ownedByMe'>): string {
  if (app.published) return '已共享'
  return app.ownedByMe ? '私人' : '已关闭共享'
}

export function formatSharedAppTime(seconds: number): string {
  const date = new Date(seconds * 1000)
  if (!Number.isFinite(date.getTime())) return '—'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function isValidRecordInput(fields: readonly SharedAppField[], values: Record<string, string>): boolean {
  return fields.every(field => !field.required || Boolean(values[field.id]?.trim()))
}

/** 已共享应用所有成员可新增记录；私人应用仅创建者可新增；关闭共享后历史贡献者只在修改本人记录时展开表单。 */
export function showsRecordForm(published: boolean, ownedByMe: boolean, editingRecord: boolean): boolean {
  return published || ownedByMe || editingRecord
}

export function newFormField(app: SharedApp, current: readonly SharedAppField[]): SharedAppField {
  const taken = new Set([...app.fields, ...current].map(field => field.id))
  const prefix = `field_${app.revision}_`
  let i = 1
  while (taken.has(prefix + i)) i++
  return { id: prefix + i, label: '', type: 'text', required: true }
}

// Older options can contain delimiters. Only split the text when the author changed it.
export function formFieldOptions(original: string[] | undefined, text: string) {
  return original && original.join('、') === text ? { options: original, error: '' } : parseOptions(text)
}

export function parseOptions(text: string) {
  const options = text.split(/[、,，]/).map(value => value.trim()).filter(Boolean)
  let error = ''
  if (options.length < 2 || options.length > 20) error = '请填写 2 至 20 个选项'
  else if (new Set(options).size !== options.length) error = '选项不能重复'
  else if (options.some(value => Array.from(value).length > 60)) error = '每个选项最多 60 个字符'
  return { options, error }
}
