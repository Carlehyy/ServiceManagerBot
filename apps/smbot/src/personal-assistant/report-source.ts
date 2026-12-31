import { createHash } from "node:crypto"
import { join } from "node:path"
import { z } from "zod"
import { ModelStorage } from "../model-config/storage.js"
import { fileName, type Edition } from "./artifacts.js"
import { lookup } from "./conversations.js"
import type { History } from "./history.js"
import type { ReplyReferences } from "./references.js"
import type { Workspace } from "./workspace.js"

// Optional, independent of the strict workspace, history and edition formats.
// A name alone is never enough to reopen a working file after replacement.
const entry = z.strictObject({
  id: z.uuid(), pages: z.int().min(0).max(1024),
  file: z.strictObject({ name: fileName, digest: z.string().length(64), edition: z.uuid().optional() }).optional(),
})
const catalog = z.strictObject({ owner: z.string().optional(), items: z.array(entry).max(512) })
type Input = z.infer<typeof entry>
const digest = (text: string) => createHash("sha256").update(text).digest("hex")

export class ReportInputs {
  private storage: ModelStorage
  constructor(root: string, private member: number) {
    this.storage = new ModelStorage(join(root, "report-inputs"))
  }

  private load(doc: Workspace) {
    const raw = this.storage.read(this.member)
    if (!raw) return []
    const data = catalog.parse(raw)
    if (data.owner !== doc.owner) throw Error("owner changed")
    return data.items
  }

  // Called only after the workspace was committed. Never store prompt or file content here.
  reconcile(doc: Workspace, editions: Edition[], added?: Input) {
    try {
      const visible = new Set(editions.map(i => i.id))
      const items = this.load(doc)
      if (added) items.push(added)
      this.storage.write(this.member, { owner: doc.owner, items: items.filter(i => visible.has(i.id)) })
    } catch { /* The report remains readable without this index. */ }
  }

  find(doc: Workspace, id: string) {
    try { return this.load(doc).find(i => i.id === id) } catch { return undefined }
  }
}

export function reportInput(id: string, pages: number, file?: { name: string; text: string }, edition?: string): Input {
  return { id, pages, file: file && { name: file.name, digest: digest(file.text), edition } }
}

export function originalFile(doc: Workspace, editions: Edition[], file: Input["file"]) {
  if (!file) return
  const match = file.edition ? editions.find(i => i.id === file.edition) : doc.files.find(f => f.name === file.name)
  if (match && match.name === file.name && digest(match.text) === file.digest) return match
}

export type ReportSource = {
  origin?: { room: string; page?: number; index: number }
  question?: string
  file?: { name: string; edition?: string; version?: number }
  attachments?: { id: string; name: string; pages?: number[] }[]
  references?: ReplyReferences
  unavailable?: boolean
  next?: number
}

export function reportSource(doc: Workspace, editions: Edition[], item: Edition, input: Input | undefined,
  history: History, references: (room: string, request: string) => ReplyReferences | undefined, before?: number): ReportSource {
  const result: ReportSource = input ? {} : { unavailable: true }
  const prior = editions.find(e => e.series === item.series && e.version === item.version - 1)
  const file = input?.file ? originalFile(doc, editions, input.file) : prior
  if (file) {
    const saved = editions.find(e => e === file)
    result.file = { name: file.name, edition: saved?.id, version: saved?.version }
  } else if (input?.file || item.version > 1) result.unavailable = true

  const room = lookup(doc, history, item.room)
  if (!room) return { ...result, unavailable: true }
  // A new turn can rotate into one of the next few pages (live head <= 64 messages).
  // Older editions have no hint. Bound synchronous archive reads for those as well.
  const last = Math.min(room.pages ?? 0, input ? input.pages + 3 : 1024)
  let page = Math.min(before ?? last, last)
  for (let n = 0; n <= 6; n++) {
    if (n && page <= (input?.pages ?? 0)) break
    const messages = n ? history.page(room, page) : room.messages
    const index = messages.findIndex(m => m.role === "assistant" && m.requestId === item.request &&
      m.outcome?.evidence === "artifact") - 1
    const user = messages[index]
    if (user?.role === "user") {
      result.origin = { room: room.id, page: n ? page : undefined, index }
      result.question = user.text
      result.attachments = user.attachments?.flatMap(id => {
        const media = doc.media?.find(m => m.id === id)
        if (!media) { result.unavailable = true; return [] }
        return [{ id, name: media.name, pages: user.excerpts?.find(e => e.id === id)?.pages }]
      })
      result.references = references(room.id, item.request)
      return result
    }
    if (n) page--
  }
  if (page > (input?.pages ?? 0)) return { next: page }
  return { ...result, unavailable: true }
}
