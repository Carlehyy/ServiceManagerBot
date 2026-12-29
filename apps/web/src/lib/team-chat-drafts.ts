import type { QuotedMessage } from '@/lib/team-chat'

export type Draft = {
  name?: string
  text: string
  reply?: QuotedMessage
  task?: string
  files?: File[]
  clientId?: string
}

export function conversationDrafts(viewer: string, storage?: Pick<Storage, 'getItem' | 'removeItem' | 'setItem'>) {
  const key = 'team.drafts.v1.' + viewer
  const drafts = new Map<string, Draft>()
  try {
    const list = JSON.parse((storage ?? sessionStorage).getItem(key) ?? '[]')
    if (Array.isArray(list)) for (const entry of list) {
      if (!Array.isArray(entry)) continue
      const [peer, d] = entry
      if (typeof peer !== 'string' || !peer || typeof d?.text !== 'string' || d.text.length > 4000) continue
      const { text, task, reply, clientId } = d
      drafts.set(peer, {
        text, name: typeof d.name === 'string' ? d.name : undefined, task: typeof task === 'string' ? task : undefined,
        reply: Number.isSafeInteger(reply?.id) && typeof reply?.text === 'string' ? reply : undefined,
        clientId: typeof clientId === 'string' ? clientId : undefined,
      })
    }
  } catch { /* Storage disabled or corrupt. Keep this page's drafts in memory. */ }
  const listeners = new Set<() => void>()
  let snapshot = new Map(drafts)
  return {
    read: () => snapshot,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    write(peer: string, draft?: Draft) {
      if (draft && (draft.text || draft.task || draft.reply || draft.files?.length)) drafts.set(peer, draft)
      else drafts.delete(peer)
      snapshot = new Map(drafts)
      try {
        const target = storage ?? sessionStorage
        const entries = [...drafts].flatMap(([peer, { name, text, task, reply, files, clientId }]) =>
          text || task || reply ? [[peer, { name, text, task, reply, clientId: files?.length ? undefined : clientId }]] : [])
        if (entries.length) target.setItem(key, JSON.stringify(entries))
        else target.removeItem(key)
      } catch { /* Continue in memory. */ }
      listeners.forEach(fn => fn())
    },
  }
}
export type ChatDrafts = ReturnType<typeof conversationDrafts>
