import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ReturnFocusTarget, useReturnFocus } from './use-return-focus'

/**
 * 钩子只能在渲染里调用：用一个不输出内容的组件，在渲染里调用钩子，并像真实用法那样把记下触发元素的子元素挂在下面。
 * 触发元素是在子元素渲染时读的（提交之后 autoFocus 已经把焦点挪走），所以先设好 document.activeElement 再渲染。
 */
function open(active: unknown, body: unknown, fallback?: () => HTMLElement | null) {
  vi.stubGlobal('HTMLElement', FakeElement)
  vi.stubGlobal('document', { activeElement: active, body })
  let handlers!: ReturnType<typeof useReturnFocus>
  function Probe() {
    handlers = useReturnFocus(fallback)
    return createElement(ReturnFocusTarget, { capture: handlers.capture })
  }
  const render = () => renderToStaticMarkup(createElement(Probe))
  render()
  return { handlers, rerender: render }
}

class FakeElement {
  isConnected = true
  focused: unknown[] = []
  focus(options: unknown) { this.focused.push(options) }
}
const closeEvent = () => ({ prevented: false, preventDefault() { this.prevented = true } })
const openedBy = (trigger: FakeElement) => open(trigger, new FakeElement())

afterEach(() => vi.unstubAllGlobals())

describe('受控对话框关闭后交还焦点', () => {
  it('打开时记下触发元素，关闭后不滚动地交还给它', () => {
    const trigger = new FakeElement()
    const { handlers } = openedBy(trigger)
    const event = closeEvent()
    handlers.onCloseAutoFocus(event as unknown as Event)
    expect(trigger.focused).toEqual([{ preventScroll: true }])
    expect(event.prevented).toBe(true)
  })

  it('对话框打开后内容重渲染（比如 autoFocus 进了输入框）不改变记下的触发元素', () => {
    const trigger = new FakeElement()
    const { handlers, rerender } = openedBy(trigger)
    rerender()
    vi.stubGlobal('document', { activeElement: new FakeElement(), body: new FakeElement() })
    rerender()
    handlers.onCloseAutoFocus(closeEvent() as unknown as Event)
    expect(trigger.focused).toEqual([{ preventScroll: true }])
  })

  it('深链直接打开（焦点在页面上）时交给调用方指定的元素', () => {
    const tile = new FakeElement()
    const body = new FakeElement()
    const { handlers } = open(body, body, () => tile as unknown as HTMLElement)
    handlers.onCloseAutoFocus(closeEvent() as unknown as Event)
    expect(tile.focused).toEqual([{ preventScroll: true }])
  })

  it('触发元素已经不在页面里时交给调用方指定的元素，没有去处则保持默认行为', () => {
    const tile = new FakeElement()
    const trigger = new FakeElement()
    const withFallback = open(trigger, new FakeElement(), () => tile as unknown as HTMLElement)
    const without = openedBy(trigger)
    trigger.isConnected = false
    const a = closeEvent()
    withFallback.handlers.onCloseAutoFocus(a as unknown as Event)
    const b = closeEvent()
    without.handlers.onCloseAutoFocus(b as unknown as Event)
    expect(tile.focused).toEqual([{ preventScroll: true }])
    expect(a.prevented).toBe(true)
    expect(b.prevented).toBe(false)
  })

  it('既没有触发元素也没有指定去处时不接管', () => {
    const body = new FakeElement()
    const { handlers } = open(null, body)
    const event = closeEvent()
    handlers.onCloseAutoFocus(event as unknown as Event)
    expect(event.prevented).toBe(false)
  })
})
