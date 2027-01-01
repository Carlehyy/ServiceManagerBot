// CSV 导入和服务端共用同一份发布校验。这里只定义可编辑内容，不接受 HTML 或样式。
import { z } from "zod"
import { PLATFORM_NAME } from "../branding.js"

export const DEFAULT_TEAM_NAME = PLATFORM_NAME
export const MAP_BYTES = 1024 * 1024
const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)
export const teamNameSchema = line(32)
const id = z.string().regex(/^[a-z][a-z0-9-]{1,79}$/).refine(value => value !== "admin-main" && !value.endsWith("-title"))
const label = line(80)
const description = z.string().trim().min(1).max(4000).refine(value => !/\p{Cc}/u.test(value.replace(/[\r\n]/g, "")))

function validUrl(value: string): boolean {
  if (/[\s\\]/u.test(value) || !/^(?:https?:\/\/[^/]|\/(?!\/))/i.test(value)) return false
  try {
    const url = new URL(value, "https://example.invalid")
    return !url.username && !url.password && (url.protocol === "https:" || url.protocol === "http:")
  } catch {
    return false
  }
}

export const linkSchema = z.strictObject({ label, url: line(2048).refine(validUrl) })
export const tileSchema = z.strictObject({ id, label, description, links: z.array(linkSchema).max(8), keepDetails: z.boolean() })
const moduleSchema = z.strictObject({ id, label, note: z.union([line(120), z.literal("")]), tiles: z.array(tileSchema).min(1).max(200) })
const sectionSchema = z.strictObject({ id, label, modules: z.array(moduleSchema).min(1).max(40) })
export const mapSchema = z.array(sectionSchema).min(1).max(40).superRefine((rows, ctx) => {
  const seen = new Set<string>()
  let total = 0
  const check = (item: { id: string }, path: (number | string)[]) => {
    if (seen.has(item.id)) ctx.addIssue({ code: "custom", path: [...path, "id"], message: "标识重复" })
    seen.add(item.id)
  }
  rows.forEach((row, i) => {
    check(row, [i])
    row.modules.forEach((module, j) => {
      check(module, [i, "modules", j])
      total += module.tiles.length
      module.tiles.forEach((tile, k) => check(tile, [i, "modules", j, "tiles", k]))
    })
  })
  if (total > 1000 || new TextEncoder().encode(JSON.stringify(rows)).length > MAP_BYTES) {
    ctx.addIssue({ code: "custom", message: "地图最多 1000 个条目、1 MB" })
  }
})

export type TeamMap = z.infer<typeof mapSchema>
export type TeamModule = TeamMap[number]["modules"][number]
export type TeamTile = z.infer<typeof tileSchema>
export const settingsSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  name: teamNameSchema,
  map: mapSchema.nullable(),
})
export type TeamSettings = z.infer<typeof settingsSchema>
