import { useEffect, useLayoutEffect, useRef } from 'react'
import { api } from '@/lib/api'
import { SMART_ROUTING_PATH, type NoticePreference } from './smartRoutingApi'
import { freeToInterrupt } from './useNoticeActivity'
import type { Head } from './noticeOrder'

const path = SMART_ROUTING_PATH + '/notices'
export type PopupLease = {
  memberId: number
  revision: number
  lease: string
  surface: string
  id: string
  deadline: number
}
type Offer = {
  memberId: number
  version: string
  preference: NoticePreference
  popup: string | null
  queue: Head[]
  asOf: number
}

function report({ memberId, revision, lease, surface }: PopupLease, action: 'presented' | 'release') {
  return api<{ popup: string | null }>('POST', path, { memberId, revision, lease, surface, action },
    { signal: AbortSignal.timeout(3500) })
}

type Options = {
  batch?: Offer
  revision: number
  after: number
  allowed: boolean
  surface: string
  active: boolean
  defer: (through: number) => void
  open: (lease: PopupLease) => void
  refresh: () => void
}

// Use the same arbiter for tabs and independent devices. An idle window gives
// recently used windows a head start, even across a long-poll interval.
export function useDecisionPopup(options: Options) {
  const { batch, active, allowed, after } = options
  const latest = useRef<Options | null>(null)
  const interaction = useRef(-Infinity)
  const retry = useRef<number | undefined>(undefined)
  useLayoutEffect(() => {
    latest.current = options
    return () => { latest.current = null }
  })
  useEffect(() => {
    const note = () => { interaction.current = performance.now() }
    const events = ['pointerdown', 'keydown', 'wheel']
    for (const name of events) window.addEventListener(name, note, true)
    return () => {
      clearTimeout(retry.current)
      for (const name of events) window.removeEventListener(name, note, true)
    }
  }, [])

  useEffect(() => {
    if (!active || !batch?.popup || !batch.preference.autoOpen || batch.asOf <= after) return
    const { popup, memberId, preference, version, asOf } = batch
    if (!allowed || !freeToInterrupt()) {
      // This window alone skips this batch, including on refocus. A second
      // foreground device may still present it.
      options.defer(asOf)
      return
    }
    const candidate = batch.queue.find(row => row.id === popup)
    if (!candidate?.decision) return
    const account = { memberId, revision: preference.revision }
    const timer = window.setTimeout(async () => {
      if (!freeToInterrupt()) return latest.current?.defer(asOf)
      // Lease deadlines use wall time outside render. A suspended phone can
      // pause performance.now() while the server reservation continues to age.
      const start = Date.now()
      try {
        const result = await api<{ popup: string | null; lease: string; ttl: number }>('POST', path,
          { ...account, action: 'reserve', version, after }, { signal: AbortSignal.timeout(6000) })
        if (result.popup !== popup) {
          // A reserve + release can happen between two long-poll checks.
          latest.current?.refresh()
          return
        }
        const state = latest.current
        const lease = { ...account, lease: result.lease, id: popup, deadline: start + result.ttl, surface: options.surface }
        const row = state?.batch?.queue.find(n => n.id === popup)
        if (state?.active && state.allowed && state.after < asOf && state.batch?.preference.revision === account.revision &&
          row?.decision && row.generation === candidate.generation && row.opened === candidate.opened &&
          Date.now() + 1000 < lease.deadline && freeToInterrupt()) {
          options.open(lease)
        } else {
          state?.defer(asOf)
          await report(lease, 'release')
        }
      } catch {
        // A lost response leaves a bounded reservation. The feed observes expiry.
        clearTimeout(retry.current)
        retry.current = window.setTimeout(() => latest.current?.refresh(), 1500)
      }
    }, performance.now() - interaction.current < 15000 ? 180 : 2200)
    return () => clearTimeout(timer)
  }, [active, allowed, after, batch?.version, options.revision])
}

// A successful reserve is not a view. Confirm only after the portal is mounted
// and focused in a visible document. Preserve an already-open draft on blur.
export function usePopupReceipt(lease: PopupLease | undefined, cancel: () => void) {
  useLayoutEffect(() => {
    if (!lease) return
    const held = lease
    let done = false
    let displayed = false
    let confirmed = false
    let timer: number | undefined
    let frame: number
    let receipt: Promise<void> | undefined
    function release() {
      if (done) return
      done = true
      clearTimeout(timer)
      cancelAnimationFrame(frame)
      // A rapid dismissal must not overtake the first display receipt.
      void Promise.resolve(receipt).then(() => report(held, 'release')).catch(() => {})
    }
    function leave() {
      if (!displayed) cancel()
      release()
    }
    function visibility() { if (document.hidden) leave() }
    async function confirm() {
      if (done) return
      try {
        const result = await report(held, 'presented')
        if (done) return
        if (result.popup !== held.id) {
          if (!confirmed) cancel()
          return
        }
        confirmed = true
        timer = window.setTimeout(confirm, 12000)
      } catch {
        if (!done) timer = window.setTimeout(confirm, 1000)
      }
    }
    frame = requestAnimationFrame(() => {
      const panel = document.querySelector('[role="dialog"][data-review-id="' + CSS.escape(held.id) + '"]')
      if (document.hidden || !document.hasFocus() || !panel?.contains(document.activeElement) ||
        !panel.getClientRects().length || Date.now() + 500 >= held.deadline) return leave()
      displayed = true
      receipt = confirm()
    })
    window.addEventListener('blur', leave)
    window.addEventListener('pagehide', leave)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      window.removeEventListener('blur', leave)
      window.removeEventListener('pagehide', leave)
      document.removeEventListener('visibilitychange', visibility)
      release()
    }
  }, [lease])
}
