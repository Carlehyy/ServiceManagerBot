import { z } from "zod"
import { chartPreview } from "../chart-preview.js"
import type { History } from "./history.js"
import { TurnError } from "./registry.js"
import type { Workspace } from "./workspace.js"

const batch = 40
export const cursor = z.strictObject({ offset: z.int().nonnegative(), page: z.int().min(1).max(1024).optional() })
type Room = Workspace["rooms"][number]

export function lookup(doc: Workspace, history: History, id: string) {
  return doc.rooms.find(r => r.id === id) ?? (doc.archive?.includes(id) ? history.archived(id) : undefined)
}

// Only a write brings a room back into the working set. Reading or searching never
// changes the order, revision, drafts, pending actions or learning sources.
export function activate(doc: Workspace, history: History, id: string) {
  if (!doc.archive?.includes(id)) return
  doc.rooms.unshift(history.archived(id))
  doc.archive = doc.archive.filter(key => key !== id)
  if (!doc.archive.length) delete doc.archive
}

// Write encrypted segments first. Until the atomic workspace write succeeds the
// previous document remains authoritative. Never overwrite a just-activated slot.
export function rotate(doc: Workspace, history: History, keep?: string, budget = 1280 * 1024) {
  if (!doc.rooms.length && doc.archive?.length) {
    activate(doc, history, doc.archive[0]!)
    doc.main ??= doc.rooms[0]?.id
  }
  const pinned = new Set([doc.main, doc.run?.room, keep, ...(doc.training ?? []).map(j => j.room)])
  let size = Buffer.byteLength(JSON.stringify(doc))
  for (let i = doc.rooms.length - 1; i > 0 && (doc.rooms.length > batch || size > budget); i--) {
    const r = doc.rooms[i]!
    if (pinned.has(r.id) || r.committing || r.plan?.provider === "memory" || r.plan?.provider === "folder") continue
    history.archive(r)
    doc.rooms.splice(i, 1)
    doc.archive ??= []
    doc.archive.unshift(r.id)
    size -= Buffer.byteLength(JSON.stringify(r)) - r.id.length - 2
  }
}

function snippet(text: string, term: string) {
  const index = text.toLowerCase().indexOf(term)
  if (index < 0) return
  const start = Math.max(0, index - 40)
  return chartPreview(text.slice(0, start + 256), start)
}

function orderedRooms(doc: Workspace) {
  const live = [...doc.rooms]
  const pin = live.findIndex(r => r.id === doc.main)
  if (pin > 0) live.unshift(...live.splice(pin, 1))
  return live
}

function summary(r: Room) {
  return { id: r.id, title: r.title, pending: !!(r.plan || r.pending) && !r.committing }
}

function latest(r: Room) {
  return { ...summary(r), preview: r.messages.at(-1)?.text.slice(0, 256) ?? "" }
}

// Opening the dialog must never decrypt extra archive files. Continue at the
// first omitted row even when the byte budget rotated a short working set.
export function recentConversations(doc: Workspace) {
  const items = orderedRooms(doc).slice(0, batch).map(latest)
  const total = doc.rooms.length + (doc.archive?.length ?? 0)
  return { items, total, next: items.length < total ? { offset: items.length } : undefined }
}

export function conversations(doc: Workspace, history: History, query = "", start: z.infer<typeof cursor> = { offset: 0 }) {
  const term = query.trim().toLowerCase()
  const live = orderedRooms(doc)
  const total = live.length + (doc.archive?.length ?? 0)
  const items: { id: string; title: string; preview: string; pending?: boolean; page?: number; match?: number }[] = []
  let { offset, page } = start
  // Bound synchronous decryption even when one very old room has hundreds of pages.
  let reads = batch
  while (offset < total && reads > 0 && items.length < batch) {
    const r = live[offset] ?? history.archived(doc.archive![offset - live.length]!)
    reads--
    if (!page) {
      if (!term || r.title.toLowerCase().includes(term)) {
        items.push(latest(r))
        offset++
        continue
      }
    } else if (page > (r.pages ?? 0)) throw new TurnError("历史记录不存在。")
    for (;;) {
      if (page && !reads) return { items, total, next: { offset, page } }
      const messages = page ? history.page(r, page) : r.messages
      if (page) reads--
      let match = messages.length - 1
      let preview: string | undefined
      for (; match >= 0; match--) {
        preview = snippet(messages[match]!.text, term)
        if (preview) break
      }
      if (preview) {
        items.push({ ...summary(r), preview, page, match })
        break
      }
      page = page ? page - 1 : r.pages
      if (!page) break
    }
    page = undefined
    offset++
  }
  return { items, total, next: offset < total ? { offset } : undefined }
}
