import type { MemberAvatarRef } from '../../../../../smbot/src/admin/profile-avatar-contract'
import type { AppIconColor, AppIconPreset, WebPackage, SharedAppBasics } from '../../../../../smbot/src/admin/shared-web-contract'
import type { AppCategory } from '../../../../../smbot/src/admin/shared-app-categories'
import { api, ApiError } from '@/lib/api'
import { appCategory } from './sharedAppsFlow'

export type SharedAppFieldType = 'text' | 'number' | 'date' | 'select'
export type SharedAppKind = 'form' | 'aihot' | 'web'
export interface SharedAppField {
  id: string
  label: string
  type: SharedAppFieldType
  required: boolean
  options?: string[]
}
export interface SharedApp {
  id: string
  kind: SharedAppKind
  iconColor?: AppIconColor
  appIcon?: AppIconPreset | 'custom'
  category?: AppCategory
  name: string
  description: string
  fields: SharedAppField[]
  published: boolean
  revision: number
  ownedByMe: boolean
  owner: { displayName: string; avatarRef?: MemberAvatarRef }
  web?: null | { id: string; version: string; draftId?: string; hasIcon: boolean }
  hasMyRecord: boolean
  createdAt: number
  updatedAt: number
}
export interface SharedAppRecord {
  id: string
  appId: string
  mine: boolean
  values: Record<string, string>
  fields: SharedAppField[]
  createdAt: number
}

const ROOT = '/api/admin/shared-apps'
const encode = (value: string) => encodeURIComponent(value)

export function listSharedApps() {
  return api<{ apps: SharedApp[]; canRestore: boolean }>('GET', ROOT)
}

export async function createSharedApp(input: Pick<SharedApp, 'kind' | 'name' | 'description' | 'fields'>): Promise<SharedApp> {
  const result = await api<{ app: SharedApp }>('POST', ROOT, input)
  return result.app
}

export async function updateSharedApp(app: SharedApp): Promise<SharedApp> {
  const result = await api<{ app: SharedApp }>('PUT', `${ROOT}/${encode(app.id)}`, {
    revision: app.revision, name: app.name, description: app.description, fields: app.fields,
  })
  return result.app
}

export type { SharedAppBasics }

export async function saveAppBasics(app: SharedApp | null, input: SharedAppBasics) {
  const result = app
    ? await api<{ app: SharedApp }>('PUT', `${ROOT}/${encode(app.id)}`, { ...input, revision: app.revision })
    : await api<{ app: SharedApp }>('POST', `${ROOT}/web`, input)
  return result.app
}

export async function setSharedAppPublished(app: SharedApp, published: boolean): Promise<SharedApp> {
  const result = await api<{ app: SharedApp }>('POST', `${ROOT}/${encode(app.id)}/publish`, { revision: app.revision, published })
  return result.app
}

export async function listSharedAppRecords(id: string, offset = 0, limit = 20): Promise<{ records: SharedAppRecord[]; total: number }> {
  return api('GET', `${ROOT}/${encode(id)}/records?offset=${offset}&limit=${limit}`)
}

export async function submitSharedAppRecord(app: SharedApp, values: Record<string, string>): Promise<SharedAppRecord> {
  const result = await api<{ record: SharedAppRecord }>('POST', `${ROOT}/${encode(app.id)}/records`, { revision: app.revision, values })
  return result.record
}

export async function updateSharedAppRecord(appId: string, recordId: string, values: Record<string, string>): Promise<SharedAppRecord> {
  const result = await api<{ record: SharedAppRecord }>('PUT', `${ROOT}/${encode(appId)}/records/${encode(recordId)}`, { values })
  return result.record
}

export async function deleteSharedAppRecord(appId: string, recordId: string): Promise<void> {
  await api('DELETE', `${ROOT}/${encode(appId)}/records/${encode(recordId)}`)
}

/** 断网与 5xx 使用当前操作的中文兜底；4xx 保留服务端给出的可处理提示。 */
export function sharedAppsErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof TypeError || (error instanceof ApiError && error.status >= 500)) return fallback
  if (error instanceof Error && error.message.trim()) return error.message
  return fallback
}

export interface WebVersion {
  id: string
  name: string
  version: string
  state: 'draft' | 'current' | 'history'
  releaseNotes: string
  createdAt: number
}
export interface WebUpload {
  format: 'html' | 'zip'
  data: string
  name?: string
  description?: string
  version?: string
  releaseNotes?: string
}

export const appIconUrl = (app: SharedApp, fromPackage = false) =>
  `${ROOT}/${encode(app.id)}/icon?v=${app.revision}${fromPackage ? '&source=package' : ''}`

export function webAppVersions(id: string) {
  return api<{ app: SharedApp; versions: WebVersion[] }>('GET', `${ROOT}/${encode(id)}/versions`)
}

// 创建和暂存由同一个请求完成。不能把原应用 ID 或提交记录带到网页版本接口。
export async function createWebDraft(source: SharedApp, pkg: WebUpload) {
  if (!source.ownedByMe || source.kind === 'web') throw new Error('请选择本人创建的表单或资讯应用')
  const result = await api<{ app: SharedApp }>('POST', `${ROOT}/web`, { ...pkg, category: appCategory(source) })
  return result.app
}

export async function uploadWebApp(app: SharedApp, pkg: WebUpload) {
  const result = await api<{ app: SharedApp }>('POST', `${ROOT}/${encode(app.id)}/versions`, { type: 'upload', revision: app.revision, pkg })
  return result.app
}

export function downloadWebPackage(id: string, versionId: string) {
  return api<WebPackage>(
    'GET', `${ROOT}/${encode(id)}/download?versionId=${encode(versionId)}`)
}

export async function changeWebVersion(app: SharedApp, versionId: string, type: 'activate' | 'remove') {
  const result = await api<{ app: SharedApp }>('POST', `${ROOT}/${encode(app.id)}/versions`, { type, revision: app.revision, versionId })
  return result.app
}

export function webAppPage(id: string, draft: string | null, signal: AbortSignal) {
  return api<{ id: string; html: string; name: string }>('GET', `${ROOT}/${encode(id)}/page${draft ? '?draft=' + encode(draft) : ''}`, undefined, { signal })
}

export async function checkSharedApp(id: string, signal: AbortSignal) {
  const result = await api<{ app: SharedApp }>('GET', `${ROOT}/${encode(id)}`, undefined, { signal })
  return result.app
}

export type TrashedApp = Pick<SharedApp, 'id' | 'name' | 'kind' | 'revision'> & { expiresAt: number }

export async function listTrashedApps() {
  const result = await api<{ items: TrashedApp[] }>('GET', `${ROOT}/trash`)
  return result.items
}

export async function deleteSharedApp(app: Pick<SharedApp, 'id' | 'revision'>) {
  await api('DELETE', `${ROOT}/${encode(app.id)}`, { revision: app.revision, permanent: true })
}

export async function changeAppTrash(app: Pick<SharedApp, 'id' | 'revision'>, action: 'restore' | 'purge') {
  await api('POST', `${ROOT}/${encode(app.id)}/trash`, { action, revision: app.revision })
}
