import { describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { createMapLoader } from './published'

vi.mock('@/lib/api', () => ({ api: vi.fn() }))

describe('成员地图预载', () => {
  it('点击复用未完成的预载，刷新期间保留条目，发布后才替换', async () => {
    const update = vi.fn()
    const loader = createMapLoader(update)
    let finish!: (data: unknown) => void
    vi.mocked(api).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const ready = loader.refresh()
    expect(api).toHaveBeenCalledTimes(1)
    void loader.refresh()
    expect(api).toHaveBeenCalledTimes(1)
    finish({ map: null })
    await ready
    expect(update.mock.calls[0][0].rows.length).toBeGreaterThan(0)
    vi.mocked(api).mockResolvedValueOnce({ map: null })
    await loader.refresh()
    expect(update).toHaveBeenCalledTimes(1)
    vi.mocked(api).mockResolvedValueOnce({ map: [{ id: 'team', label: '新分区', modules: [] }] })
    const next = loader.refresh()
    expect(update).toHaveBeenCalledTimes(1)
    await next
    expect(update).toHaveBeenCalledTimes(2)
    expect(update.mock.calls[1][0].rows[0].label).toBe('新分区')
  })

  it('读取失败后可以重试，退出后不再提交旧请求的结果', async () => {
    const update = vi.fn()
    const loader = createMapLoader(update)
    vi.mocked(api).mockRejectedValueOnce(new Error())
    await loader.refresh()
    expect(update).toHaveBeenCalledWith('failed')
    vi.mocked(api).mockResolvedValueOnce({ map: null })
    await loader.refresh()
    expect(update.mock.calls.at(-1)![0].rows.length).toBeGreaterThan(0)
    vi.mocked(api).mockResolvedValueOnce({})
    await loader.refresh()
    expect(update).toHaveBeenLastCalledWith('failed')
    vi.mocked(api).mockResolvedValueOnce({ map: null })
    const pending = loader.refresh()
    loader.cancel()
    expect(vi.mocked(api).mock.calls.at(-1)?.[3]?.signal?.aborted).toBe(true)
    await pending
    expect(update).toHaveBeenCalledTimes(3)
  })
})
