import { createElement, Fragment, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { matchesEntry, PluginMarket } from './PluginMarket'
import { PluginDetails, PluginIcon, category } from './PluginDetails'
import { marketReleaseImpact } from './PluginUpload'
import { releases } from '../../../../../smbot/src/integrations/plugins/octop'
import { IntegrationsPage } from './IntegrationsPage'
import { IntegrationPanel, McpSection, TestSection, TokenSection } from './IntegrationPanel'
import {
  ConnectionConfirmDialog, OneTimeMcpKeyDialog, RevokeMcpKeyDialog, TestConfirmDialog,
} from './IntegrationDialogs'
import { describeXiaolubanTestResult, type IntegrationResultView, type TestRequestCycle } from './integrationsFlow'
import type { XiaolubanIntegrationState } from './integrationsApi'
// 只读页面源码，锁定一次性凭据在事件路径上的清理接线与焦点交还；不执行 App 或真实请求。
import pageSource from './XiaolubanSettings.tsx?raw'
import panelSource from './IntegrationPanel.tsx?raw'
import dialogSource from './IntegrationDialogs.tsx?raw'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

// node 环境直通 Radix Portal，验证真实弹窗、面板与确认对话框的字段与文案；不执行任何浏览器事件。
vi.mock('radix-ui', async importOriginal => {
  const actual = await importOriginal<typeof import('radix-ui')>()
  const React = await import('react')
  const Portal = ({ children }: { children?: ReactNode }) => React.createElement(Fragment, null, children)
  return {
    ...actual,
    Dialog: { ...actual.Dialog, Portal },
    AlertDialog: { ...actual.AlertDialog, Portal },
  }
})

beforeAll(() => { vi.stubGlobal('HTMLElement', class HTMLElement {}) })
afterAll(() => vi.unstubAllGlobals())

it('市场插件预检按当前目录识别新插件、新版本及重新上架', () => {
  const entries = [{ id: 'newspaper', version: '2.1.0', listed: false }, { id: 'checklist', version: '1.0.0', listed: true }]
  expect(marketReleaseImpact(entries, 'first-draft')).toBeUndefined()
  expect(marketReleaseImpact(entries, 'checklist')).toEqual({ currentVersion: '1.0.0', relists: false })
  expect(marketReleaseImpact(entries, 'newspaper')).toEqual({ currentVersion: '2.1.0', relists: true })
})

const baseData: XiaolubanIntegrationState = {
  connection: { configured: false, savedAt: null, lastResult: null },
  keys: [],
  upstreamReady: false,
  recipient: '固定测试收件人',
  testMessage: '固定测试正文\n第二行',
  mcpUrl: null,
  remoteMcp: false,
}

const preparedData: XiaolubanIntegrationState = {
  ...baseData,
  connection: { configured: true, savedAt: '2026-12-17T08:00:00Z', lastResult: null },
}

/** 取含指定文案的按钮开始标签，用来断言变体、尺寸与禁用状态。 */
function buttonTag(html: string, label: string): string {
  const end = html.indexOf(`${label}</button>`)
  if (end < 0) return ''
  const start = html.lastIndexOf('<button', end)
  return html.slice(start, html.indexOf('>', start) + 1)
}

const tokenProps = (extra: Partial<Parameters<typeof TokenSection>[0]> = {}): Parameters<typeof TokenSection>[0] => ({
  configured: false,
  token: '',
  tokenError: '',
  saveError: '',
  pending: null,
  onTokenChange: () => {},
  onSave: () => {},
  onDisconnect: () => {},
  ...extra,
})

const renderToken = (extra: Partial<Parameters<typeof TokenSection>[0]> = {}) =>
  renderToStaticMarkup(createElement(TokenSection, tokenProps(extra)))

const testProps = (extra: Partial<Parameters<typeof TestSection>[0]> = {}): Parameters<typeof TestSection>[0] => ({
  configured: true,
  upstreamReady: true,
  lastResult: null,
  testStatus: 'idle' as TestRequestCycle['status'],
  testNotice: null as IntegrationResultView | null,
  pending: null,
  onTest: () => {},
  onQuery: () => {},
  ...extra,
})

const renderTest = (extra: Partial<Parameters<typeof TestSection>[0]> = {}) =>
  renderToStaticMarkup(createElement(TestSection, testProps(extra)))

const mcpProps = (data: XiaolubanIntegrationState): Parameters<typeof McpSection>[0] => ({
  data,
  name: '',
  nameError: '',
  issueError: '',
  pending: null,
  revokingId: null,
  onNameChange: () => {},
  onIssue: () => {},
  onRevoke: () => {},
})

const renderMcp = (data: XiaolubanIntegrationState) => renderToStaticMarkup(createElement(McpSection, mcpProps(data)))

const renderPanel = (data: XiaolubanIntegrationState) => renderToStaticMarkup(createElement(IntegrationPanel, {
  open: true,
  configured: data.connection.configured,
  returnFocusTo: () => null,
  onOpenChange: () => {},
},
createElement(TokenSection, tokenProps({ configured: data.connection.configured })),
createElement(TestSection, testProps({
  configured: data.connection.configured,
  upstreamReady: data.upstreamReady,
  lastResult: data.connection.lastResult,
})),
createElement(McpSection, mcpProps(data))))

describe('外部集成列表', () => {
  it('市场用途与技术类型分开，上传同名包不能冒用市场来源', () => {
    const news = releases.filter(r => category(r.manifest) === '资讯')
    expect(news.map(r => r.manifest.id).sort()).toEqual(['github-trending', 'hot-topics'])
    expect(releases.filter(r => category(r.manifest) === '工具')).toHaveLength(6)
    const glyphs = new Set<string>()
    for (const { manifest } of releases) {
      const tile = renderToStaticMarkup(createElement(PluginIcon,{m:manifest}))
      expect(tile).toContain('data-swatch=')
      glyphs.add(tile.match(/<svg.*?<\/svg>/)?.[0]??'')
    }
    expect(glyphs.size).toBe(11)
    expect([...glyphs]).not.toContain('')
    const imported = { ...news[0]!.manifest, kind: 'mcp' as const }
    expect(category(imported)).toBe('资讯')
    expect(category({...imported,group:undefined})).toBe('业务集成')
    expect(category({...imported,kind:'skill',group:undefined})).toBe('技能')
    for (const { manifest } of releases) {
      const writes = manifest.id === 'short-link'
      const html = renderToStaticMarkup(createElement(PluginDetails, { manifest, writes }))
      expect(html).toContain('Octop 市场适配')
      expect(html).toContain('仅本人')
      expect(html).toContain(manifest.example)
      expect(html.includes('确认完整网址')).toBe(writes)
    }
  })

  it('市场展示全部用途，按本人的安装状态和关键词查找，隔离同标识的个人上传包', () => {
    const entries = releases.map(({manifest, digest})=>({...manifest,digest}))
    const github = entries.find(e=>e.id==='github-trending')!
    const installed = {source:'market',id:'one',manifest:github,status:'已启用',enabled:true}
    const other = {...installed,source:'personal',manifest:{...github,kind:'mcp' as const}}
    const render = (items:Parameters<typeof PluginMarket>[0]['items']) => renderToStaticMarkup(createElement(PluginMarket,{
      entries, items, busy:false, onBack:vi.fn(), onManage:vi.fn(), onInstall:vi.fn(),
    }))
    const html=render([installed])
    const nav = html.match(/<nav\b.*?<\/nav>/)?.[0] ?? ''
    const colors = Array.from(nav.matchAll(/<svg[^>]*data-swatch="([^"]+)"/g), match => match[1])
    expect(colors).toHaveLength(12)
    expect(new Set(colors).size).toBeGreaterThan(1)
    for(const label of ['生活','资讯','财经','影音','趣味','游戏','工具','运维','业务集成','技能','消息通知']){
      expect(html).toContain('aria-label="'+label+'"')
    }
    expect(html).not.toMatch(/<h[12]\b|安装后仅本人可见|共 \d+ 个插件/)
    expect(html).toMatch(/aria-label="搜索插件".*aria-label="安装状态".*我的插件.*aria-label="市场插件"/)
    expect(html).not.toContain('上传插件')
    expect(html).toContain('管理GitHub 趋势')
    expect(html.match(/aria-label="下载/g)).toHaveLength(11)
    expect(render([{...installed,enabled:false}])).toMatch(/bg-success[^>]*>已安装<\/span>/)
    expect(render([])).toContain('下载GitHub 趋势')
    expect(render([])).toContain('安装GitHub 趋势')
    expect(render([other])).toContain('个人插件已占用此标识')
    expect(render([other])).not.toContain('管理GitHub 趋势')
    expect(matchesEntry(github,'news',' gitHUB   星标 ','installed',installed)).toBe(true)
    expect(matchesEntry(github,'all','资讯','available')).toBe(true)
    expect(matchesEntry(github,'finance','','all')).toBe(false)
    expect(matchesEntry(github,'all','GitHub','available',installed)).toBe(false)
    expect(matchesEntry(github,'all','','installed',other)).toBe(false)
    expect(matchesEntry(github,'all','小鲁班','all')).toBe(false)
    const custom = { ...other,source:'market' }
    expect(matchesEntry({...github,kind:'mcp'},'all','','installed',custom)).toBe(true)
    expect(render([{...custom,manifest:{...custom.manifest,version:'0.0.1'}}])).toContain('切换版本GitHub 趋势')
  })

  it('直接加载当前账号的插件清单，不展示连接页签或预置服务', () => {
    const html = renderToStaticMarkup(createElement(IntegrationsPage, { username: 'preview' }))
    expect(html).not.toContain('我的插件')
    expect(html).toContain('正在加载插件')
    expect(html).not.toContain('role="tablist"')
    expect(html).not.toMatch(/我的连接|小鲁班|Outlook|type="password"/)
  })
})

describe('外部集成配置面板', () => {
  it('面板是居中弹窗：标题区固定、正文三节滚动，容器不用卡片', () => {
    const html = renderPanel(baseData)
    expect(html).toContain('data-slot="dialog-content"')
    expect(html).toContain('sm:max-w-xl')
    expect(html).toContain('max-h-[85dvh]')
    expect(html).toContain('overflow-hidden')
    expect(html).toContain('data-slot="dialog-header"')
    expect(html).toContain('data-slot="dialog-title"')
    expect(html).toContain('data-slot="dialog-description"')
    expect(html).toContain('min-h-0 flex-1 overflow-y-auto')
    expect(html).toContain('>小鲁班</h2>')
    expect(html).toContain('未连接')
    expect(html).toContain('管理发送 Token、测试发送与 MCP 接入密钥。')
    for (const id of ['xiaoluban-token-title', 'xiaoluban-test-title', 'mcp-title', 'mcp-address-title', 'mcp-keys-title']) {
      expect(html).toContain(`id="${id}"`)
    }
    expect(html.indexOf('id="xiaoluban-token-title"')).toBeLessThan(html.indexOf('id="xiaoluban-test-title"'))
    expect(html.indexOf('id="xiaoluban-test-title"')).toBeLessThan(html.indexOf('id="mcp-title"'))
    expect(html).not.toContain('data-slot="card"')
    expect(html).not.toContain('data-slot="frame"')
    expect(html).not.toContain('data-slot="table"')
    // 受控弹窗的内容部件从 dialog-content 取，关闭后由 returnFocusTo 交还焦点。
    expect(panelSource).toContain("import { DialogContent } from '@/components/dialog-content'")
    expect(panelSource).toContain('returnFocusTo={returnFocusTo}')
  })

  it('Token 是无回显密码字段，保存是主操作，已连接时改为更换加次要断开', () => {
    const html = renderToken({ token: 'synthetic-secret' })
    expect(html).toContain('type="password"')
    expect(html).toMatch(/autocomplete="off"/i)
    expect(html).toMatch(/maxlength="4096"/i)
    expect(html).toContain('p_xiaoluban')
    expect(html).toContain('获取发送token')
    expect(html).toContain('请粘贴回复中的 Token')
    expect(html).toContain('平台加密保存且不回显')
    expect(html).not.toContain('>synthetic-secret<')
    expect(html).toContain('aria-describedby="xiaoluban-token-help"')
    expect(html).toContain('保存 Token')
    expect(html).not.toContain('断开</button>')
    const saveTag = html.match(/<button(?=[^>]*type="submit")[^>]*>/)?.[0] ?? ''
    expect(saveTag).toContain('data-variant="default"')
    // 上游未配置只禁测试，准备 Token 仍可操作。
    expect(saveTag).not.toContain('disabled=""')

    const configured = renderToken({ configured: true, token: 'synthetic-secret' })
    expect(configured).toContain('更换 Token')
    const disconnectTag = buttonTag(configured, '断开')
    expect(disconnectTag).toContain('data-variant="ghost"')
    expect(disconnectTag).toContain('data-size="sm"')
    expect(disconnectTag).not.toContain('disabled=""')
  })

  it('测试结果与最近一次测试都在这一节内，unknown 保留查询入口并禁用新测试', () => {
    const notice = describeXiaolubanTestResult({ outcome: 'unknown', replayed: false })
    const html = renderTest({
      testStatus: 'unknown',
      testNotice: notice,
      lastResult: { outcome: 'unknown', at: '2026-12-17T08:01:00Z' },
    })
    expect(html).toContain('已受理不代表已送达')
    expect(html).toContain('查询结果')
    expect(html).toContain('相同 request_id')
    expect(html).toContain('不会自动重试')
    expect(html).toContain('最近测试')
    expect(html).toContain('结果未知')
    expect(buttonTag(html, '测试发送')).toContain('disabled=""')
    // 查询按钮有固定落点：结果未确认时「测试发送」被禁用，关闭确认弹窗后焦点交给它。
    expect(html).toContain('id="xiaoluban-test-query"')
    expect(buttonTag(html, '查询结果')).not.toContain('disabled=""')
    // 查询进行中周期临时回到 sending：入口保持挂载并显示进度，不能在这一刻被卸载。
    const querying = renderTest({
      testStatus: 'sending',
      testNotice: describeXiaolubanTestResult({ outcome: 'unknown', replayed: false }),
      pending: 'test',
    })
    expect(querying).toContain('id="xiaoluban-test-query"')
    expect(querying).toContain('正在查询…')
    expect(buttonTag(querying, '正在查询…')).toContain('disabled=""')
    // 未配置上游时只禁用测试，并说明原因。
    const blocked = renderTest({ upstreamReady: false })
    expect(blocked).toContain('测试发送暂不可用')
    expect(buttonTag(blocked, '测试发送')).toContain('disabled=""')
  })

  it('MCP 地址可复制并说明本机地址不能异机使用；密钥用轻量列表，空态只留一句灰字', () => {
    const withoutToken = renderMcp(baseData)
    expect(buttonTag(withoutToken, '签发密钥')).toContain('disabled=""')
    expect(withoutToken).toContain('需先保存 Token')

    const empty = renderMcp(preparedData)
    expect(empty).toContain('MCP 地址未配置')
    expect(empty).toContain('配置地址后才能接入客户端')
    expect(empty).not.toContain('局域网可换主机名直连')
    expect(empty).toContain('还没有密钥')
    expect(empty).not.toContain('data-slot="table"')
    expect(buttonTag(empty, '签发密钥')).not.toContain('disabled=""')

    const withKey = renderMcp({
      ...preparedData,
      mcpUrl: 'http://127.0.0.1:3111/mcp',
      remoteMcp: false,
      keys: [{ id: 'key-1', name: '值班电脑', createdAt: '2026-12-17T08:00:00Z' }],
    })
    expect(withKey).toContain('复制地址')
    expect(withKey).toContain('局域网可换主机名直连')
    expect(withKey).toContain('明文传输')
    expect(withKey).toContain('跨网建议配置 HTTPS')
    expect(withKey).toMatch(/readonly=""/i)
    expect(withKey).toContain('aria-labelledby="mcp-address-title"')
    expect(withKey).toContain('divide-y')
    expect(withKey).toContain('值班电脑')
    expect(withKey).toContain('aria-label="撤销密钥：值班电脑"')
    expect(buttonTag(withKey, '撤销')).toContain('data-variant="ghost"')
    expect(withKey).not.toContain('data-slot="table"')
    expect(withKey).not.toContain('还没有密钥')
  })
})

describe('外部集成确认弹窗', () => {
  it('更换与断开 toast 只声明相关 MCP 密钥失效', () => {
    expect(pageSource).toContain('Token 已更换，旧 MCP 密钥已失效')
    expect(pageSource).toContain('已断开小鲁班，相关 MCP 密钥已失效')
    expect(pageSource).not.toContain('Token 已更换，旧 Token 已失效')
    expect(pageSource).not.toContain('已断开小鲁班，旧 Token 已失效')
  })

  it('测试前收件人可编辑（默认本人工号）、正文固定只读，并由人工点击确认发送', () => {
    const html = renderToStaticMarkup(createElement(TestConfirmDialog, {
      open: true,
      busy: false,
      recipient: baseData.recipient,
      recipientError: '',
      message: baseData.testMessage,
      onRecipientChange: () => {},
      onOpenChange: () => {},
      onConfirm: async () => {},
    }))
    expect(html).toContain('确认测试发送')
    expect(html).toContain('收件人（工号）')
    expect(html).toContain('默认本人工号，可改为其他工号')
    expect(html).toContain('value="固定测试收件人"')
    expect(html).toContain('固定测试正文\n第二行')
    expect(html).toContain('id="xiaoluban-test-recipient"')
    expect(html).toContain('id="xiaoluban-test-message"')
    // 收件人可编辑、正文只读。
    expect(html).not.toMatch(/id="xiaoluban-test-recipient"[^>]*readonly/i)
    expect(html).toMatch(/id="xiaoluban-test-message"[^>]*readonly/i)
    expect(html).toContain('已受理不代表已送达')
    expect(html).toContain('确认发送')
    // 非法工号：给出错误且禁用确认。
    const invalid = renderToStaticMarkup(createElement(TestConfirmDialog, {
      open: true,
      busy: false,
      recipient: 'bad recipient',
      recipientError: '工号只能含字母与数字，长度 3-32。',
      message: baseData.testMessage,
      onRecipientChange: () => {},
      onOpenChange: () => {},
      onConfirm: async () => {},
    }))
    expect(invalid).toContain('工号只能含字母与数字')
    expect(buttonTag(invalid, '确认发送')).toContain('disabled=""')
  })

  it('更换与断开只操作本地加密凭据，说明 MCP 密钥失效且不撤销官方 Token', () => {
    for (const action of ['replace', 'disconnect'] as const) {
      const html = renderToStaticMarkup(createElement(ConnectionConfirmDialog, {
        action,
        busy: false,
        error: '',
        onOpenChange: () => {},
        onConfirm: async () => {},
      }))
      expect(html).toContain(action === 'replace' ? '替换本平台加密保存的 Token' : '删除本平台加密保存的 Token')
      expect(html).toContain(action === 'replace' ? '旧 MCP 密钥立即失效' : '相关 MCP 密钥立即失效')
      expect(html).toContain('不会撤销小鲁班官方 Token')
      expect(html).not.toContain('旧 Token 立即失效')
      expect(html).toContain('data-variant="destructive"')
      expect(html).toContain(action === 'replace' ? '确认更换' : '确认断开')
    }
  })

  it('一次性 MCP 明文只在签发弹窗出现一次，撤销确认说明立即失效', () => {
    const issued = renderToStaticMarkup(createElement(OneTimeMcpKeyDialog, {
      credential: { key: { id: 'key-1', name: '值班电脑', createdAt: baseData.connection.savedAt ?? '2026-12-17T08:00:00Z' }, token: 'synthetic-one-time-key' },
      onClose: () => {},
    }))
    expect(issued).toContain('仅在此弹窗显示一次')
    expect(issued).toContain('关闭并清除')
    expect(issued.split('synthetic-one-time-key')).toHaveLength(2)

    const revoke = renderToStaticMarkup(createElement(RevokeMcpKeyDialog, {
      target: { id: 'key-1', name: '值班电脑', createdAt: '2026-12-17T08:00:00Z' },
      busy: false,
      error: '',
      onOpenChange: () => {},
      onConfirm: async () => {},
    }))
    expect(revoke).toContain('立即失效且无法恢复')
    expect(revoke).toContain('确认撤销')
  })
})

describe('一次性凭据状态清理接线', () => {
  it('关闭面板清空 Token 与密钥名称；pagehide 与未授权事件同时关面板并清空明文引用', () => {
    const closeStart = pageSource.indexOf('const changePanelOpen')
    const closeEnd = pageSource.indexOf('const issueKey', closeStart)
    const close = pageSource.slice(closeStart, closeEnd)
    expect(closeStart).toBeGreaterThanOrEqual(0)
    expect(closeEnd).toBeGreaterThan(closeStart)
    expect(close).toContain("setToken('')")
    expect(close).toContain("setKeyName('')")
    expect(close).toContain('setPanelOpen(open)')

    const cleanupStart = pageSource.indexOf('const destroySensitiveState = () => {')
    const cleanupEnd = pageSource.indexOf('const onPageShow', cleanupStart)
    const cleanup = pageSource.slice(cleanupStart, cleanupEnd)
    expect(cleanupStart).toBeGreaterThanOrEqual(0)
    expect(cleanupEnd).toBeGreaterThan(cleanupStart)
    expect(cleanup).toContain('setPanelOpen(false)')
    expect(cleanup).toContain('setIssuedKey(null)')
    expect(cleanup).toContain("setToken('')")
    expect(cleanup).toContain('setTestCycle(IDLE_TEST_REQUEST)')
    expect(pageSource).toContain("window.addEventListener('pagehide', destroySensitiveState)")
    expect(pageSource).toContain("window.addEventListener('smbot:unauthorized', destroySensitiveState)")
    expect(pageSource).toContain('onClose={() => setIssuedKey(null)}')
  })

  it('卡片上的按钮记录为焦点去处；卸载使操作代次失效并中止读取，迟到签发响应不能重新显示明文', () => {
    expect(pageSource).toContain('returnFocusTo={returnFocusTo}')
    expect(pageSource).toContain('mounted.current = false')
    expect(pageSource).toContain('operationEpoch.current += 1')
    expect(pageSource).toContain('epoch !== operationEpoch.current')
    expect(pageSource).toContain('setIssuedKey(result)')
  })

  it('查询不清空提示区；触发按钮消失或被禁用时，焦点改交给同节里接下来要用的控件', () => {
    // 查询若先清空提示，会把正被键盘聚焦的「查询结果」按钮一并卸载。
    expect(pageSource).toContain("const isNewRequest = testCycleRef.current.status === 'idle'")
    expect(pageSource).toContain('if (isNewRequest) setTestNotice(null)')
    // 另两处清空（断开成功、页面隐藏或身份失效）保留。
    expect(pageSource.match(/setTestNotice\(null\)/g)).toHaveLength(3)
    // 断开后「断开」按钮消失 → Token 输入框；撤销后那一行消失 → 密钥名称输入框。
    expect(pageSource).toContain("returnFocusTo={() => document.getElementById('xiaoluban-token')}")
    expect(pageSource).toContain("returnFocusTo={() => document.getElementById('mcp-key-name')}")
    // 结果未确认时「测试发送」被禁用、接不住焦点 → 「查询结果」。
    expect(pageSource).toContain("const query = document.getElementById('xiaoluban-test-query')")
    expect(pageSource).toContain('query.focus({ preventScroll: true })')
    // 确认弹窗把这两个焦点去向原样转交给受控内容部件。
    expect(dialogSource.match(/returnFocusTo=\{returnFocusTo\}/g)).toHaveLength(2)
    expect(dialogSource).toContain('onCloseAutoFocus={onCloseAutoFocus}')
  })
})
