/** /api/admin/config 视图类型（原 ConfigPage 内定义，拆分后由用户配置与系统配置共用） */

export type FieldMeta = { layer: string; hotReload: boolean; description: string; type?: string }

export type Cfg = {
  note: string
  fields: Record<string, FieldMeta>
  values: Record<string, any>
  files?: { localPresent?: boolean; secretsPresent?: boolean }
}
