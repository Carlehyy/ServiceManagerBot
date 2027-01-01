import { useEffect, useState } from 'react'

function editing() {
  const element = document.activeElement
  return element instanceof HTMLElement && (element.isContentEditable || element.matches(
    'input:not([type="checkbox"],[type="radio"],[type="button"],[type="submit"]),textarea,select,iframe,[role="textbox"],[role="combobox"]',
  ))
}

export function freeToInterrupt() {
  return document.hasFocus() && !document.hidden && !editing() && !document.activeElement?.closest('[data-notice-deck]') &&
    !document.querySelector('[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[data-slot="popover-content"]') &&
    !window.getSelection()?.toString()
}

export function useEditing() {
  const [typing, setTyping] = useState(false)
  useEffect(() => {
    let timer: number | undefined
    function check() {
      clearTimeout(timer)
      setTyping(editing())
    }
    // Wait for the replacement focus target before growing the card under a tap.
    function blur() { timer = window.setTimeout(check, 180) }
    // Focusing Send happens before click. Expanding here can move the button
    // between pointerdown and pointerup and swallow the user's first click.
    function focus() { if (editing()) check(); else blur() }
    check()
    document.addEventListener('focusin', focus)
    document.addEventListener('focusout', blur)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('focusin', focus)
      document.removeEventListener('focusout', blur)
    }
  }, [])
  return typing
}

// A landscape phone can have desktop width but less than 400px of usable height.
export function useShortViewport(height = 500) {
  const query = `(max-height: ${height}px)`
  const [short, setShort] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches)
  useEffect(() => {
    const media = window.matchMedia(query)
    const sync = () => setShort(media.matches)
    sync()
    media.addEventListener('change', sync)
    return () => media.removeEventListener('change', sync)
  }, [query])
  return short
}
