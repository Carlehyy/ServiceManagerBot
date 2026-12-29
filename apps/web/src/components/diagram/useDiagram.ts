import { useEffect, useRef, useState } from 'react'

type Chart = { src: string; thumb?: string }

export function useDiagram(source: string, preview = false, chat = false) {
  const holder = useRef<HTMLDivElement>(null)
  const [chart, setChart] = useState<Chart | null>()
  useEffect(() => {
    let disposed = false
    let worker: Worker | undefined
    let timer: number | undefined
    function stop() {
      window.clearTimeout(timer)
      worker?.terminate()
    }
    function finish(result: Chart | null) {
      stop()
      if (!disposed) setChart(result)
    }
    if (!holder.current || !('IntersectionObserver' in window)) {
      finish(null)
      return
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (disposed || !entry?.isIntersecting || worker) return
        observer.disconnect()
        try {
          worker = new Worker(new URL('./flowchart.worker.ts', import.meta.url), { type: 'module' })
          timer = window.setTimeout(() => finish(null), 6000)
          worker.onmessage = (event: MessageEvent<Chart | null>) => finish(event.data)
          worker.onerror = () => finish(null)
          const style = chat && getComputedStyle(document.documentElement)
          const palette = style ? {
            bg: style.getPropertyValue('--card').trim(),
            fg: style.getPropertyValue('--foreground').trim(),
          } : undefined
          worker.postMessage({ source, preview, chat, palette })
        } catch {
          finish(null)
        }
      },
      { rootMargin: '320px' },
    )
    observer.observe(holder.current)
    return () => {
      disposed = true
      observer.disconnect()
      stop()
    }
  }, [source, preview, chat])

  return { holder, chart, fail: () => setChart(null) }
}
