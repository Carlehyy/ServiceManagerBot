import { describe, expect, it } from 'vitest'
import {
  BRAND_NAME, FLOW_STAGES, ROLE_CARDS,
  convKeyMirror, displayNameOrFallback, replyRouteMirror, resolveRoleMirror,
} from './overview-flow'

/** 运行总览链路口径锁定（纯数据/纯函数，不渲染组件）。口径来源见 overview-flow.ts 头注。 */
/* 「待归类」「已确认·入口待上线」能力在任何用例中都不得断言为已开放（status=open）。 */

describe('运行总览：五段链路齐备', () => {
  it('五段节点齐备且按业务顺序排列', () => {
    expect(FLOW_STAGES.map((s) => s.id)).toEqual(['message', 'gate', 'roles', 'tasks', 'reply'])
    expect(FLOW_STAGES.map((s) => s.step)).toEqual([1, 2, 3, 4, 5])
  })

  it('每段都有标题与说明（页面不出现空节点）', () => {
    for (const s of FLOW_STAGES) {
      expect(s.title.trim()).not.toBe('')
      expect(s.summary.trim()).not.toBe('')
      expect(s.points.length).toBeGreaterThan(0)
    }
  })
})

describe('运行总览：现行接入控制', () => {
  const message = FLOW_STAGES.find((s) => s.id === 'message')!
  const gate = FLOW_STAGES.find((s) => s.id === 'gate')!

  it('群消息没有经验证的 @ 时静默忽略，不进入上下文', () => {
    const text = message.points.join('\n')
    expect(text).toContain('没有经验证的 @ 时静默忽略')
    expect(text).toContain('不进入上下文')
  })

  it('群白名单「空 = 拒所有群」fail-closed', () => {
    const text = [gate.summary, ...gate.points].join('\n')
    expect(text).toContain('所有群都不接话')
    expect(text).toContain('空名单 = 拒所有群')
  })

  it('全局黑名单静默拦截，连 FAQ 也不响应', () => {
    const text = [gate.summary, ...gate.points].join('\n')
    expect(text).toContain('全局黑名单')
    expect(text).toContain('静默拦截，不回复')
    expect(text).toContain('不进入 FAQ')
    expect(text).not.toContain('没有权限')
  })
})

describe('运行总览：角色分流口径（一人一角色）', () => {
  const roles = FLOW_STAGES.find((s) => s.id === 'roles')!

  it('现行角色由白名单分配，私聊或群聊不改变角色', () => {
    expect(roles.summary).toContain('人员白名单给每个工号分配一个角色')
    expect(roles.summary).toContain('不改变角色')
    expect(roles.points.join('\n')).toContain('旧版 team 不再授予权限')
  })

  it('旧版名单兼容：管理员优先于团队成员，名单外为游客，工号比较忽略大小写与空白', () => {
    expect(resolveRoleMirror('w001', ['w001'], ['w001'])).toBe('admin')
    expect(resolveRoleMirror('w002', ['w001'], ['w002'])).toBe('team')
    expect(resolveRoleMirror('w003', ['w001'], ['w002'])).toBe('guest')
    expect(resolveRoleMirror('  W001 ', ['w001'], [])).toBe('admin')
    expect(resolveRoleMirror('', ['w001'], ['w002'])).toBe('guest')
    expect(resolveRoleMirror(undefined, ['w001'], ['w002'])).toBe('guest')
  })
})

describe('运行总览：权限配置入口', () => {
  it('接入、角色分流和任务说明分别链接到对应区块', () => {
    expect(FLOW_STAGES.find((s) => s.id === 'gate')?.links?.[0]?.path).toBe('/users#users-access-lists')
    expect(FLOW_STAGES.find((s) => s.id === 'roles')?.links?.[0]?.path).toBe('/users#users-people')
    expect(FLOW_STAGES.find((s) => s.id === 'tasks')?.links?.[0]?.path).toBe('/users#users-role-capabilities')
  })
})

describe('运行总览：旧版三角色能力参考', () => {
  const guest = ROLE_CARDS.find((r) => r.key === 'guest')!
  const team = ROLE_CARDS.find((r) => r.key === 'team')!
  const admin = ROLE_CARDS.find((r) => r.key === 'admin')!

  it('游客 = 仅已发布 FAQ 问答', () => {
    expect(guest.capabilities.map((c) => c.name)).toEqual(['已发布 FAQ 问答'])
    for (const c of guest.capabilities) expect(c.status).toBe('open')
  })

  it('团队成员 = FAQ 与游客一致 + 仅「准入单分析」已确认（入口待上线），其余一律「待归类」且绝不断言为已开放', () => {
    expect(team.capabilities.filter((c) => c.status === 'open').map((c) => c.name))
      .toEqual(['已发布 FAQ 问答'])
    // 准入单分析：独立三态 confirmed（已确认·入口待上线），不混入「待归类」
    const confirmed = team.capabilities.filter((c) => c.status === 'confirmed')
    expect(confirmed.map((c) => c.name)).toEqual(['准入单分析'])
    for (const c of confirmed) expect(c.note).toContain('待上线')
    // 「待归类」只用于其余现网能力，且绝不能断言为已开放
    const pending = team.capabilities.filter((c) => c.status === 'pending')
    expect(pending.map((c) => c.name)).toEqual(['日志分析、定时、监听等现网能力'])
    for (const c of pending) expect(c.note).toContain('待归类')
    // 含「待归类」口径的能力必为 pending（不得标 open/confirmed）
    for (const c of team.capabilities) {
      if (c.note.includes('待归类') || c.name.includes('待归类')) expect(c.status).toBe('pending')
    }
  })

  it('管理员 = 覆盖团队职责 + 接受上级交办（本机执行/定时安排/对外派发），均须可审计', () => {
    expect(admin.capabilities[0]!.name).toBe('团队成员的全部职责')
    expect(admin.capabilities[0]!.note).toContain('覆盖')
    const assigned = admin.capabilities.filter((c) => c.name.startsWith('上级交办'))
    expect(assigned.map((c) => c.name)).toEqual([
      '上级交办：本机执行',
      '上级交办：定时安排',
      '上级交办：对外派发',
    ])
    for (const c of assigned) expect(c.note).toContain('审计')
  })

  it('三张角色卡齐全（一人一角色：guest/team/admin）', () => {
    expect(ROLE_CARDS.map((r) => r.key)).toEqual(['guest', 'team', 'admin'])
  })
})

describe('运行总览：原路回复口径（会话不串台）', () => {
  const reply = FLOW_STAGES.find((s) => s.id === 'reply')!

  it('页面口径写明：私聊回私聊、A 群回 A 群', () => {
    const text = [reply.summary, ...reply.points].join('\n')
    expect(text).toContain('回到那场私聊')
    expect(text).toContain('回到 A 群')
    expect(text).toContain('不串台')
  })

  it('会话键按「场所 + 人」区分：同一个人私聊/不同群互不混淆', () => {
    expect(convKeyMirror('dm', '', 'w001')).toBe('dm_w001')
    expect(convKeyMirror('group', 'A', 'w001')).toBe('group_a_w001')
    expect(convKeyMirror('group', 'B', 'w001')).toBe('group_b_w001')
    expect(convKeyMirror('dm', '', 'w001')).not.toBe(convKeyMirror('group', 'A', 'w001'))
    expect(convKeyMirror('group', 'A', 'w001')).not.toBe(convKeyMirror('group', 'A', 'w002'))
  })

  it('回复去向：私聊回私聊，A 群回 A 群', () => {
    expect(replyRouteMirror('dm', '')).toBe('回到那场私聊')
    expect(replyRouteMirror('group', 'A')).toBe('回到 A 群')
  })
})

describe('运行总览：品牌与只读状态降级', () => {
  it('品牌统一「服务经理Bot」', () => {
    expect(BRAND_NAME).toBe('服务经理Bot')
  })

  it('显示名接口失败/为空时降级为静态品牌名', () => {
    expect(displayNameOrFallback(null)).toBe('服务经理Bot')
    expect(displayNameOrFallback('')).toBe('服务经理Bot')
    expect(displayNameOrFallback('   ')).toBe('服务经理Bot')
    expect(displayNameOrFallback(undefined)).toBe('服务经理Bot')
    expect(displayNameOrFallback('小助手')).toBe('小助手')
  })
})
