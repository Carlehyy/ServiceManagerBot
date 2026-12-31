import { ApiError } from '@/lib/api'
import { isPageDeparting, watchPageDeparture } from '@/lib/page-departure'

function visible() {
  return !document.hidden && !isPageDeparting()
}

function watchActivity(sync: () => void) {
  const events = new AbortController()
  const options = { signal: events.signal }
  const unwatch = watchPageDeparture(sync, sync)
  window.addEventListener('online', sync, options)
  window.addEventListener('focus', sync, options)
  document.addEventListener('visibilitychange', sync, options)
  return () => {
    unwatch()
    events.abort()
  }
}

// Retry the same read even if the inbox's latest message id has not changed.
// Each effect owns one cursor. A manual retry, a new cursor or a new peer disposes it.
export function loadThread(load: (signal: AbortSignal) => Promise<void>, failed: () => void) {
  let request: AbortController | undefined
  let timer: number | undefined
  let delay = 2000

  function cancel() {
    window.clearTimeout(timer)
    request?.abort()
    request = undefined
  }
  async function sync() {
    if (!visible()) return cancel()
    if (request) return
    window.clearTimeout(timer)
    const current = new AbortController()
    request = current
    try {
      await load(current.signal)
      if (!current.signal.aborted) unwatch()
    } catch (error) {
      if (current.signal.aborted) return
      request = undefined
      failed()
      if (error instanceof ApiError && error.status < 500 && error.status !== 408) return unwatch()
      timer = window.setTimeout(sync, delay)
      delay = Math.min(delay * 2, 30000)
    }
  }
  const unwatch = watchActivity(sync)
  void sync()
  return () => { unwatch(); cancel() }
}

// A second window can stay visible while the member is working elsewhere.
// Recheck focus both when starting the dwell timer and when it actually fires.
export function watchReceipts(read: () => Promise<number | void>) {
  let timer: number | undefined
  let pending = false
  let rescan = false
  let stopped = false
  const active = () => !stopped && !pending && visible() && document.hasFocus()
  const clear = () => window.clearTimeout(timer)
  function schedule(delay = 300) {
    clear()
    if (pending) rescan = true
    if (active()) timer = window.setTimeout(send, delay)
  }
  async function send() {
    if (!active()) return
    pending = true
    rescan = false
    let next: number | void
    try { next = await read() }
    catch { next = 2000 }
    finally { pending = false }
    if (rescan) schedule()
    else if (next) schedule(next)
  }
  const unwatch = watchActivity(() => schedule())
  window.addEventListener('blur', clear)
  return {
    schedule: () => schedule(),
    stop() {
      stopped = true
      clear()
      unwatch()
      window.removeEventListener('blur', clear)
    },
  }
}
