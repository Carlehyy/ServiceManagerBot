import { useEffect, useRef } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'

export default function Formula({ source, display, original }: { source: string; display: boolean; original: string }) {
  const holder = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const node = holder.current!
    try {
      katex.render(source, node, {
        displayMode: display, trust: false, throwOnError: true, strict: 'error', maxExpand: 500, maxSize: 20,
      })
    } catch {
      node.textContent = original
    }
  }, [display, source, original])
  return <span className={display ? 'block max-w-full overflow-x-auto' : 'inline-block max-w-full overflow-x-auto align-middle'}
    ref={holder}>{original}</span>
}
