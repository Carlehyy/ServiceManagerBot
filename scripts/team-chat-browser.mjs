// After npm run build, run with Playwright and Chrome. Only the isolated preview receives messages.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const work = mkdtempSync(join(tmpdir(), 'team-chat-browser-'))
const stop = join(work, 'STOP')
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ACP_PREVIEW_') && !k.startsWith('SMBOT_')))
const child = spawn(process.execPath, ['--import', 'tsx', 'apps/smbot/tests/fixtures/acp-preview.ts'], {
  env: {
    ...env, SMBOT_DATA_MODE: 'isolated', SMBOT_CONNECT_GATEWAY: '0',
    ACP_PREVIEW_DIGITAL_EMPLOYEE: '1', ACP_PREVIEW_STOP_FILE: stop,
  },
  stdio: ['ignore', 'pipe', 'ignore'],
})
const exited = once(child, 'exit')
let browser
let output = ''
child.stdout.setEncoding('utf8').on('data', chunk => { if (output.length < 100000) output += chunk })
try {
  for (let i = 0; i < 300 && !output.includes('  成员二：') && child.exitCode === null; i++) await pause(100)
  const origin = output.match(/后台 UI：(http:\/\/localhost:\d+)/)?.[1]
  const account = output.match(/成员账号：(\S+) \/ ([^（\s]+)/)
  const peer = output.match(/成员二：(\S+) \/ /)?.[1]
  assert(origin && account && peer, 'The isolated chat fixture did not start')
  browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage({ viewport: { width: 1440, height: 880 }, reducedMotion: 'reduce' })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await page.goto(origin)
  await page.locator('#username').fill(account[1])
  await page.locator('#password').fill(account[2])
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByRole('button', { name: /^日程管理/ }).first().waitFor()
  await page.goto(origin + '/todo#members')
  await page.getByLabel('搜索姓名或工号').fill(peer)
  await page.getByRole('complementary', { name: '会话列表' }).getByText(peer, { exact: true }).first().click()
  const log = page.getByRole('log', { name: '消息记录' })
  const text = page.getByLabel('输入消息', { exact: true })
  await log.getByText('还没有消息').waitFor()
  await text.fill('保留这条历史')
  await text.press('Enter')
  const line = log.getByText(/保留这条历史/)
  await line.waitFor()
  const node = await line.elementHandle()
  const requests = []
  await page.route('**/api/team-chat/messages', async route => {
    requests.push(route.request().postDataJSON())
    await pause(650)
    await route.continue()
  })
  const pending = page.waitForRequest('**/api/team-chat/messages')
  await text.fill('追加第二条')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await pending
  assert(await node.evaluate(n => n.isConnected), 'Sending a message removed the previous message from the DOM')
  assert.equal(await log.getByLabel('正在加载消息').count(), 0)
  await log.getByText(/追加第二条/).waitFor()
  assert(requests.every(r => r.after > 0), 'Sending a message reloaded the whole thread')
  assert(await node.evaluate(n => n.isConnected))
  await text.fill('快速连续输入')
  await text.press('Enter')
  await page.waitForFunction(() => !document.querySelector('textarea[aria-label="输入消息"]')?.value)
  await text.fill('不应重复上一条')
  await text.press('Enter')
  await log.getByText(/不应重复上一条/).waitFor()
  assert.equal(await log.getByText(/快速连续输入/).count(), 1)
  assert(await node.evaluate(n => n.isConnected))
  const search = page.getByRole('button', { name: '搜索聊天记录' })
  const menu = page.getByRole('button', { name: '会话操作' })
  for (const name of ['搜索聊天记录', '查找文件', '成员资料']) {
    if (name === '搜索聊天记录') await search.click()
    else {
      await menu.click()
      await page.getByRole('menuitem', { name }).click()
    }
    await page.getByRole('dialog').getByRole('heading', { name }).waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
  }
  await page.unroute('**/api/team-chat/messages')
  // Simulate a second device advancing the inbox faster than this device can read.
  const sendElsewhere = async text => {
    const response = await page.request.post(origin + '/api/team-chat/send', {
      headers: { origin }, data: { viewer: account[1], peer, clientId: randomUUID(), text },
    })
    assert(response.ok())
  }
  const held = Promise.withResolvers()
  const release = Promise.withResolvers()
  let reads = 0
  await page.route('**/api/team-chat/messages', async route => {
    if (++reads !== 1) return route.continue()
    const response = await route.fetch()
    held.resolve()
    await release.promise
    await route.fulfill({ response }).catch(() => {})
  })
  await sendElsewhere('弱网第一条')
  await Promise.race([held.promise, pause(15000, null, { ref: false }).then(() => assert.fail('No incremental read'))])
  await sendElsewhere('弱网第二条')
  await page.waitForResponse('**/api/team-chat/inbox')
  await page.waitForResponse('**/api/team-chat/inbox')
  release.resolve()
  assert.equal(reads, 1, 'An inbox update interrupted the in-flight message page')
  await log.getByText(/弱网第二条/).waitFor()
  assert.equal(await log.getByText(/弱网第一条/).count(), 1)
  await page.unroute('**/api/team-chat/messages')

  // The latest id will not advance again. Losing one page must not stall the chat.
  await page.route('**/api/team-chat/messages', route => route.abort(), { times: 1 })
  await text.fill('断线时保留草稿')
  await sendElsewhere('恢复后可见')
  await page.getByText('消息加载失败', { exact: true }).waitFor()
  await log.getByText(/恢复后可见/).waitFor()
  assert.equal(await text.inputValue(), '断线时保留草稿')
  await text.fill('')
  // Reply while an earlier page of a distant search result is still loading.
  for (let i = 1; i <= 115; i++) {
    const response = await page.request.post(origin + '/api/team-chat/send', {
      headers: { origin }, data: { viewer: account[1], peer, clientId: randomUUID(), text: '历史记录 ' + i },
    })
    assert(response.ok())
  }
  await search.click()
  const drawer = page.getByRole('dialog')
  await drawer.getByLabel('搜索消息或文件名').fill('历史记录 10')
  await drawer.getByText('历史记录 10', { exact: true }).click()
  await log.getByText(/历史记录 10$/).waitFor()
  const isHistory = request => request.url().endsWith('/api/team-chat/messages') && request.postDataJSON().before
  const gate = Promise.withResolvers()
  await page.route('**/api/team-chat/messages', async route => {
    if (isHistory(route.request())) await gate.promise
    await route.continue()
  })
  const requested = page.waitForRequest(isHistory)
  await log.getByRole('button', { name: '查看更早消息' }).click()
  const older = await requested
  const cancelled = page.waitForEvent('requestfailed', r => r === older)
  await text.fill('从历史记录回复')
  await text.press('Enter')
  await log.getByText(/从历史记录回复/).waitFor()
  gate.resolve()
  await cancelled
  assert.equal(await log.getByText(/历史记录 1$/).count(), 0)
  await page.setViewportSize({ width: 390, height: 844 })
  assert(await search.isVisible())
  assert.equal(await log.evaluate(n => getComputedStyle(n).scrollbarWidth), 'none')
  await menu.click()
  await page.getByRole('menuitem', { name: '查找文件' }).waitFor()
  await page.keyboard.press('Escape')
  assert.deepEqual(errors, [])
  console.log('Chat history stayed mounted, rapid sends arrived once, and desktop and mobile controls worked')
} finally {
  await browser?.close()
  writeFileSync(stop, '')
  const timeout = setTimeout(() => child.kill(), 6000)
  await exited
  clearTimeout(timeout)
  rmSync(work, { recursive: true, force: true })
}
