import type { SendingTurn } from './assistantTurn'

type Drafts = { texts: Map<string, string>; pending?: SendingTurn; resumeNew?: boolean }
type Snapshot = {
  roomCount?: number
  run?: { id: string }
  rooms: { id: string; messages: { role: string; requestId?: string; calls?: string[] }[] }[]
}

// Saved room IDs are UUIDs. The unsent first message has no server room yet.
const key = (username: string) => 'smbot.assistant.drafts.' + username

export function readDrafts(username: string): Drafts {
  const texts = new Map<string, string>()
  try {
    const data = JSON.parse(sessionStorage.getItem(key(username)) ?? 'null')
    if (!Array.isArray(data?.texts)) return { texts }
    for (const entry of data.texts) {
      if (!Array.isArray(entry)) continue
      const [id, text] = entry
      if (typeof id === 'string' && typeof text === 'string' && text && text.length <= 4096) texts.set(id, text)
    }
    const turn = data.pending
    const pending = typeof turn?.id === 'string' && typeof turn.stopping === 'boolean' &&
      (turn.room === undefined || typeof turn.room === 'string') &&
      texts.has(turn.room ?? 'new') ? { id: turn.id, room: turn.room, stopping: turn.stopping } : undefined
    return { texts, pending, resumeNew: data.resumeNew === true && texts.has('new') }
  } catch {
    return { texts }
  }
}

export function saveDrafts(username: string, drafts: Drafts, room?: string) {
  try {
    if (!drafts.texts.size) sessionStorage.removeItem(key(username))
    else sessionStorage.setItem(key(username), JSON.stringify({
      texts: [...drafts.texts], pending: drafts.pending, resumeNew: !room && drafts.texts.has('new'),
    }))
  } catch { /* The open window still keeps drafts when browser storage is unavailable. */ }
}

export function editDraft(drafts: Drafts, room: string | undefined, text: string): Drafts {
  const texts = new Map(drafts.texts)
  if (text) texts.set(room ?? 'new', text)
  else texts.delete(room ?? 'new')
  return { texts, pending: drafts.pending?.room === room ? undefined : drafts.pending }
}

// A window can close before the send response arrives. Reconcile only that request,
// never a reply with the same text or the first room in the history list.
export function reconcileDrafts(drafts: Drafts, space: Snapshot): Drafts & { sentRoom?: string } {
  const texts = new Map(drafts.texts)
  // A conversation outside the loaded page still owns its draft.
  if ((space.roomCount ?? 0) <= space.rooms.length) for (const id of texts.keys()) {
    if (id !== 'new' && !space.rooms.some(r => r.id === id)) texts.delete(id)
  }
  const turn = drafts.pending
  if (!turn || space.run?.id === turn.id) return { texts, pending: turn, resumeNew: drafts.resumeNew }
  for (const room of space.rooms) {
    if (turn.room && room.id !== turn.room) continue
    const reply = room.messages.find(m => m.role === 'assistant' && m.requestId === turn.id)
    if (!reply) continue
    const source = turn.room ?? 'new'
    const text = texts.get(source)
    texts.delete(source)
    // The server includes calls (even []) on a model answer, not on failure records.
    if (text && !turn.stopping && !Array.isArray(reply.calls)) texts.set(room.id, text)
    return { texts, sentRoom: room.id }
  }
  return { texts, resumeNew: drafts.resumeNew }
}
