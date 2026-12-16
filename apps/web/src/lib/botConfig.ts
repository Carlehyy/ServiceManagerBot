/** /api/admin/config 视图类型（系统配置页下线后已无页面引用；接口仍在，类型先保留） */

export type FieldMeta = { layer: string; hotReload: boolean; description: string; type?: string }

export type Cfg = {
  note: string
  fields: Record<string, FieldMeta>
  values: Record<string, any>
  files?: { localPresent?: boolean; secretsPresent?: boolean }
}
