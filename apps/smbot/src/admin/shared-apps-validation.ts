import { isAppCategory } from "./shared-app-categories.js"
import { isAppIconColor, isAppIconPreset, type SharedAppBasics } from "./shared-web-contract.js"
import type { SharedApp } from "./shared-apps-store.js"

export type SharedAppFieldType = "text" | "number" | "date" | "select"
export type SharedAppKind = "form" | "aihot" | "web"
export interface SharedAppField {
  id: string
  label: string
  type: SharedAppFieldType
  required: boolean
  options?: string[]
}

export const SHARED_APP_NAME_MAX = 60
export const SHARED_APP_DESCRIPTION_MAX = 300
export const SHARED_APP_FIELD_MAX = 12
export const SHARED_APP_OPTION_MAX = 20
export const SHARED_APP_FIELD_TEXT_MAX = 60
export const SHARED_APP_RECORD_TEXT_MAX = 300
export const SHARED_APP_SCHEMA_MAX_BYTES = 64 * 1024
export const SHARED_APP_RECORD_VALUES_MAX_BYTES = 8 * 1024
export const SHARED_APP_RECORD_PAGE_MAX = 50
export const SHARED_APP_MAX_COUNT = 1000
export const SHARED_APP_RECORD_MAX_COUNT = 20_000

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const FIELD_TYPES: readonly SharedAppFieldType[] = ["text", "number", "date", "select"]
const APP_KINDS: readonly SharedAppKind[] = ["form", "aihot", "web"]
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/
const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function positiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key)) && keys.every(key => Object.hasOwn(value, key))
}

function validText(value: unknown, max: number, allowEmpty = false): value is string {
  return typeof value === "string" && (allowEmpty || value.trim().length > 0)
    && Array.from(value).length <= max && !CONTROL_RE.test(value)
}

function validFieldId(value: unknown): value is string {
  return typeof value === "string" && ID_RE.test(value)
}

function normalizedOptions(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 2 || value.length > SHARED_APP_OPTION_MAX) return null
  const options = value.map(item => typeof item === "string" ? item.trim() : "")
  if (!options.every(option => validText(option, SHARED_APP_FIELD_TEXT_MAX))) return null
  if (new Set(options).size !== options.length) return null
  return options
}

export function normalizeSharedAppKind(value: unknown): SharedAppKind | null {
  return typeof value === "string" && APP_KINDS.includes(value as SharedAppKind) ? value as SharedAppKind : null
}

/** 解析、校验并规范化应用字段；持久化和入站请求共用这套规则。 */
export function normalizeSharedAppFields(value: unknown, kind: SharedAppKind = "form"): SharedAppField[] | null {
  const normalizedKind = normalizeSharedAppKind(kind)
  if (!normalizedKind) return null
  if (normalizedKind !== "form") return Array.isArray(value) && value.length === 0 ? [] : null
  if (!Array.isArray(value) || value.length < 1 || value.length > SHARED_APP_FIELD_MAX) return null
  const ids = new Set<string>()
  const fields: SharedAppField[] = []
  for (const raw of value) {
    if (!isObject(raw) || !validFieldId(raw.id) || ids.has(raw.id)
      || !validText(raw.label, SHARED_APP_FIELD_TEXT_MAX) || typeof raw.required !== "boolean"
      || typeof raw.type !== "string" || !FIELD_TYPES.includes(raw.type as SharedAppFieldType)) return null
    const field: SharedAppField = {
      id: raw.id,
      label: raw.label.trim(),
      type: raw.type as SharedAppFieldType,
      required: raw.required,
    }
    ids.add(field.id)
    if (field.type === "select") {
      if (!exactKeys(raw, ["id", "label", "type", "required", "options"])) return null
      const options = normalizedOptions(raw.options)
      if (!options) return null
      field.options = options
    } else if (!exactKeys(raw, ["id", "label", "type", "required"])) {
      return null
    }
    fields.push(field)
  }
  return Buffer.byteLength(JSON.stringify(fields), "utf8") <= SHARED_APP_SCHEMA_MAX_BYTES ? fields : null
}

export function validateSharedAppFields(value: unknown): value is SharedAppField[] {
  return normalizeSharedAppFields(value) !== null
}

/** 创建时允许 kind（缺省为表单，兼容旧客户端）；编辑时传入 existingKind，应用类型创建后不可更改。 */
export function normalizeAppBasics(value: unknown): SharedAppBasics | null {
  if (!isObject(value)) return null
  const keys = ["name", "description", "category"]
  if (Object.hasOwn(value, "appIcon")) keys.push("appIcon")
  if (Object.hasOwn(value, "iconColor")) keys.push("iconColor")
  if (!exactKeys(value, keys)
    || !isAppCategory(value.category) || !validText(value.name, SHARED_APP_NAME_MAX)
    || !validText(value.description, SHARED_APP_DESCRIPTION_MAX, true)
    || /[\ud800-\udfff]/u.test(value.name + "\n" + value.description)) return null
  const basics: SharedAppBasics = { name: value.name.trim(), description: value.description.trim(), category: value.category }
  if (Object.hasOwn(value, "iconColor")) {
    if (value.iconColor !== null && !isAppIconColor(value.iconColor)) return null
    basics.iconColor = value.iconColor
  }
  if (Object.hasOwn(value, "appIcon")) {
    const icon = value.appIcon
    if (icon === null || isAppIconPreset(icon)) basics.appIcon = icon
    else if (typeof icon === "string" && icon.startsWith("data:image/png;base64,")) {
      // 保存时由 decodeWebIcon 校验完整文件。
      basics.appIcon = icon as `data:image/png;base64,${string}`
    } else return null
  }
  return basics
}

export function normalizeSharedAppInput(
  value: unknown,
  existingKind?: SharedAppKind,
): { kind: SharedAppKind; name: string; description: string; fields: SharedAppField[] } | null {
  if (!isObject(value)) return null
  const keys = existingKind === undefined
    ? (Object.hasOwn(value, "kind") ? ["kind", "name", "description", "fields"] : ["name", "description", "fields"])
    : ["name", "description", "fields"]
  if (!exactKeys(value, keys)) return null
  const kind = existingKind === undefined
    ? (Object.hasOwn(value, "kind") ? normalizeSharedAppKind(value.kind) : "form")
    : normalizeSharedAppKind(existingKind)
  if (!kind || kind === "web") return null
  if (!validText(value.name, SHARED_APP_NAME_MAX) || !validText(value.description, SHARED_APP_DESCRIPTION_MAX, true)) return null
  const fields = normalizeSharedAppFields(value.fields, kind)
  if (!fields) return null
  return { kind, name: value.name.trim(), description: value.description.trim(), fields }
}

function validDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

/** 校验一条记录；required 只对入站提交强制，读取快照时也可设为 false 以兼容历史可选字段。 */
export function normalizeSharedAppRecordValues(
  app: Pick<SharedApp, "fields">,
  value: unknown,
  requireRequired = true,
): Record<string, string> | null {
  if (!isObject(value)) return null
  const fieldIds = new Set(app.fields.map(field => field.id))
  if (Object.keys(value).some(key => !fieldIds.has(key))) return null
  const values: Record<string, string> = {}
  for (const field of app.fields) {
    const raw = value[field.id]
    if (raw === undefined || raw === "") {
      if (requireRequired && field.required) return null
      continue
    }
    if (!validText(raw, SHARED_APP_RECORD_TEXT_MAX)) return null
    const text = raw.trim()
    if (!text) {
      if (requireRequired && field.required) return null
      continue
    }
    if (field.type === "number" && (!DECIMAL_RE.test(text) || !Number.isFinite(Number(text)))) return null
    if (field.type === "date" && !validDate(text)) return null
    if (field.type === "select" && !field.options?.includes(text)) return null
    values[field.id] = text
  }
  return Buffer.byteLength(JSON.stringify(values), "utf8") <= SHARED_APP_RECORD_VALUES_MAX_BYTES ? values : null
}

export function validateStoredSharedApp(app: unknown): app is SharedApp {
  if (!isObject(app)) return false
  const ownerId = app.ownerId
  const revision = app.revision
  const kind = normalizeSharedAppKind(app.kind)
  if (!kind || typeof app.id !== "string" || !UUID_RE.test(app.id)
    || !positiveSafeInteger(ownerId)
    || !validText(app.name, SHARED_APP_NAME_MAX) || !validText(app.description, SHARED_APP_DESCRIPTION_MAX, true)
    || typeof app.published !== "boolean" || !positiveSafeInteger(revision)
    || typeof app.createdAt !== "number" || !Number.isFinite(app.createdAt)
    || typeof app.updatedAt !== "number" || !Number.isFinite(app.updatedAt)) return false
  return normalizeSharedAppFields(app.fields, kind) !== null
}

export function validateStoredSharedAppRecord(record: unknown): record is {
  id: string
  appId: string
  ownerId: number
  values: Record<string, string>
  fields: SharedAppField[]
  createdAt: number
} {
  if (!isObject(record)) return false
  const ownerId = record.ownerId
  if (typeof record.id !== "string" || !UUID_RE.test(record.id)
    || typeof record.appId !== "string" || !UUID_RE.test(record.appId)
    || !positiveSafeInteger(ownerId)
    || typeof record.createdAt !== "number" || !Number.isFinite(record.createdAt)) return false
  const fields = normalizeSharedAppFields(record.fields)
  if (!fields) return false
  return normalizeSharedAppRecordValues({ fields }, record.values, true) !== null
}
