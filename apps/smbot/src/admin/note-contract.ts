/** 模板决定初始内容和编辑器，场景分类仅用于检索。 */
export const noteKinds = {
  "blank-doc": "doc",
  "meeting-notes": "doc",
  "product-brief": "doc",
  "research-synthesis": "doc",
  "retro-summary": "doc",
  "blank-board": "board",
  brainstorm: "board",
  "mind-map": "board",
  "workshop-agenda": "board",
  retrospective: "board",
  kanban: "board",
  "user-journey": "board",
  flowchart: "board",
  "product-roadmap": "board",
} as const

export type TemplateId = keyof typeof noteKinds
export type NoteKind = (typeof noteKinds)[TemplateId]

export interface ShapePreview {
  type: string
  x: number
  y: number
  width: number
  height: number
  angle?: number
  backgroundColor?: string
  strokeColor?: string
  points?: readonly (readonly number[])[]
}

export interface NoteRow {
  id: string
  title: string
  revision: number
  description: string
  template: TemplateId
  updated: number
  excerpt: string
  preview: ShapePreview[]
}

export const noteOperations = ["catalog", "archive", "detail", "save", "metadata", "delete"] as const
export type NoteOperation = (typeof noteOperations)[number]
export const noteResults = ["ok", "network", "http", "invalid_response", "unexpected", "timeout"] as const
export type NoteAttempt = { result: (typeof noteResults)[number]; status?: number; ms: number }

/** 个人笔记扩展的正文块。表格只保存单元格内容，目录每次由标题计算。 */
export type NoteTask<B> = { type: "taskItem"; attrs: { checked: boolean }; content: B[] }
export type NoteCell<B> = { type: "tableCell" | "tableHeader"; content: B[] }
export type NoteRowBlock<B> = { type: "tableRow"; content: NoteCell<B>[] }
export interface NoteTable<B> {
  type: "table"
  content: NoteRowBlock<B>[]
}
export interface NoteTaskList<B> {
  type: "taskList"
  content: NoteTask<B>[]
}
export type NoteContents = { type: "noteContents" }

/** 仅允许固定的笔记展示属性。左对齐为默认值，不写入正文。 */
export const highlights = ["yellow", "green", "blue", "pink", "violet"] as const
export type NoteColor = (typeof highlights)[number]
export type NoteAlign = "center" | "right" | "justify"

export function noteColor(value: unknown): NoteColor | undefined {
  return highlights.find(color => color === value)
}

export function noteAlign(value: unknown): NoteAlign | undefined {
  return value === "center" || value === "right" || value === "justify" ? value : undefined
}
