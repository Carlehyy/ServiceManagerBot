import type { AppCategory } from "./shared-app-categories.js"

export const APP_ICON_PRESETS = [
  "tools", "calculator", "chart", "shield", "document", "clock",
  "calendar", "tasks", "database", "code", "users", "sparkles",
] as const
export type AppIconPreset = typeof APP_ICON_PRESETS[number]
export function isAppIconPreset(value: unknown): value is AppIconPreset {
  return typeof value === "string" && APP_ICON_PRESETS.some(key => key === value)
}

export const APP_ICON_COLORS = ["orange", "red", "blue", "teal", "violet"] as const
export type AppIconColor = typeof APP_ICON_COLORS[number]
export function isAppIconColor(value: unknown): value is AppIconColor {
  return APP_ICON_COLORS.some(color => color === value)
}

export interface SharedAppBasics {
  name: string
  description: string
  category: AppCategory
  /** 未提供时保留已有颜色，null 表示跟随查看者的主题。 */
  iconColor?: AppIconColor | null
  /** 未提供则保持原值，null 恢复自动图标，图片仅在保存时传入。 */
  appIcon?: AppIconPreset | `data:image/png;base64,${string}` | null
}

export interface WebPackage {
  name: string
  description: string
  version: string
  releaseNotes: string
  html: string
  icon?: string
}
