/**
 * 运行总览：业务链路口径（纯数据 + 纯函数，供页面渲染与 overview-flow 测试锁定）。
 * 本模块不 import 任何东西，vitest node 环境可直接加载。
 *
 * 口径来源（只读对照，勿在页面里另造规则）：
 * - apps/smbot/src/acl/roles.ts —— 一人一角色：管理员优先于团队成员，名单外一律游客，
 *   群聊/私聊不改变角色；团队已确认职责仅「准入单分析」，其余能力「待归类」。
 * - apps/smbot/src/acl/index.ts —— 入口第一道闸：群白名单「空 = 拒所有群」fail-closed；
 *   黑名单 = 拒绝唤醒（连 FAQ 也不响应）。
 * - apps/smbot/src/session/keys.ts —— 会话按「场所 + 人」分开（dm_{工号} / group_{群}_{工号}），
 *   原路回复：私聊回私聊、A 群回 A 群，会话不串台。
 * - 任务书 01《运行总览》—— 面向管理员的业务逻辑模块图，不是技术架构/运维监控图。
 */

/** 品牌名：全站统一，接口失败时的静态降级值。 */
export const BRAND_NAME = '服务经理Bot'

/** 五段链路的节点 id（顺序即业务顺序）。 */
export type StageId = 'message' | 'gate' | 'roles' | 'tasks' | 'reply'

export interface StageLink {
  /** 站内路由（只链接，不在本页复制编辑器）。 */
  path: '/users' | '/system'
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
      '私聊：直接给服务经理Bot 发消息。',
      '群聊：在群里 @服务经理Bot；没有 @ 到的群消息只旁观、不接话。',
    ],
  },
  {
    id: 'gate',
    step: 2,
    title: '先过接入名单这道闸',
    summary: '消息进来先看名单：名单决定服务经理Bot 要不要回应，宁可少接、不可乱接。',
    points: [
      '群白名单：只有登记过的群才回应；名单一个都没填时，所有群都不接话（空名单 = 拒所有群）。',
      '黑名单：被拉黑的人发消息一律拒绝唤醒——只回一句『没有权限』，连 FAQ 问答也不提供。',
      '私聊默认接得进来，但被拉黑的人同样拒绝唤醒、只回『没有权限』。',
      '名单调整在「用户配置」里做，本页只看不动。',
    ],
    links: [{ path: '/users', label: '去用户配置看名单' }],
  },
  {
    id: 'roles',
    step: 3,
    title: '按发送人工号分角色',
    summary: '每个同事只有一个角色，由这条消息的发送人工号认定；私聊还是群聊不改变角色。',
    points: [
      '先查管理员名单：在名单里 → 管理员。',
      '再查团队成员名单：在名单里 → 团队成员；同一工号同时出现在两份名单属配置问题，按管理员算。',
      '两份名单都不在 → 游客（默认身份）。',
    ],
    links: [{ path: '/users', label: '去用户配置看角色名单' }],
  },
  {
    id: 'tasks',
    step: 4,
    title: '各角色能办的事',
    summary: '角色决定服务经理Bot 接下来替他做什么，边界见下面三张角色卡。',
    points: [
      '游客：只提供已发布 FAQ 问答。',
      '团队成员：已确认的职责目前仅「准入单分析」（WeITSM 业务系统的准入单，入口待上线）；其它能力一律「待归类」，未开放。',
      '管理员：覆盖团队成员的全部职责，并可接受上级交办——本机执行、定时安排、对外派发，每一项都留有审计记录可查。',
    ],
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

/** 角色卡：能力边界以「已开放 / 已确认·入口待上线 / 待归类」三态区分，后两态均未开放，绝不标成已开放。 */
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
 * 角色认定（口径镜像 acl/roles.ts 的 resolveRole，仅供总览展示/测试锁定，不参与后端判定）：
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
