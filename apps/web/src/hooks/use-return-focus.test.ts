import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useReturnFocus } from './use-return-focus'

/** 钩子只能在渲染里调用：用一个不输出内容的组件把处理函数交出来。 */
function capture(fallback?: () => HTMLElement | null) {
  let handlers!: ReturnType<typeof useReturnFocus>
  function Probe() {
    handlers = useReturnFocus(fallback)
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  return handlers
}

class FakeElement {
  isConnected = true
  focused: unknown[] = []
  focus(options: unknown) { this.focused.push(options) }
}
const closeEvent = () => ({ prevented: false, preventDefault() { this.prevented = true } })

afterEach(() => vi.unstubAllGlobals())

describe('受控对话框关闭后交还焦点', () => {
  it('打开时记下触发元素，关闭后不滚动地交还给它', () => {
    const opener = new FakeElement()
    vi.stubGlobal('HTMLElement', FakeElement)
    vi.stubGlobal('document', { activeElement: opener })
    const handlers = capture()
    handlers.onOpenAutoFocus()
    const event = closeEvent()
    handlers.onCloseAutoFocus(event as unknown as Event)
    expect(opener.focused).toEqual([{ preventScroll: true }])
    expect(event.prevented).toBe(true)
  })

  it('深链直接打开（焦点在页面上）时交给调用方指定的元素', () => {
    const opener = new FakeElement()
    const body = new FakeElement()
    vi.stubGlobal('HTMLElement', FakeElement)
    vi.stubGlobal('document', { activeElement: body, body })
    const handlers = capture(() => opener as unknown as HTMLElement)
    handlers.onOpenAutoFocus()
    handlers.onCloseAutoFocus(closeEvent() as unknown as Event)
    expect(opener.focused).toEqual([{ preventScroll: true }])
  })

  it('触发元素已经不在页面里时保持默认行为', () => {
    const opener = new FakeElement()
    opener.isConnected = false
    vi.stubGlobal('HTMLElement', FakeElement)
    vi.stubGlobal('document', { activeElement: opener })
    const handlers = capture()
    handlers.onOpenAutoFocus()
    const event = closeEvent()
    handlers.onCloseAutoFocus(event as unknown as Event)
    expect(opener.focused).toEqual([])
    expect(event.prevented).toBe(false)
  })

  it('既没有触发元素也没有指定去处时不接管', () => {
    vi.stubGlobal('HTMLElement', FakeElement)
    vi.stubGlobal('document', { activeElement: null })
    const handlers = capture()
    handlers.onOpenAutoFocus()
    const event = closeEvent()
    handlers.onCloseAutoFocus(event as unknown as Event)
    expect(event.prevented).toBe(false)
  })
})
