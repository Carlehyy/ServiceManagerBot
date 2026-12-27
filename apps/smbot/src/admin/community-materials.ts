/** 公开资料目录和管理页共用的契约。不包含账户 ID、草稿和收藏人。 */
export const coverNames = [
  "效率工具", "事件响应", "知识管理", "客户沟通",
  "跨越桥梁", "数据中心", "火箭升空", "团队协作",
  "方向罗盘", "纸飞机", "极光营地", "精密齿轮",
  "扬帆远航", "灯下阅读", "拼图协作", "高速列车",
] as const

export const isCoverIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value < coverNames.length

export interface Material {
  postId: string
  title: string
  author: string
  file: { id: string; name: string; size: number }
  downloads: number
  saves: number
  saved?: boolean
  unavailable?: boolean
  pinned: boolean
  featured: boolean
  revision: number
}
export type MaterialSort = "recommended" | "downloads" | "latest"
export type MaterialFilter = "all" | "featured" | "pinned"
