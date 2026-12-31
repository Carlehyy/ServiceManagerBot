// All paths are member-relative. An empty path denotes the root.
export type FolderEntry = {
  path: string
  directory: boolean
  size: number
  version: string
  modified: number // milliseconds
}
export type FolderChange =
  | { op: "mkdir"; path: string }
  | { op: "create"; path: string; data: Buffer }
  | { op: "edit"; path: string; version: string; data: Buffer }
  | { op: "move" | "copy"; path: string; version: string; destination: string }
  | { op: "trash" | "restore"; path: string; version: string }
export type FolderResult = { entry: FolderEntry; conflict?: boolean }
export type FolderTarget = { path: string; version: string }
export type FolderCall =
  | { op: "list"; path: string; offset?: number; search?: string }
  | { op: "versions"; path: string; offset?: number }
  | { op: "bin"; offset?: number }
  | { op: "read"; path: string; version: string }
  | ({ requestId: string } & (
      | { op: "mkdir"; path: string }
      | { op: "create"; path: string; text: string }
      | { op: "upload"; path: string; data: string } // raw base64
      | { op: "saveAs"; path: string; source: "file" | "media" | "artifact"; id: string } // name for file
      | { op: "edit"; path: string; version: string; text: string }
      | { op: "revert"; path: string; version: string; previous: string }
      | { op: "move" | "copy"; path: string; version: string; destination: string }
      | { op: "trash" | "restore"; path: string; version: string }
    ))
export type FolderResponse = {
  entries?: FolderEntry[]
  more?: boolean
  entry?: FolderEntry
  conflict?: boolean
  text?: string
}
