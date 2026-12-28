import { createContext, useContext, useEffect, useState } from 'react'
import { PAGE_ANCHOR_EVENT } from '@/lib/router'

// Keep filters in the current browser entry. Shared links carry IDs only.
export const HubAccount = createContext<number | undefined>(undefined)
export function useHubState<T extends string | number | boolean>(key: string, initial: T) {
  const account = useContext(HubAccount)
  const read = (): T => {
    const saved = typeof history === 'undefined' ? undefined : history.state?.eventHub
    const value = saved?.account === account && account ? saved[key] : undefined
    return typeof value === typeof initial ? value : initial
  }
  const state = useState<T>(read)
  const [value, set] = state
  useEffect(() => {
    if (!account || location.pathname !== '/smart-routing') return
    const prior = history.state?.eventHub
    const eventHub = { ...(prior?.account === account ? prior : {}), account, [key]: value }
    history.replaceState({ ...history.state, eventHub }, '')
  }, [account, key, value])
  useEffect(() => {
    const sync = () => {
      if (location.pathname === '/smart-routing') set(read())
    }
    window.addEventListener('popstate', sync)
    return () => window.removeEventListener('popstate', sync)
  }, [key, account])
  return state
}

export function hubLink(hash: string, replace = false) {
  const state = { ...history.state, hubParent: replace ? undefined : location.hash || '#overview' }
  if (replace) history.replaceState(state, '', hash)
  else history.pushState(state, '', hash)
  window.dispatchEvent(new Event(PAGE_ANCHOR_EVENT))
}
export function closeHubDetail(root: string) {
  if (history.state?.hubParent === root) history.back()
  else hubLink(root, true)
}

export function useHubHash() {
  const [hash, setHash] = useState(() => (typeof location === 'undefined' ? '' : location.hash))
  useEffect(() => {
    const sync = () => setHash(location.hash)
    const names = ['hashchange', 'popstate', PAGE_ANCHOR_EVENT]
    names.forEach((name) => window.addEventListener(name, sync))
    return () => names.forEach((name) => window.removeEventListener(name, sync))
  }, [])
  return hash
}

export function focusRow(attribute: string, id: string, fallback: string) {
  requestAnimationFrame(() => {
    const row = Array.from(document.querySelectorAll<HTMLElement>('[' + attribute + '="' + CSS.escape(id) + '"]')).find(
      (el) => el.getClientRects().length,
    )
    const target = row ?? document.querySelector<HTMLElement>(fallback)
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'nearest' })
  })
}
