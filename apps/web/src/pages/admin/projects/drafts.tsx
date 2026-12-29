import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react'

type Draft = { note: string; progress: string; revision: number }
type StorageApi = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

// The list popover and detail sheet can both be mounted for the same task.
// Share one snapshot so opening either editor never revives a submitted note.
export function draftStore(username: string, storage?: StorageApi) {
  const entries = new Map<string, ReturnType<typeof entry>>()
  function entry(key: string) {
    const listeners = new Set<() => void>()
    let value: Draft | undefined
    try {
      const raw = (storage ?? sessionStorage).getItem(key)
      const saved = raw && JSON.parse(raw)
      if (saved && typeof saved.note === 'string' && saved.note.length <= 2000 &&
        typeof saved.progress === 'string' && saved.progress.length <= 32 && Number.isSafeInteger(saved.revision)) value = saved
    } catch { /* Fall back to in-memory drafts when storage is unavailable. */ }
    return {
      read: () => value,
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      write(next?: Draft) {
        value = next && (next.note || next.progress) ? next : undefined
        try {
          const store = storage ?? sessionStorage
          if (value) store.setItem(key, JSON.stringify(value))
          else store.removeItem(key)
        } catch { /* The in-memory copy is still available. */ }
        listeners.forEach(listener => listener())
      },
    }
  }
  return (project: string, task?: string) => {
    const key = 'schedule.draft.' + JSON.stringify([username, project, task ?? null])
    const current = entries.get(key) ?? entry(key)
    entries.set(key, current)
    return current
  }
}

const Drafts = createContext<ReturnType<typeof draftStore> | null>(null)

export function DraftProvider({ username, children }: { username: string; children: ReactNode }) {
  const store = useMemo(() => draftStore(username), [username])
  return <Drafts.Provider value={store}>{children}</Drafts.Provider>
}

export function useDraft(project: string, revision: number, task?: string) {
  const store = useContext(Drafts)
  const entry = useMemo(() => (store ?? draftStore(''))(project, task), [store, project, task])
  const current = useSyncExternalStore(entry.subscribe, entry.read, () => undefined)
  const change = (patch: Partial<Draft>) =>
    entry.write({ note: '', progress: '', revision, ...entry.read(), ...patch })
  return {
    note: current?.note ?? '',
    progress: current?.progress ?? '',
    conflict: !!current && current.revision !== revision,
    setNote: (note: string) => change({ note }),
    setProgress: (progress: string) => change({ progress }),
    acknowledge: () => change({ revision }),
    clear: () => entry.write(),
  }
}
