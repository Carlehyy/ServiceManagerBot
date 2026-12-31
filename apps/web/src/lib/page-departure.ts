let state: 'active' | 'leaving' | 'parked' = 'active'
const watchers = new Set<{ pause: () => void; resume: () => void }>()

export function isPageDeparting() {
  return state !== 'active'
}

export function watchPageDeparture(pause: () => void, resume: () => void) {
  const watcher = { pause, resume }
  watchers.add(watcher)
  // A lazy route can finish loading after beforeunload.
  if (isPageDeparting()) pause()
  return () => { watchers.delete(watcher) }
}

// WebKit can reject fetch as soon as a navigation starts, while the old page
// is still visible and waiting for the next document. pagehide alone is late.
export function installPageDeparture() {
  const listeners = new AbortController()
  const options = { signal: listeners.signal }
  let fallback: number | undefined

  function show() {
    window.clearTimeout(fallback)
    state = 'active'
    for (const watcher of watchers) watcher.resume()
  }
  function recover() {
    if (state === 'leaving') show()
  }
  function leave() {
    if (state !== 'active') return
    state = 'leaving'
    for (const watcher of watchers) watcher.pause()
    // Cancelling the browser prompt, a failed navigation or a download may
    // leave this document in place without a pageshow or another user gesture.
    fallback = window.setTimeout(recover, 15000)
  }
  function hide() {
    window.clearTimeout(fallback)
    const wasActive = state === 'active'
    state = 'parked'
    if (wasActive) for (const watcher of watchers) watcher.pause()
  }
  window.addEventListener('beforeunload', leave, options)
  window.addEventListener('pagehide', hide, options)
  window.addEventListener('pageshow', () => { if (state === 'parked') show() }, options)
  window.addEventListener('pointerdown', recover, options)
  window.addEventListener('keydown', recover, options)
  window.addEventListener('focus', recover, options)
  return () => {
    window.clearTimeout(fallback)
    listeners.abort()
    state = 'active'
  }
}
