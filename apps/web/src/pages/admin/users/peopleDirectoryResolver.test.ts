import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import type { PushEmployee, PushLookupResult } from '../push/pushApi'
import { PeopleDirectoryResolver, type PeopleDirectoryState } from './peopleDirectoryResolver'

/**
 * 人员名单姓名批量解析的离线回归（node 环境，不渲染组件、不发网络请求，账号全部合成）：
 * 限时负缓存、每批保留成功结果、在途请求不并发、remember 即时更新、人工刷新可恢复。
 */

const ID = 't00990001'
const OTHER = 't00990002'
const THIRD = 'wx990003'
const TTL = 60_000

const person = (account: string, name = `姓名-${account}`): PushEmployee => ({ account, name, employeeNo: '', department: '' })
const labels = (state: PeopleDirectoryState) => [...state.people].map(([id, employee]) => `${id}:${employee.name}`).sort()
const list = (...ids: string[]) => ids.join('\n')
const unavailable = () => new ApiError('员工目录暂不可用', 503, 'directory_unavailable')
const accountsOf = (calls: readonly Call[]) => calls.map(call => call.accounts)
/** 501 个合成工号（x00990000–x00990500）：刚好超过单批上限一批。 */
const many = Array.from({ length: 501 }, (_, i) => `x0099${String(i).padStart(4, '0')}`)

interface Call {
  accounts: string[]
  signal: AbortSignal | undefined
  resolve: (result: PushLookupResult) => void
  reject: (error: unknown) => void
}

/** 假的批量解析请求：每次调用登记一笔，由测试决定何时成功 / 失败。 */
function setup(opts: { negativeTtlMs?: number } = {}) {
  let now = 1_000_000
  const calls: Call[] = []
  const states: PeopleDirectoryState[] = []
  const lookup = vi.fn((accounts: string[], signal?: AbortSignal) => new Promise<PushLookupResult>((resolve, reject) => {
    calls.push({ accounts, signal, resolve, reject })
  }))
  const resolver = new PeopleDirectoryResolver({
    lookup, onChange: state => states.push(state), now: () => now, negativeTtlMs: opts.negativeTtlMs ?? TTL,
  })
  /** 等在途的微任务收尾（请求完成后的重算与补查都在微任务里）。 */
  const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0))
  return { resolver, calls, states, settle, advance: (ms: number) => { now += ms } }
}

describe('PeopleDirectoryResolver：按工号批量解析姓名', () => {
  it('只查缓存里没有的工号；查无此人进入限时负缓存，期间改名单不再请求', async () => {
    const f = setup()
    f.resolver.resolve(list(ID, OTHER, THIRD))
    expect(accountsOf(f.calls)).toEqual([[ID, OTHER, THIRD]])
    expect(f.resolver.state.status).toBe('loading')
    f.calls[0]!.resolve({ employees: [person(ID), person(OTHER)], unresolved: [THIRD] })
    await f.settle()
    expect(f.resolver.state.status).toBe('ready')
    expect(labels(f.resolver.state)).toEqual([`${ID}:姓名-${ID}`, `${OTHER}:姓名-${OTHER}`])
    // 同一份名单再评估：不发请求，也不重复回调
    const seen = f.states.length
    f.resolver.resolve(list(ID, OTHER, THIRD))
    expect(f.calls).toHaveLength(1)
    expect(f.states).toHaveLength(seen)
    // 移除、再加回已查到的人：只动缓存，不发请求
    f.resolver.resolve(list(ID, THIRD))
    f.resolver.resolve(list(OTHER, THIRD, ID))
    expect(f.calls).toHaveLength(1)
    expect(labels(f.resolver.state)).toEqual([`${ID}:姓名-${ID}`, `${OTHER}:姓名-${OTHER}`])
  })

  it('负缓存到期后，下一次 resolve 只补查过期的工号', async () => {
    const f = setup()
    f.resolver.resolve(list(ID, THIRD))
    f.calls[0]!.resolve({ employees: [person(ID)], unresolved: [THIRD] })
    await f.settle()
    f.advance(TTL - 1)
    f.resolver.resolve(list(THIRD, ID))
    expect(f.calls).toHaveLength(1)
    f.advance(1)
    f.resolver.resolve(list(ID, THIRD))
    expect(f.calls).toHaveLength(2)
    expect(f.calls[1]!.accounts).toEqual([THIRD])
    f.calls[1]!.resolve({ employees: [person(THIRD)], unresolved: [] })
    await f.settle()
    expect(labels(f.resolver.state)).toEqual([`${ID}:姓名-${ID}`, `${THIRD}:姓名-${THIRD}`])
  })

  it('负缓存时长为 0：请求收尾不重查没查到的人，下一次 resolve 才补查', async () => {
    const f = setup({ negativeTtlMs: 0 })
    f.resolver.resolve(list(ID, THIRD))
    f.calls[0]!.resolve({ employees: [person(ID)], unresolved: [THIRD] })
    await f.settle()
    expect(f.calls).toHaveLength(1)
    expect(f.resolver.state.status).toBe('ready')
    expect(labels(f.resolver.state)).toEqual([`${ID}:姓名-${ID}`])
    // 时长为 0：每次评估名单都重新补查没查到的人，但只在评估时发生，收尾不再追加
    f.resolver.resolve(list(ID, THIRD))
    expect(f.calls).toHaveLength(2)
    expect(f.calls[1]!.accounts).toEqual([THIRD])
    f.calls[1]!.resolve({ employees: [], unresolved: [THIRD] })
    await f.settle()
    expect(f.calls).toHaveLength(2)
    expect(f.resolver.state.status).toBe('ready')
  })

  it('多批耗时超过负缓存时长：每批结束即展示，收尾不重查，下一次 resolve 才补查过期的人', async () => {
    const f = setup()
    const key = list(...many)
    f.resolver.resolve(key)
    expect(accountsOf(f.calls).map(accounts => accounts.length)).toEqual([500])
    // 第一批只查到前 250 个，其余进入负缓存
    f.calls[0]!.resolve({ employees: many.slice(0, 250).map(account => person(account)), unresolved: many.slice(250) })
    await f.settle()
    // 第一批查到的人不必等全部完成就已展示，第二批紧接着发出
    expect(f.resolver.state.status).toBe('loading')
    expect(f.resolver.state.people.size).toBe(250)
    expect(f.calls).toHaveLength(2)
    expect(f.calls[1]!.accounts).toEqual([many[500]])
    // 第二批返回前，第一批的负缓存已经到期：收尾也不重查
    f.advance(TTL + 1)
    f.calls[1]!.resolve({ employees: [person(many[500]!)], unresolved: [] })
    await f.settle()
    expect(f.calls).toHaveLength(2)
    expect(f.resolver.state.status).toBe('ready')
    expect(f.resolver.state.people.size).toBe(251)
    // 下一次评估名单：只补查那 250 个已到期的
    f.resolver.resolve(key)
    expect(f.calls).toHaveLength(3)
    expect(f.calls[2]!.accounts).toEqual(many.slice(250, 500))
  })

  it('超过单批上限：每批成功即入缓存，后续批次失败时已查到的姓名保留；刷新只补查没查到的', async () => {
    const f = setup()
    const key = list(...many)
    f.resolver.resolve(key)
    f.calls[0]!.resolve({ employees: many.slice(0, 500).map(account => person(account)), unresolved: [] })
    await f.settle()
    expect(f.calls).toHaveLength(2)
    expect(f.calls[1]!.accounts).toEqual([many[500]])
    f.calls[1]!.reject(unavailable())
    await f.settle()
    expect(f.resolver.state).toMatchObject({ status: 'unavailable', error: '员工目录暂不可用', errorCode: 'directory_unavailable' })
    expect(f.resolver.state.people.size).toBe(500)
    f.resolver.refresh()
    f.resolver.resolve(key)
    expect(f.calls).toHaveLength(3)
    expect(f.calls[2]!.accounts).toEqual([many[500]])
    f.calls[2]!.resolve({ employees: [person(many[500]!)], unresolved: [] })
    await f.settle()
    expect(f.resolver.state.status).toBe('ready')
    expect(f.resolver.state.people.size).toBe(501)
  })

  it('在途请求不并发：名单中途变化时等它完成，再只补查新增的工号，中间不闪现 ready', async () => {
    const f = setup()
    f.resolver.resolve(list(ID, OTHER))
    f.resolver.resolve(list(ID, OTHER, THIRD))
    expect(f.calls).toHaveLength(1)
    expect(f.resolver.state.status).toBe('loading')
    f.calls[0]!.resolve({ employees: [person(ID), person(OTHER)], unresolved: [] })
    await f.settle()
    // 第一段查到的人已经展示，第二段只补查新增的一个
    expect(f.calls).toHaveLength(2)
    expect(f.calls[1]!.accounts).toEqual([THIRD])
    expect(f.resolver.state.status).toBe('loading')
    expect(labels(f.resolver.state)).toHaveLength(2)
    f.calls[1]!.resolve({ employees: [person(THIRD)], unresolved: [] })
    await f.settle()
    expect(f.calls).toHaveLength(2)
    expect(labels(f.resolver.state)).toHaveLength(3)
    // 唯一一次非 loading 的状态就是最后的 ready
    expect(f.states.map(state => state.status).filter(status => status !== 'loading')).toEqual(['ready'])
    expect(f.resolver.state.status).toBe('ready')
  })

  it('目录不可用后不再自动请求；人工刷新清掉失败锁并只补查未解析的工号', async () => {
    const f = setup()
    f.resolver.resolve(list(ID, OTHER))
    f.calls[0]!.reject(unavailable())
    await f.settle()
    expect(f.resolver.state).toMatchObject({ status: 'unavailable', errorCode: 'directory_unavailable' })
    // 失败期间改名单：不打注定失败的请求
    f.resolver.resolve(list(ID, OTHER, THIRD))
    expect(f.calls).toHaveLength(1)
    expect(f.resolver.state.status).toBe('unavailable')
    f.resolver.refresh()
    f.resolver.resolve(list(ID, OTHER, THIRD))
    expect(f.calls).toHaveLength(2)
    expect(f.calls[1]!.accounts).toEqual([ID, OTHER, THIRD])
    f.calls[1]!.resolve({ employees: [person(ID), person(OTHER), person(THIRD)], unresolved: [] })
    await f.settle()
    expect(f.resolver.state.status).toBe('ready')
    expect(labels(f.resolver.state)).toHaveLength(3)
  })

  it('人工刷新时在途请求被取代：旧请求迟到的结果不改变状态', async () => {
    const f = setup()
    f.resolver.resolve(list(ID))
    f.resolver.refresh()
    f.resolver.resolve(list(ID))
    expect(f.calls).toHaveLength(2)
    expect(f.calls[0]!.signal?.aborted).toBe(true)
    f.calls[0]!.reject(unavailable())
    await f.settle()
    expect(f.resolver.state.status).toBe('loading')
    f.calls[1]!.resolve({ employees: [person(ID)], unresolved: [] })
    await f.settle()
    expect(f.resolver.state.status).toBe('ready')
  })

  it('remember：名单里已有的人立即显示新姓名；数据没变时不回调；不因此发请求', async () => {
    const f = setup()
    f.resolver.resolve(list(ID))
    f.calls[0]!.resolve({ employees: [person(ID, '旧名')], unresolved: [] })
    await f.settle()
    const seen = f.states.length
    const after = person(ID, '新名')
    f.resolver.remember([after])
    expect(f.resolver.state.status).toBe('ready')
    expect(f.resolver.state.people.get(ID)).toBe(after)
    expect(f.states).toHaveLength(seen + 1)
    // 同一份登记、不在名单里的人：都不触发回调
    f.resolver.remember([after])
    f.resolver.remember([person(THIRD)])
    expect(f.states).toHaveLength(seen + 1)
    // 之后把 THIRD 加进名单：直接有姓名，不发请求
    f.resolver.resolve(list(ID, THIRD))
    expect(f.calls).toHaveLength(1)
    expect(labels(f.resolver.state)).toEqual([`${ID}:新名`, `${THIRD}:姓名-${THIRD}`])
  })

  it('remember 不清理到期的负缓存：过期的人留到下一次 resolve 才补查', async () => {
    const f = setup()
    f.resolver.resolve(list(ID, THIRD))
    f.calls[0]!.resolve({ employees: [person(ID)], unresolved: [THIRD] })
    await f.settle()
    f.advance(TTL + 1)
    f.resolver.remember([person(ID, '新名')])
    expect(f.calls).toHaveLength(1)
    expect(f.resolver.state.status).toBe('ready')
    expect(f.resolver.state.people.get(ID)?.name).toBe('新名')
    f.resolver.resolve(list(ID, THIRD))
    expect(f.calls).toHaveLength(2)
    expect(f.calls[1]!.accounts).toEqual([THIRD])
  })

  it('请求在途时 remember：当前展示立即更新，这一批迟到的旧结果不覆盖它', async () => {
    const f = setup()
    f.resolver.resolve(list(ID, OTHER))
    const fresh = person(ID, '检索到的新名')
    f.resolver.remember([fresh])
    expect(f.resolver.state.status).toBe('loading')
    expect(f.resolver.state.people.get(ID)).toBe(fresh)
    f.calls[0]!.resolve({ employees: [person(ID), person(OTHER)], unresolved: [] })
    await f.settle()
    expect(f.resolver.state.status).toBe('ready')
    expect(f.resolver.state.people.get(ID)).toBe(fresh)
    expect(labels(f.resolver.state)).toEqual([`${ID}:检索到的新名`, `${OTHER}:姓名-${OTHER}`])
  })

  it('取消（卸载）后不再回调、迟到的结果不写入；之后可重新解析', async () => {
    const f = setup()
    f.resolver.resolve(list(ID))
    const signal = f.calls[0]!.signal
    f.resolver.cancel()
    expect(signal?.aborted).toBe(true)
    const seen = f.states.length
    f.calls[0]!.resolve({ employees: [person(ID)], unresolved: [] })
    await f.settle()
    expect(f.states).toHaveLength(seen)
    f.resolver.resolve(list(ID))
    expect(f.calls).toHaveLength(2)
    f.calls[1]!.resolve({ employees: [person(ID)], unresolved: [] })
    await f.settle()
    expect(f.resolver.state.status).toBe('ready')
    expect(labels(f.resolver.state)).toEqual([`${ID}:姓名-${ID}`])
  })

  it('接口不存在（404）记为不支持：静默回落为只显示工号，改名单与刷新都不再请求', async () => {
    const f = setup()
    f.resolver.resolve(list(ID))
    f.calls[0]!.reject(new ApiError('Not Found', 404))
    await f.settle()
    expect(f.resolver.state).toMatchObject({ status: 'unsupported', error: '', errorCode: '' })
    f.resolver.resolve(list(ID, OTHER))
    f.resolver.refresh()
    f.resolver.resolve(list(ID, OTHER))
    expect(f.calls).toHaveLength(1)
    expect(f.resolver.state.status).toBe('unsupported')
  })

  it('空名单为 idle 且不发请求；名单清空后再出现仍用缓存', async () => {
    const f = setup()
    f.resolver.resolve('')
    expect(f.resolver.state).toEqual({ status: 'idle', people: new Map(), error: '', errorCode: '' })
    expect(f.calls).toHaveLength(0)
    expect(f.states).toHaveLength(0)
    f.resolver.resolve(list(ID))
    f.calls[0]!.resolve({ employees: [person(ID)], unresolved: [] })
    await f.settle()
    f.resolver.resolve('')
    expect(f.resolver.state.status).toBe('idle')
    expect(f.resolver.state.people.size).toBe(0)
    f.resolver.resolve(list(ID))
    expect(f.calls).toHaveLength(1)
    expect(f.resolver.state.status).toBe('ready')
    expect(labels(f.resolver.state)).toEqual([`${ID}:姓名-${ID}`])
  })

  it('重复出现的工号只查一次', () => {
    const f = setup()
    f.resolver.resolve(list(ID, ID, OTHER, ID))
    expect(accountsOf(f.calls)).toEqual([[ID, OTHER]])
  })
})
