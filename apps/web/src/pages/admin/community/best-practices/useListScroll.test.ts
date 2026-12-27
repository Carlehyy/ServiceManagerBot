import { afterEach, describe, expect, it, vi } from 'vitest'
import { useListScroll, type ScrollMemory } from './useListScroll'

let leave: (() => void) | undefined
vi.mock('react', () => ({
  useLayoutEffect: (setup: () => (() => void) | undefined) => { leave = setup() },
}))

describe('社区列表返回位置', () => {
  afterEach(() => {
    leave = undefined
    vi.unstubAllGlobals()
  })

  it.each(['all', 'mine', 'saved', 'materials', 'savedFiles'] as const)('%s 等列表就绪后才恢复，切到其他列表后不再跳回', scope => {
    const main = { scrollTop: 0, scrollTo: vi.fn() }
    vi.stubGlobal('document', { getElementById: (id: string) => id === 'admin-main' ? main : null })
    const memory: ScrollMemory = { current: null }
    useListScroll(memory, scope, true)
    main.scrollTop = 635
    leave?.()
    main.scrollTop = 0
    useListScroll(memory, scope, false)
    expect(main.scrollTo).not.toHaveBeenCalled()
    useListScroll(memory, scope, true)
    expect(main.scrollTo).toHaveBeenCalledWith({ top: 635 })
    main.scrollTop = 700
    leave?.()
    main.scrollTo.mockClear()
    useListScroll(memory, scope === 'all' ? 'mine' : 'all', false)
    useListScroll(memory, scope, true)
    expect(main.scrollTo).not.toHaveBeenCalled()
  })
})
