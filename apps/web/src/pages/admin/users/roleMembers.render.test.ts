import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RoleMembersSection } from './RoleMembers'
import { GUEST_ROLE_ID, type AccessPolicy } from './policyFlow'
import type { PushEmployee } from '../push/pushApi'

// sonner 在模块加载时就会访问 document；这里只做静态渲染，用不到 Toast。
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn() } }))

/**
 * 姓名解析是副作用，静态渲染下不会执行：把目录 hook 换成按用例切换状态的替身，
 * 用来锁定「目录不可用 / 未接入时只显示工号并给出提示」的降级口径。
 */
const directory = vi.hoisted(() => ({
  state: { status: 'idle', people: new Map<string, never>(), error: '', errorCode: '' } as {
    status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'unsupported'
    people: ReadonlyMap<string, PushEmployee>
    error: string
    errorCode: string
  },
  refresh: vi.fn(),
}))
vi.mock('./usePeopleDirectory', () => ({
  usePeopleDirectory: () => ({ ...directory.state, refresh: directory.refresh, remember: () => {} }),
}))

/**
 * 角色成员区的渲染回归（node 环境静态渲染，不执行副作用）：
 * 候选只取已保存白名单——未保存的新人不能分配角色（服务端首存一律游客），界面要说明先保存；
 * 目录不可用时成员回落为只显示工号并给出重试。工号均为合成值，不是真实账号。
 */

const ID = 't00990001'
const OTHER = 't00100001'
const NEWCOMER = 'wx00990002'
const SAVED = [ID, OTHER]

function policy(patch: Partial<AccessPolicy> = {}): AccessPolicy {
  return {
    version: 1,
    people: {},
    blocked: [],
    roles: {
      guest: { name: '游客', push: { scope: 'reply_only', recipients: [], immediate: false }, capabilities: { agent: false, behaviorPrompt: '' } },
      reviewer: { name: '复核员', push: { scope: 'reply_only', recipients: [], immediate: false }, capabilities: { agent: true, behaviorPrompt: '' } },
    },
    adminBindings: {},
    ...patch,
  }
}

function render(draft: AccessPolicy, roleId: string, savedWhitelist: readonly string[] = SAVED): string {
  return renderToStaticMarkup(createElement(RoleMembersSection, { draft, update: () => {}, roleId, savedWhitelist }))
}

const setDirectory = (state: Partial<typeof directory.state>) => { directory.state = { ...directory.state, ...state } }
const employee = (account: string, name: string): PushEmployee => ({ account, name, employeeNo: '', department: '' })

afterEach(() => {
  directory.state = { status: 'idle', people: new Map(), error: '', errorCode: '' }
})

describe('RoleMembersSection', () => {
  it('列出本角色成员，每人可移出；可添加成员', () => {
    const html = render(policy({ people: { [ID]: 'reviewer', [OTHER]: GUEST_ROLE_ID } }), 'reviewer')
    expect(html).toContain('成员')
    expect(html).toContain('添加成员')
    expect(html).toContain(ID)
    expect(html).not.toContain(OTHER)
    expect(html).toContain(`aria-label="移出 ${ID}"`)
  })

  it('通用说明指明只从已保存的白名单里选人；全部已保存时不出现待保存提示', () => {
    const html = render(policy({ people: { [ID]: 'reviewer', [OTHER]: GUEST_ROLE_ID } }), 'reviewer')
    expect(html).toContain('从已保存的白名单中选择成员。每人只能加入一个角色，移出后回到游客。')
    expect(html).not.toContain('尚未保存')
  })

  it('有未保存的新人时给出专门提示先保存，新人不出现在成员区', () => {
    const html = render(policy({ people: { [ID]: 'reviewer', [NEWCOMER]: GUEST_ROLE_ID } }), 'reviewer', [ID])
    expect(html).toContain('白名单里还有 1 人尚未保存，保存权限策略后才能加入本角色')
    expect(html).not.toContain(NEWCOMER)
  })

  it('游客是默认角色：只读，不提供添加与移出，也不提示待保存', () => {
    // 没有任何已保存的人：其它角色的人对游客而言都是「未保存候选」，但游客不提供分配，不提示
    const html = render(policy({ people: { [ID]: 'reviewer', [OTHER]: GUEST_ROLE_ID } }), GUEST_ROLE_ID, [])
    expect(html).not.toContain('添加成员')
    expect(html).not.toContain('aria-label="移出')
    expect(html).toContain('都是游客')
    expect(html).toContain(OTHER)
    expect(html).not.toContain(ID)
    expect(html).not.toContain('尚未保存')
  })

  it('没有成员时给出空状态说明', () => {
    expect(render(policy(), 'reviewer')).toContain('暂无成员')
  })

  it('目录不可用：成员回落为只显示工号并给出降级提示与重试，移出操作不受影响', () => {
    setDirectory({ status: 'unavailable', error: '员工目录暂不可用，请稍后再试', errorCode: 'directory_unavailable' })
    const html = render(policy({ people: { [ID]: 'reviewer' } }), 'reviewer')
    expect(html).toContain('员工目录暂不可用，成员暂只显示工号，不影响分配角色')
    expect(html).toContain('员工目录暂不可用，请稍后再试')
    expect(html).toContain('重试')
    expect(html).toContain(ID)
    expect(html).toContain(`aria-label="移出 ${ID}"`)
  })

  it('旧实例未接入员工目录：只显示工号，不提供重试', () => {
    setDirectory({ status: 'unsupported' })
    const html = render(policy({ people: { [ID]: 'reviewer' } }), 'reviewer')
    expect(html).toContain('当前实例未接入员工目录，成员只显示工号')
    expect(html).not.toContain('重试')
    expect(html).toContain(ID)
  })

  it('解析中提示进度；解析完成后显示姓名，没查到的人提示只显示工号', () => {
    setDirectory({ status: 'loading' })
    expect(render(policy({ people: { [ID]: 'reviewer' } }), 'reviewer')).toContain('正在解析姓名…')
    setDirectory({ status: 'ready', people: new Map([[ID, employee(ID, '张三')]]) })
    const html = render(policy({ people: { [ID]: 'reviewer', [OTHER]: GUEST_ROLE_ID } }), 'reviewer')
    expect(html).toContain('张三')
    expect(html).toContain('1 人未查到，只显示工号')
    expect(html).not.toContain('重试')
  })

  it('目录状态还没就绪（初始）时不显示任何目录提示', () => {
    const html = render(policy({ people: { [ID]: 'reviewer' } }), 'reviewer')
    expect(html).not.toContain('重试')
    expect(html).not.toContain('员工目录')
    expect(html).not.toContain('正在解析姓名')
  })
})
