import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { PolicyPeopleTable } from './PeopleTable'
import { GUEST_ROLE_ID, type AccessPolicy } from './policyFlow'

// sonner 在模块加载时就会访问 document；这里只做静态渲染，用不到 Toast。
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn() } }))

/**
 * 人员名单表的渲染回归（node 环境静态渲染，不执行副作用）：
 * 消息网关页只剩这一张表（白名单 / 黑名单同表），不再有归属角色列、旧卡片与判定说明折叠块；
 * 保存入口由页面经 actions 传到标题右侧。姓名解析是副作用，静态渲染下不执行，表格回落为只显示工号。
 */

const ID = 't00990001'
const OTHER = 't00100001'
const THIRD = 'wx123456'

function policy(patch: Partial<AccessPolicy> = {}): AccessPolicy {
  return { version: 1, people: {}, blocked: [], roles: { guest: { name: '游客', push: { scope: 'reply_only', recipients: [], immediate: false }, capabilities: { agent: false, behaviorPrompt: '' } } }, adminBindings: {}, ...patch }
}

function render(draft: AccessPolicy, saved: AccessPolicy = draft): string {
  return renderToStaticMarkup(createElement(PolicyPeopleTable, { draft, saved, operators: [], update: () => {} }))
}

const count = (html: string, needle: string): number => html.split(needle).length - 1

describe('PolicyPeopleTable', () => {
  it('白名单与黑名单同一张表：人数、工号、状态与各自的可用操作', () => {
    const draft = policy({ people: { [ID]: GUEST_ROLE_ID, [OTHER]: GUEST_ROLE_ID }, blocked: [THIRD] })
    const html = render(draft)
    expect(html).toContain('id="users-people"')
    expect(html).toContain('data-slot="frame"')
    expect(html).toContain('data-slot="data-grid-table"')
    expect(html).toContain('data-slot="data-grid-scroll-area"')
    expect(html).not.toContain('data-slot="card"')
    expect(html).toContain('人员名单')
    expect(html).toContain('新人默认为游客，保存后生效')
    expect(html).toContain('网关')
    expect(count(html, '<table')).toBe(1)
    expect(html).toContain('2 人在白名单')
    expect(html).toContain('1 人在黑名单')
    for (const id of [ID, OTHER, THIRD]) expect(html, id).toContain(id)
    // 白名单：拉黑 + 移除；黑名单：移回白名单 + 解除拉黑
    expect(html).toContain(`aria-label="拉黑 ${ID}"`)
    expect(html).toContain(`aria-label="移除 ${ID}"`)
    expect(html).toContain(`aria-label="解除拉黑 ${THIRD}"`)
    expect(count(html, '>移回白名单</button>')).toBe(1)
    expect(html).not.toContain(`aria-label="拉黑 ${THIRD}"`)
  })

  it('只对草稿里新增的人显示「待保存」', () => {
    const saved = policy({ people: { [ID]: GUEST_ROLE_ID }, blocked: [] })
    const html = render(policy({ people: { [ID]: GUEST_ROLE_ID, [OTHER]: GUEST_ROLE_ID }, blocked: [THIRD] }), saved)
    expect(count(html, '待保存')).toBe(2)
    expect(count(render(policy({ people: { [ID]: GUEST_ROLE_ID } }), saved), '待保存')).toBe(0)
  })

  it('页面不再出现归属角色列、已删除的卡片与判定说明折叠块', () => {
    const html = render(policy({ people: { [ID]: GUEST_ROLE_ID }, blocked: [THIRD] }))
    // 折叠块关闭时内容不进静态标记，所以只认触发器的文案与结构。
    for (const gone of ['归属角色', '群接入', '后台账号绑定', 'MCP 接入', '旧名单迁移预览', '启用群', '新增工号', '收到消息后如何判定']) {
      expect(html, gone).not.toContain(gone)
    }
    expect(html).not.toContain('data-slot="select-trigger"')
    expect(html).not.toContain('data-slot="collapsible-trigger"')
  })

  it('空名单给出添加入口说明；添加人员按钮与状态筛选项常驻', () => {
    const html = render(policy())
    expect(html).toContain('名单暂无人员，点右上角「添加人员」搜索同事或输入工号')
    expect(html).toContain('添加人员')
    expect(count(html, 'data-slot="toggle-group-item"')).toBe(3)
    expect(html).not.toContain('保存权限策略')
  })

  it('actions 操作区渲染在标题操作位、「添加人员」之前；不传时不出现多余按钮', () => {
    const actions = createElement('button', { type: 'button' }, '保存权限策略')
    const html = renderToStaticMarkup(createElement(PolicyPeopleTable, { draft: policy(), saved: policy(), operators: [], update: () => {}, actions }))
    const slot = html.indexOf('data-slot="frame-panel-header"')
    const save = html.indexOf('>保存权限策略</button>')
    const add = html.indexOf('>添加人员</button>')
    expect(slot).toBeGreaterThan(-1)
    expect(save).toBeGreaterThan(slot)
    expect(add).toBeGreaterThan(save)
    // 不传 actions：3 个状态筛选项，加上标题与空态各一个「添加人员」，没有多余的保存 / 重载按钮。
    expect(count(html, '<button')).toBe(6)
    expect(count(render(policy()), '<button')).toBe(5)
  })
})
