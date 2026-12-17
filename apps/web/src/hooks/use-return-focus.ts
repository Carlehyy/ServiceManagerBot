import * as React from "react"

/**
 * 受控对话框没有 DialogTrigger：关闭时 Radix 会把焦点交给那个不存在的触发器，结果掉回页面顶部，
 * 键盘用户得从头再找。这里在打开时记下触发元素，关闭后交还给它。
 *
 * fallback 用在触发元素不可用的时候（深链直接打开时焦点落在页面上；或触发它的那一行已经不在页面里），
 * 返回应当接收焦点的元素。
 */
export function useReturnFocus(fallback?: () => HTMLElement | null) {
  const opener = React.useRef<HTMLElement | null | undefined>(undefined)
  const fallbackRef = React.useRef(fallback)
  fallbackRef.current = fallback

  const capture = React.useCallback((element: HTMLElement | null) => {
    // 只认第一次：之后内容重渲染时焦点已经在对话框里了。
    if (opener.current === undefined) opener.current = element
  }, [])

  return React.useMemo(() => ({
    capture,
    onCloseAutoFocus: (event: Event) => {
      const trigger = opener.current
      const target = trigger?.isConnected ? trigger : fallbackRef.current?.()
      // 去处也没有时保持默认行为。
      if (!target?.isConnected) return
      event.preventDefault()
      target.focus({ preventScroll: true })
    },
  }), [capture])
}

/**
 * 打开对话框那一刻记下触发元素。作为内容的第一个子元素：只在对话框打开时渲染，
 * 而渲染先于提交——提交之后 autoFocus 已经把焦点挪进对话框，再读到的就是输入框了。
 */
export function ReturnFocusTarget({ capture }: { capture: (element: HTMLElement | null) => void }) {
  const active = typeof document === "undefined" ? null : document.activeElement
  capture(active instanceof HTMLElement && active !== document.body ? active : null)
  return null
}
