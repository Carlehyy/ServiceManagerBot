import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { Cfg } from '@/lib/botConfig'
import { fetchSystemConfig, putSystemConfig, SystemConfigSection, type SystemConfigState } from './ConfigSection'
import { fetchRuntimeLog, fetchRuntimeStatus, requestPm2Action, RuntimeLogPanel, RuntimeOverview, type Pm2Control } from './RuntimePage'
import { LogSummaryCard, RuntimeStatusCard } from './RuntimeSidebar'
import { USERS_OWNED_CONFIG_KEYS, sectionOf } from './sections'
import { SystemPage } from './SystemPage'

/** 组件静态渲染测试：不启动服务，只校验「标签 / 未保存标记 / 编辑器」的分格结构、空态与真实数据的映射。 */

function render(P: ComponentType<any>, props: Record<string, unknown>) {
  return renderToStaticMarkup(createElement(P, props))
}

const control: Pm2Control = { busy: false, confirm: null, ask: () => {}, cancel: () => {}, run: async () => {} }

describe('接口调用保持不变（不新增接口）', () => {
  it('系统参数、运行状态、日志与 PM2 仍走原有路径与请求形状', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fetchSystemConfig()
      await putSystemConfig({ example_key: 1 })
      await fetchRuntimeStatus()
      await fetchRuntimeLog('admin-audit')
      await requestPm2Action('restart')
    } finally { vi.unstubAllGlobals() }
    expect(calls.map(c => `${c.init?.method} ${c.url}`)).toEqual([
      'GET /api/admin/config',
      'PUT /api/admin/config',
      'GET /api/admin/status',
      'GET /api/admin/logs?source=admin-audit&lines=200',
      'POST /api/admin/pm2',
    ])
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({ values: { example_key: 1 } })
    // PM2 请求仍必须带显式确认，且只有既有动作。
    expect(JSON.parse(String(calls[4].init?.body))).toEqual({ action: 'restart', confirm: true })
  })
})

function configState(patch: Partial<SystemConfigState> = {}): SystemConfigState {
  const cfg: Cfg = {
    note: '接口返回的说明',
    fields: {
      bot_name: { layer: 'L1', hotReload: true, description: '机器人显示名（回复前缀共用）；留空时自动推导', type: 'string' },
      callback_port: { layer: 'L0', hotReload: false, description: 'HTTP 回调端口', type: 'integer' },
      flag: { layer: 'L1', hotReload: true, description: '示例开关', type: 'boolean' },
      mapping: { layer: 'L1', hotReload: true, description: '映射关系', type: 'object' },
      agent_api_key: { layer: 'L0', hotReload: false, description: '密钥', type: 'string' },
    },
    values: { bot_name: '旧值', callback_port: 4181, flag: true, mapping: { a: 1 }, agent_api_key: { secret: true, configured: true } },
    files: { localPresent: false, secretsPresent: true },
  }
  return {
    cfg, error: null,
    draft: { ...cfg.values, bot_name: '新值' },
    q: '', setQ: () => {},
    grouped: { identity: ['bot_name', 'callback_port', 'flag', 'mapping', 'agent_api_key'], feature: [], agentPath: [], secret: [] },
    dirty: ['bot_name'], save: async () => {}, set: () => () => {}, reload: async () => {},
    ...patch,
  }
}

/** 某个定位串往前找到的最近一个开标签（即包裹它的元素）。 */
function openTagBefore(html: string, anchor: string, tag: string) {
  const at = html.indexOf(anchor)
  if (at < 0) throw new Error(`未找到 ${anchor}`)
  const start = html.lastIndexOf(`<${tag}`, at)
  return html.slice(start, html.indexOf('>', start) + 1)
}

/** 某个定位串往前找到的最近一个 div 开标签（即包裹它的网格单元）。 */
const wrapperOf = (html: string, anchor: string) => openTagBefore(html, anchor, 'div')

describe('系统配置页组合', () => {
  it('页头说明、生效说明与保存按钮', () => {
    const html = render(SystemPage, {})
    expect(html).toContain('管理系统参数、L2 文案、运行状态与日志')
    expect(html).toContain('L1 配置保存后约 5 秒生效 · L0 配置需重启服务')
    // 未加载到配置时没有改动，保存按钮存在但禁用。
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*><svg[\s\S]*?<\/svg>保存改动<\/button>/)
    for (const label of ['系统参数', 'L2 文案', '运行与日志']) expect(html).toContain(label)
    // 参数区与侧栏在 ≥ xl 并排，侧栏固定 360px。
    expect(html).toContain('xl:grid-cols-[minmax(0,1fr)_360px]')
  })
})

describe('系统参数字段行：标签 / 未保存标记 / 编辑器分格', () => {
  const html = render(SystemConfigSection, { config: configState() })

  it('字段行使用响应式网格：窄屏两列（键名 | 标记），≥ md 两列（说明 | 编辑器）', () => {
    expect(html).toContain('grid-cols-[minmax(0,1fr)_auto]')
    expect(html).toContain('md:grid-cols-[minmax(0,1fr)_minmax(280px,min(480px,58%))]')
    // 键名可换行不截断，标记独占第 2 列第 1 行。
    expect(openTagBefore(html, 'for="cfg-field-bot_name"', 'label')).toContain('break-all')
    expect(wrapperOf(html, 'L1 · 热加载')).toContain('col-start-2 row-start-1')
  })

  it('键名、层级与未保存标记、编辑器按阅读顺序各占独立网格单元', () => {
    const label = html.indexOf('for="cfg-field-bot_name"')
    const badges = html.indexOf('<div class="col-start-2 row-start-1')
    const desc = html.indexOf('id="cfg-field-bot_name-desc"')
    const input = html.indexOf('id="cfg-field-bot_name"')
    expect(label).toBeGreaterThan(-1)
    expect(badges).toBeGreaterThan(label)
    expect(desc).toBeGreaterThan(badges)
    expect(input).toBeGreaterThan(desc)
    // 未保存标记在标记单元内，不会挤进键名或编辑器。
    expect(html.slice(html.lastIndexOf('<div class="', html.indexOf('未保存')), html.indexOf('未保存'))).toContain('col-start-2 row-start-1')
    expect(wrapperOf(html, 'id="cfg-field-bot_name"')).toContain('md:col-span-1')
  })

  it('层级徽标与未保存标记只按字段 meta 与改动出现', () => {
    expect(html).toContain('L1 · 热加载')
    expect(html).toContain('L0 需重启')
    expect(html).not.toContain('约5秒热加载')
    expect(html.match(/未保存/g)).toHaveLength(1)
  })

  it('说明拆成主句与补充，原文完整保留', () => {
    expect(html).toContain('机器人显示名（回复前缀共用）')
    expect(html).toContain('留空时自动推导')
  })

  it('编辑器与键名关联，开关的原 aria-label 保留', () => {
    expect(html).toMatch(/<label[^>]*for="cfg-field-flag"/)
    expect(html).toMatch(/<button[^>]*role="switch"[^>]*aria-label="flag 开关"/)
    expect(html).toMatch(/<button[^>]*aria-describedby="cfg-field-flag-desc"/)
    expect(html).toMatch(/<input[^>]*type="number"[^>]*value="4181"/)
  })

  it('JSON 编辑器（对象 / 数组）整行展开，不挤在右列', () => {
    const at = html.indexOf('<textarea')
    const wrapper = html.slice(html.lastIndexOf('<div class="', at), at)
    expect(wrapper).toContain('col-span-2')
    expect(wrapper).not.toContain('md:col-span-1')
    expect(html).toMatch(/<textarea[^>]*id="cfg-field-mapping"[^>]*>\{\n  &quot;a&quot;: 1\n\}/)
  })

  it('密钥字段只读：不回显、没有编辑器、没有未保存标记', () => {
    expect(html).toContain('已配置（不回显）')
    expect(html).not.toContain('id="cfg-field-agent_api_key"')
    expect(html).not.toMatch(/<label[^>]*for="cfg-field-agent_api_key"/)
    expect(html).not.toContain('{&quot;secret&quot;')
    expect(html).not.toContain('configured')
  })

  it('搜索无匹配与读取失败时显示空态', () => {
    const empty = render(SystemConfigSection, { config: configState({ q: '不存在的字段', grouped: { identity: [], feature: [], agentPath: [], secret: [] } }) })
    expect(empty).toContain('当前分组没有匹配字段')
    const failed = render(SystemConfigSection, { config: configState({ cfg: null, error: '网络异常' }) })
    expect(failed).toContain('配置读取失败')
    expect(failed).toContain('网络异常')
    expect(failed).toContain('重试')
  })
})

describe('配置页侧栏', () => {
  it('运行状态卡：按 /status 的真实字段显示进程、时长与端口', () => {
    const html = render(RuntimeStatusCard, {
      st: { pm2: { status: 'online', pid: 4321, uptimeSec: 12 * 86400 + 8 * 3600 + 42 * 60 + 16 }, ports: { '4181': true, '3111': true, '4182': true } },
      control,
    })
    expect(html).toContain('运行正常')
    expect(html).toContain('online · PID 4321')
    expect(html).toContain('12 天 08:42:16')
    expect(html).toContain('端口 3111 / 4181 / 4182')
    expect(html).toContain('均在听')
    // 三个既有 PM2 动作，状态读取完成后可用。
    for (const label of ['重启服务', '停止服务', '启动']) expect(html).toContain(label)
    expect(html).not.toContain('disabled=""')
  })

  it('运行状态卡：取不到进程与端口时显示空态，不推断为正常', () => {
    const html = render(RuntimeStatusCard, { st: { pm2: null, pm2Error: '未找到 PM2 应用', ports: {} }, control })
    expect(html).toContain('状态未知')
    expect(html).toContain('未找到 PM2 应用')
    expect(html).toContain('暂无端口探测结果')
    expect(html).not.toContain('运行正常')
  })

  it('运行状态卡：读取中与读取失败', () => {
    const loading = render(RuntimeStatusCard, { st: null, control })
    expect(loading).toContain('animate-pulse')
    expect(loading.match(/disabled=""/g)).toHaveLength(3)
    const failed = render(RuntimeStatusCard, { st: null, error: '网络异常', control, onRetry: () => {} })
    expect(failed).toContain('状态读取失败：网络异常')
    expect(failed).toContain('重试')
    // 已有状态但刷新失败（例如刚重启服务）：保留上次结果并提示。
    const stale = render(RuntimeStatusCard, { st: { pm2: { status: 'online' }, ports: {} }, error: '连接被拒绝', control, onRetry: () => {} })
    expect(stale).toContain('运行正常')
    expect(stale).toContain('刷新失败：连接被拒绝')
  })

  it('日志摘要卡：只显示最后几行，带时间与级别', () => {
    const lines = Array.from({ length: 9 }, (_, i) => `2026-12-08 09:00:0${i} - INFO - 第${i}条`)
    lines.push('2026-12-08 09:00:10 - WARN - 最后一条')
    const html = render(LogSummaryCard, { log: { ok: true, source: 'data', path: '/logs/data.log', lines }, source: 'data', onSource: () => {}, onOpenLogs: () => {} })
    expect(html).toContain('最近 10 行')
    // 只保留最后 6 行：更早的行不出现。
    expect(html).not.toContain('第3条')
    expect(html).toContain('第4条')
    expect(html).toContain('INFO')
    expect(html).toContain('[09:00:10]')
    expect(html).toContain('WARN')
    expect(html).toContain('最后一条')
    expect(html).toContain('查看完整日志')
    for (const label of ['后台审计', '业务日志', '错误日志']) expect(html).toContain(label)
  })

  it('日志摘要卡：空日志、读取中、读取失败分别显示空态', () => {
    const base = { source: 'admin-audit', onSource: () => {}, onOpenLogs: () => {} }
    const empty = render(LogSummaryCard, { ...base, log: { ok: true, source: 'admin-audit', path: 'p', lines: [] } })
    expect(empty).toContain('暂无日志')
    const loading = render(LogSummaryCard, { ...base, log: null })
    expect(loading).toContain('读取中')
    const bad = render(LogSummaryCard, { ...base, log: { ok: false, error: '未知日志源', sources: ['data'] } })
    expect(bad).toContain('无法读取：未知日志源；可用源：data')
    const thrown = render(LogSummaryCard, { ...base, log: null, error: '网络异常' })
    expect(thrown).toContain('无法读取：网络异常')
  })
})

describe('运行与日志页', () => {
  it('三张状态卡沿用原文案，日志面板按行原样输出', () => {
    const st = { time: '2026-12-08 09:00:00', bot: { displayName: '甲', adminAcct: 'u1', selfSender: 'p_x', hotReloadEnabled: true }, ports: { '3111': true, '4080': false }, pm2: { status: 'online', pid: 7, restarts: 2, uptimeSec: 3700 }, pm2Note: '说明' }
    const overview = render(RuntimeOverview, { st, control })
    expect(overview).toContain('显示名：甲')
    expect(overview).toContain('已开启（约 5 秒）')
    expect(overview).toContain(':4080')
    expect(overview).toContain('未听')
    expect(overview).toContain('PID：7')
    expect(overview).toContain('1 小时 1 分')
    expect(overview).not.toContain('调度器任务')
    const panel = render(RuntimeLogPanel, { log: { ok: true, source: 'data', path: '/logs/data.log', lines: ['第一行', '第二行'] }, source: 'data', onSource: () => {} })
    expect(panel).toContain('第一行\n第二行')
    expect(panel).toContain('/logs/data.log（2 行）')
    expect(panel).not.toContain('无法读取')
  })
})

describe('权限字段跳过清单', () => {
  it('退役的群名单键不在系统配置出现；group_ids 归功能参数，保持为可编辑字段', () => {
    for (const key of ['group_whitelist', 'group_blacklist', 'group_member_whitelist', 'group_member_blacklist', 'dm_blacklist']) {
      expect(USERS_OWNED_CONFIG_KEYS.has(key)).toBe(true)
    }
    expect(USERS_OWNED_CONFIG_KEYS.has('group_ids')).toBe(false)
    expect(sectionOf('group_ids', [])).toBe('feature')
  })
})
