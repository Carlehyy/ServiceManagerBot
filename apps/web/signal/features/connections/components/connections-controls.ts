import { useEffect, useSyncExternalStore } from "react"

import { type EnvironmentScope } from "./data"

/**
 * The scope select and Connect Source as state any part of the page can
 * reach. Home renders the two controls in the shell's header, outside the
 * Connections tree, and the header renders on the server with the rest of
 * the page; a store both sides read keeps them in step without a portal, so
 * the controls are in the first paint. Only the browser ever changes it: the
 * server, and a fresh Connections, always read "all".
 */
let scope: EnvironmentScope = "all"
const scopeListeners = new Set<() => void>()
const connectListeners = new Set<(origin: HTMLElement) => void>()

function subscribeScope(listener: () => void) {
  scopeListeners.add(listener)
  return () => {
    scopeListeners.delete(listener)
  }
}

export function useConnectionsScope() {
  return useSyncExternalStore(
    subscribeScope,
    () => scope,
    (): EnvironmentScope => "all"
  )
}

export function setConnectionsScope(next: EnvironmentScope) {
  if (next === scope) return
  scope = next
  for (const listener of scopeListeners) listener()
}

/** Asks the mounted Connections to open Connect Source; focus goes back to
 *  `origin` when it closes. */
export function requestConnect(origin: HTMLElement) {
  for (const listener of connectListeners) listener(origin)
}

/** Connections answers Connect Source requests through this. */
export function useConnectRequests(handler: (origin: HTMLElement) => void) {
  useEffect(() => {
    connectListeners.add(handler)
    return () => {
      connectListeners.delete(handler)
    }
  }, [handler])
}
