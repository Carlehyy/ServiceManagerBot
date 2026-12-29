// After npm run build, run with Playwright and Chrome. Uses only the isolated preview.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const work = mkdtempSync(join(tmpdir(), 'schedule-notices-'))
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
  assert(origin && account && peer, 'The isolated schedule fixture did not start')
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
  const button = name => page.getByRole('button', { name, exact: true })
  const tab = name => page.getByRole('tab', { name, exact: true }).click()
  const card = page.locator('[aria-label="决策提醒"], [aria-label="成果提醒"]')
  const main = page.locator('#admin-main')
  const post = async (path, data) => {
    const response = await page.request.post(origin + '/api/admin/projects' + path, { headers: { origin }, data })
    assert(response.ok(), 'Could not create synthetic project data')
    return response.json()
  }
  const project = await post('', { name: '分页验收' })
  for (let i = 1; i <= 8; i++) await post('', { name: '项目 ' + i })
  for (let i = 1; i <= 15; i++) {
    await post('/' + project.id + '/tasks', { title: '清单任务 ' + i, assignee: account[1], priority: 'normal', description: '', start: '', due: '' })
  }

  // Use the normal feed and portal, but supply deterministic pending items.
  const queue = Array.from({ length: 6 }, (_, i) => ({
    id: 'notice-' + i, title: '复核下一次交付 ' + i, at: i, generation: i + 1, urgent: !i, opened: false,
  }))
  const ready = queue.map(head => ({
    ...head, item: { ...head, summary: '请核对交付清单及排期。', options: [] },
  }))
  let count = 1
  let deliveries = []
  await page.route('**/api/admin/smart-routing/notices**', async route => {
    const request = route.request()
    if (request.method() !== 'GET') return route.fulfill({ json: {} })
    if (new URL(request.url()).searchParams.has('since')) {
      await pause(1200)
      return route.fulfill({ json: {} }).catch(() => {})
    }
    await route.fulfill({ json: {
      username: account[1], asOf: 100, version: '1', total: count + deliveries.length,
      queue: queue.slice(0, count), ready: ready.slice(0, count), deliveries,
    } })
  })

  async function clickable(control, name) {
    await control.scrollIntoViewIfNeeded()
    const hit = await control.evaluate(el => {
      const r = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
    })
    assert(hit, name + ' is obscured')
    await control.click({ trial: true })
  }

  await page.goto(origin + '/todo#overview')
  await card.waitFor()
  const next = button('下一页')
  await next.waitFor()
  await clickable(next, 'Project pagination')
  await next.click()
  await button('上一页').click()
  const withNotice = await main.evaluate(el => el.clientHeight)
  count = queue.length
  await button('查看全部 6 条').click()
  await clickable(next, 'Pagination with expanded queue')
  await button('收起列表').click()

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 880 })
    await tab('项目总览')
    await clickable(next, 'Pagination at ' + width)
    await next.click()
    await button('上一页').click()
    await button('稍后').click()
    await clickable(page.getByRole('menuitem', { name: '明天此时' }), 'Reminder menu')
    await page.keyboard.press('Escape')
    for (const hash of ['mine', 'projects/all', 'projects/' + project.id]) {
      await page.goto(origin + '/todo#' + hash)
      const action = page.getByRole('button', { name: /^记录进展 清单任务/ }).last()
      await action.waitFor()
      if (hash === 'projects/' + project.id) await page.getByRole('tablist', { name: '项目内容' }).waitFor()
      await clickable(action, hash)
      if (hash === 'projects/all') {
        await tab('跨项目甘特图')
        await button('显示列').waitFor()
        await clickable(page.getByRole('button', { name: /^清单任务 \d+$/ }).last(), 'Cross-project Gantt')
      }
    }
    if (width === 390) await page.setViewportSize({ width, height: 600 })
    await tab('甘特图')
    await button('显示列').waitFor()
    await clickable(page.getByRole('button', { name: /^清单任务 \d+$/ }).last(), 'Last Gantt task')
    await tab('动态')
    await page.getByText('项目动态', { exact: true }).waitFor()
    await clickable(page.getByRole('button', { name: /^清单任务 \d+$/ }).last(), 'Project activity')
    await tab('资料')
    await clickable(button('添加附件'), 'Project attachments')
    await tab('任务清单')
    if (width === 390) await page.setViewportSize({ width, height: 844 })
    await tab('项目日历')
    if (width === 390) {
      await page.getByRole('button', { name: /^待排期/ }).click()
      await clickable(button('安排日期').last(), 'Unscheduled tasks')
    } else {
      await clickable(page.locator('[data-slot="event-calendar-month-cell"]').last(), 'Last calendar date')
    }
    await page.goto(origin + '/todo#members/' + peer)
    const composer = page.getByLabel('输入消息', { exact: true })
    await composer.fill('切换后保留输入')
    await clickable(button('发送'), 'Chat composer')
    if (width === 390) {
      await page.setViewportSize({ width, height: 600 })
      await composer.fill('多行草稿\n'.repeat(14))
      await page.getByLabel('选择附件').setInputFiles({
        name: '验收.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture'),
      })
      await button('移除 验收.txt').waitFor()
      await card.waitFor()
      await page.waitForFunction(() => {
        const box = document.querySelector('textarea[aria-label="输入消息"]')
        return box && box.scrollHeight > box.clientHeight && document.getAnimations().every(a => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity)
      })
      const fits = await button('发送').evaluate(el => {
        const box = el.getBoundingClientRect()
        return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
      })
      assert(fits, 'The composer is clipped by a long draft and a pending attachment')
      await clickable(button('添加内容'), 'Mobile attachment menu')
      await button('放弃草稿').click()
      await page.setViewportSize({ width, height: 844 })
    }
    assert.equal(await card.count(), 1)
    await tab('项目总览')
    await next.waitFor()
  }

  await page.setViewportSize({ width: 1440, height: 880 })
  count = 0
  deliveries = [{ op: 'delivery', title: '校对交稿', agent: '预览助手', version: 1, snippet: '查看草稿', due: 12 }]
  await page.locator('[aria-label="成果提醒"]').waitFor()
  await clickable(next, 'Pagination with delivery')
  await clickable(button('查看成果'), 'Delivery action')
  deliveries = []
  await card.waitFor({ state: 'hidden' })
  assert(await main.evaluate(el => el.clientHeight) > withNotice, 'An empty reminder still takes space')
  assert.deepEqual(errors, [])
  console.log('Schedule actions and reminders remain accessible on desktop and mobile')
} finally {
  await browser?.close()
  writeFileSync(stop, '')
  const timeout = setTimeout(() => child.kill(), 6000)
  await exited
  clearTimeout(timeout)
  rmSync(work, { recursive: true, force: true })
}
