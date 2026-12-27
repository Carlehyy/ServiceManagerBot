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
export const noteResults = ["ok", "network", "http", "invalid_response", "unexpected"] as const
export type NoteAttempt = { result: (typeof noteResults)[number]; status?: number; ms: number }
