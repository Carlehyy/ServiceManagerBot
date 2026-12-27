// Platform metadata only. WeKnora workspaces and grants are independent of this classification.
export const libraryCategories = ["专业知识", "制度规范", "操作流程", "实践案例", "通用资料"] as const
export type LibraryCategory = typeof libraryCategories[number]
export const defaultCategory: LibraryCategory = "通用资料"

export function isLibraryCategory(value: unknown): value is LibraryCategory {
  return libraryCategories.some(category => category === value)
}
