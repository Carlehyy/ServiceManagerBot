import { api, ApiError } from '@/lib/api'

export type SharedAppFieldType = 'text' | 'number' | 'date' | 'select'
export type SharedAppKind = 'form' | 'aihot'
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
  name: string
  description: string
  fields: SharedAppField[]
  published: boolean
  revision: number
  ownedByMe: boolean
  owner: { displayName: string }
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

export async function listSharedApps(): Promise<SharedApp[]> {
  const result = await api<{ apps: SharedApp[] }>('GET', ROOT)
  return result.apps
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
