// A catalog category describes the purpose of an app, independently of its runtime and releases.
export const APP_CATEGORIES = {
  tools: "工具", lifestyle: "生活", news: "资讯", finance: "财经",
  media: "影音", fun: "趣味", games: "游戏", ops: "运维", other: "其他",
} as const

export type AppCategory = keyof typeof APP_CATEGORIES

export function isAppCategory(value: unknown): value is AppCategory {
  return typeof value === "string" && Object.hasOwn(APP_CATEGORIES, value)
}

export function defaultAppCategory(kind: string): AppCategory {
  return kind === "aihot" ? "news" : "tools"
}
