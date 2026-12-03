import { ADMIN_PERMISSION_LINKS } from '../../../lib/router'

/**
 * 运行总览：业务链路说明与旧版兼容角色卡（纯数据 + 纯函数）。
 * 现行接入与角色说明对照 chat/pipeline.ts、acl/access-policy.ts。
 * 旧版角色卡与角色判定镜像对照 acl/roles.ts，仅用于说明兼容链路。
 * 会话与回复去向对照 session/keys.ts。
 */

/** 品牌名：全站统一，接口失败时的静态降级值。 */
export const BRAND_NAME = '服务经理Bot'

/** 五段链路的节点 id（顺序即业务顺序）。 */
export type StageId = 'message' | 'gate' | 'roles' | 'tasks' | 'reply'

export interface StageLink {
  /** 站内路由（只链接，不在本页复制编辑器）。 */
  path: (typeof ADMIN_PERMISSION_LINKS)[keyof typeof ADMIN_PERMISSION_LINKS]
  label: string
}

export interface FlowStage {
  id: StageId
  step: number
  title: string
  summary: string
  points: string[]
  links?: StageLink[]
}

/** 五段链路：WeLink 消息 → 接入控制 → 角色分流 → 后续任务 → 原路回复。 */
export const FLOW_STAGES: FlowStage[] = [
  {
    id: 'message',
    step: 1,
    title: '同事在 WeLink 发消息',
    summary: '同事在 WeLink 里找到服务经理Bot，用两种方式说话。',
    points: [
      '私聊：直接给服务经理Bot 发消息，通过来源与工号校验后查人员名单。',
      '群聊须有经验证的单独 @服务经理Bot 才可能触发回应。没有经验证的 @ 时静默忽略，不进入上下文。',
    ],
  },
  {
    id: 'gate',
    step: 2,
    title: '先过接入名单这道闸',
    summary: '消息进来先看名单：名单决定服务经理Bot 要不要回应，宁可少接、不可乱接。',
    points: [
      '群白名单：只有登记过的群能通过名单检查。空名单时，所有群都不接话（空名单 = 拒所有群）。',
      '权限策略全局黑名单：命中后消息静默拦截，不回复，也不进入 FAQ 或其他能力处理。',
      '只有加入「启用群列表」的群才会接入；未启用的群一律静默。',
    ],
    links: [{ path: ADMIN_PERMISSION_LINKS.accessLists, label: '去权限配置查看用户配置' }],
  },
  {
    id: 'roles',
    step: 3,
    title: '按发送人工号分角色',
    summary: '人员白名单给每个工号分配一个角色。私聊或群聊不改变角色。',
    points: [
      '权限策略内置管理员和游客，也支持自定义角色。旧版 team 不再授予权限。',
      '名单外工号不会自动获得游客角色。',
    ],
    links: [{ path: ADMIN_PERMISSION_LINKS.people, label: '去权限配置查看用户配置' }],
  },
  {
    id: 'tasks',
    step: 4,
    title: '按角色能力处理',
    summary: '服务经理Bot 按发送人角色的能力配置处理请求。',
    points: [
      'Agent、定时任务、工具和工作区权限以角色能力配置为准。',
      '主动推送在「角色配置」中按角色配置范围。',
    ],
    links: [{ path: ADMIN_PERMISSION_LINKS.roleCapabilities, label: '去权限配置查看角色配置' }],
  },
  {
    id: 'reply',
    step: 5,
    title: '原路回复',
    summary: '办完的事，回答从哪来回哪去，不同会话之间不串台。',
    points: [
      '私聊里问的，回到那场私聊；A 群里问的，回到 A 群。',
      '会话按「场所 + 人」分开记账：同一个人在不同群的对话互不混淆，别人也看不到他的私聊内容。',
    ],
  },
]

/** 旧版角色参考卡，保留原有能力说明与三态标记。 */
export type RoleKey = 'guest' | 'team' | 'admin'
export type CapabilityStatus = 'open' | 'confirmed' | 'pending'

export interface RoleCapability {
  name: string
  /** open = 已开放；confirmed = 已确认职责但入口待上线（未开放）；pending = 待归类（未开放）。 */
  status: CapabilityStatus
  note: string
}

export interface RoleCard {
  key: RoleKey
  name: string
  rule: string
  capabilities: RoleCapability[]
}

export const ROLE_CARDS: RoleCard[] = [
  {
    key: 'guest',
    name: '游客',
    rule: '两份名单都不在的同事（默认身份）',
    capabilities: [
      { name: '已发布 FAQ 问答', status: 'open', note: '问已发布 FAQ 范围内的问题，直接给答案；没收录的会明确告知' },
    ],
  },
  {
    key: 'team',
    name: '团队成员',
    rule: '工号在团队成员名单里（且不在管理员名单）',
    capabilities: [
      { name: '已发布 FAQ 问答', status: 'open', note: '与游客一致，FAQ 命中的问题直接引用' },
      { name: '准入单分析', status: 'confirmed', note: 'WeITSM 业务系统：唯一已确认职责，入口待上线' },
      { name: '日志分析、定时、监听等现网能力', status: 'pending', note: '一律「待归类」，未对团队成员开放，待管理员确认归类后再放开' },
    ],
  },
  {
    key: 'admin',
    name: '管理员',
    rule: '工号在管理员名单里（优先于团队成员名单）',
    capabilities: [
      { name: '团队成员的全部职责', status: 'open', note: '覆盖团队成员能办的事（FAQ 问答等）' },
      { name: '上级交办：本机执行', status: 'open', note: '留有审计记录，可查' },
      { name: '上级交办：定时安排', status: 'open', note: '留有审计记录，可查' },
      { name: '上级交办：对外派发', status: 'open', note: '留有审计记录，可查' },
    ],
  },
]

/**
 * 旧版角色认定镜像（acl/roles.ts 的 resolveRole，仅供兼容说明测试）：
 * 管理员优先于团队成员；名单外（含无工号）一律游客；比较前去空白并忽略大小写。
 */
export function resolveRoleMirror(sender: unknown, admins: Iterable<unknown>, teamMembers: Iterable<unknown>): RoleKey {
  const id = String(sender ?? '').trim().toLowerCase()
  if (!id) return 'guest'
  const hit = (list: Iterable<unknown>) => {
    for (const x of list) if (String(x ?? '').trim().toLowerCase() === id) return true
    return false
  }
  if (hit(admins)) return 'admin'
  if (hit(teamMembers)) return 'team'
  return 'guest'
}

/**
 * 会话键（口径镜像 session/keys.ts 的 writableConvKey）：私聊 dm_{工号}，群 group_{群}_{工号}。
 * 同一个人在不同场所的会话键不同 → 回复不会串台。
 */
export function convKeyMirror(kind: 'dm' | 'group', place: string, person: string): string {
  const p = person.trim().toLowerCase()
  return kind === 'dm' ? `dm_${p}` : `group_${place.trim().toLowerCase()}_${p}`
}

/** 回复去向（口径镜像 session/keys.ts 的 replyTarget 语义）：私聊回私聊，A 群回 A 群。 */
export function replyRouteMirror(kind: 'dm' | 'group', place: string): string {
  return kind === 'dm' ? '回到那场私聊' : `回到 ${place} 群`
}

/** 显示名：接口拿不到（失败/为空）时降级为静态品牌名，不阻塞页面。 */
export function displayNameOrFallback(name: unknown): string {
  const s = typeof name === 'string' ? name.trim() : ''
  return s || BRAND_NAME
}
