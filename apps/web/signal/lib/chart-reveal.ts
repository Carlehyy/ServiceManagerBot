import { useCallback } from "react"

/**
 * Recharts 3 draws only in the browser: its chart size lives in a store that
 * fills in an effect, so on the server it renders the wrapper with no
 * `<svg>`, and a server-rendered page shows each chart's box empty until
 * hydration. Rather than pop in, the drawing fades in over 200ms on the house
 * reveal curve.
 *
 * A CSS animation alone would start as the svg is inserted, inside the
 * hydration task that keeps the screen from updating, and be nearly over by
 * the first frame anyone sees. So the svg first paints at opacity 0 and the
 * fade starts two frames after it appears. Spread `useChartReveal()` on an
 * element around the chart and add CHART_REVEAL to its className. It runs
 * once per mount; a chart that updates in place does not replay it. Reduced
 * motion skips the fade.
 *
 * `data-revealed` is written to the element, not kept in state: state would
 * render the whole chart again just as it appears, once per chart on the page.
 */
export const CHART_REVEAL =
  "[&_.recharts-surface]:opacity-0 [&_.recharts-surface]:transition-opacity [&_.recharts-surface]:duration-200 [&_.recharts-surface]:ease-[cubic-bezier(0.22,1,0.36,1)] data-revealed:[&_.recharts-surface]:opacity-100 motion-reduce:[&_.recharts-surface]:transition-none"

const SURFACE = ".recharts-surface"

export function useChartReveal() {
  const ref = useCallback((node: HTMLElement | null) => {
    if (!node) return
    let frame = 0
    const reveal = () => {
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          node.dataset.revealed = ""
        })
      })
    }
    if (node.querySelector(SURFACE)) {
      reveal()
      return () => cancelAnimationFrame(frame)
    }
    const watch = new MutationObserver(() => {
      if (!node.querySelector(SURFACE)) return
      watch.disconnect()
      reveal()
    })
    watch.observe(node, { childList: true, subtree: true })
    return () => {
      watch.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [])

  return { ref }
}
