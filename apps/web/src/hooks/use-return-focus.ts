import * as React from "react"

/**
 * 受控对话框没有 DialogTrigger：关闭时 Radix 会把焦点交给那个不存在的触发器，结果掉回页面顶部，
 * 键盘用户得从头再找。这里在打开时记下触发元素，关闭后交还给它。
 * fallback 用在深链直接打开的情况（打开时焦点落在页面上），返回应当接收焦点的元素。
 */
export function useReturnFocus(fallback?: () => HTMLElement | null) {
  const opener = React.useRef<HTMLElement | null>(null)
  const fallbackRef = React.useRef(fallback)
  fallbackRef.current = fallback

  return React.useMemo(() => ({
    onOpenAutoFocus: () => {
      opener.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement
        : fallbackRef.current?.() ?? null
    },
    onCloseAutoFocus: (event: Event) => {
      const target = opener.current
      opener.current = null
      // 触发元素已经不在页面里（比如那一行被删掉了）时保持默认行为。
      if (!target?.isConnected) return
      event.preventDefault()
      target.focus({ preventScroll: true })
    },
  }), [])
}
