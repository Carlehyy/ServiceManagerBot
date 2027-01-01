// Run after building the web client. The default uses ordinary accounts without any
// folder configuration. Pass --pilot to exercise the original two-member pilot.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { verifyPilotFixture } from './assistant-pilot-browser.mjs'
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright-core')
const work = mkdtempSync(join(tmpdir(), 'assistant-folders-'))
const stop = join(work, 'STOP')
const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('ACP_PREVIEW_') && !k.startsWith('SMBOT_')),
)
const pilot = process.argv.includes('--pilot')
const child = spawn(process.execPath, ['--import', 'tsx', 'apps/smbot/tests/fixtures/acp-preview.ts', '--assistant', ...(pilot ? ['--pilot'] : [])], {
  env: {
    ...env,
    SMBOT_DATA_MODE: 'isolated',
    SMBOT_CONNECT_GATEWAY: '0',
    ACP_PREVIEW_STOP_FILE: stop,
    ACP_PREVIEW_WEB_DIR: process.env.ACP_PREVIEW_WEB_DIR || '',
  },
  stdio: ['ignore', 'pipe', 'ignore'],
})
let log = ''
child.stdout.setEncoding('utf8')
child.stdout.on('data', (chunk) => {
  if (log.length < 1000000) log += chunk
})
const exited = once(child, 'exit')
try {
  for (let n = 0; n < 300 && !log.includes('  成员二：') && child.exitCode === null; n++) await pause(100)
  if (!log.includes('  成员二：') || child.exitCode !== null) throw Error('Isolated ACP preview failed to start')
  const url = log.match(/后台 UI：(http:\/\/localhost:\d+)/)[1]
  const [, first, firstPassword] = log.match(/成员账号：(\S+) \/ ([^（\s]+)/)
  const [, second, secondPassword] = log.match(/成员二：(\S+) \/ ([^（\s]+)/)
  const outbox = log.match(/出站回信：([^\r\n]+)/)[1].trim()
  const before = readFileSync(outbox, 'utf8')
  const pilotId = log.match(/合成试用编号：([a-f0-9-]+)/)?.[1]
  assert.equal(!!pilotId, pilot)
  if (pilot) {
    const result = await verifyPilotFixture([first, second], pilotId, {
      origin: url,
      async login(page, index) {
        await page.locator('#username').fill([first, second][index])
        await page.locator('#password').fill([firstPassword, secondPassword][index])
        await page.locator('[form=login-form]').click()
      },
    })
    assert.equal(result.downloads, 4)
    assert.equal(result.denied, 2)
    console.log('PASS pilot verification with two isolated browser sessions')
  }
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const errors = []
  async function member(user, password, amount, width, color) {
    const context = await browser.newContext({ viewport: { width, height: 900 } })
    await context.route('**/*', route => new URL(route.request().url()).origin === url ? route.continue() : route.abort())
    const page = await context.newPage()
    page.on('pageerror', error => errors.push(error.message))
    page.setDefaultTimeout(10000)
    const assistant = page.getByRole('region', { name: '当前对话' })
    const prompt = assistant.getByRole('textbox', { name: '消息' })
    const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
    const click = (name, scope) => button(name, scope).click()
    const panel = page.getByRole('region', { name: '工作文件' })
    const log = assistant.getByRole('log', { name: '助理消息' })
    const download = log.getByRole('link', { name: '下载 月报.csv' }).last()
    async function open() {
      if (page.viewportSize().width < 768) await click('更多')
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === url + '/api/personal-assistant' &&
          r.request().method() === 'POST' && r.request().postDataJSON()?.action === 'open'),
        click('超级助理'),
      ])
      const view = await response.json()
      assert.equal(view.folders, true)
      assert.equal(view.folderPilot, pilotId)
      await prompt.waitFor()
      if (await button('全屏').isVisible()) await click('全屏')
    }
    async function theme(value) {
      await page.evaluate(c => {
        localStorage.setItem('smbot-theme', c)
        document.documentElement.classList.toggle('dark', c === 'dark')
      }, value)
    }
    async function checkFile() {
      await download.waitFor()
      const pending = page.waitForEvent('download')
      await download.click()
      const file = await pending
      assert.equal(file.suggestedFilename(), '月报.csv')
      const csv = readFileSync(await file.path(), 'utf8')
      assert(csv.includes('甲部,2,' + (amount * 2 + 1)))
      return new URL(await download.getAttribute('href'), url).href
    }
    try {
      await page.goto(url + '/digital-employee')
      await page.locator('#username').fill(user)
      await page.locator('#password').fill(password)
      await page.locator('[form=login-form]').click()
      await open()
      await theme(color)
      if (!await panel.isVisible()) await click('工作文件', assistant)
      await panel.getByRole('tab', { name: '个人目录' }).click()
      await click('新建', panel)
      await page.getByRole('menuitem', { name: '新建目录' }).click()
      await page.locator('#folder-name').fill('工单')
      await page.locator('#folder-name').press('Enter')
      await click('打开目录 工单', panel)
      await button('返回上级', panel).waitFor()
      await click('上传', panel)
      const input = page.locator('#folder-upload')
      await input.setInputFiles({ name: '本月.csv', mimeType: 'text/csv',
        buffer: Buffer.from('部门,金额\n甲部,' + amount + '\n甲部,' + (amount + 1) + '\n') })
      await input.locator('xpath=ancestor::form').getByRole('button', { name: '上传' }).click()
      await button('预览 本月.csv', panel).waitFor()
      assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Folder panel overflow')
      await click('选此目录', panel)
      await prompt.fill('把工单目录里本月的 CSV 按部门汇总金额，生成月报.csv')
      await click('发送', assistant)
      const link = await checkFile()
      await page.reload()
      await open()
      await theme(color === 'dark' ? 'light' : 'dark')
      assert.equal(await checkFile(), link)
      await click('定位到目录 月报.csv', log)
      await button('预览 月报.csv', panel).waitFor()
      assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Folder panel overflow after refresh')
      return { context, link }
    } catch (e) {
      console.error(width, (await assistant.innerText({ timeout: 800 }).catch(() => '')).slice(-400))
      throw e
    }
  }
  try {
    const [a, b] = await Promise.all([
      member(first, firstPassword, 1, 1366, 'light'),
      member(second, secondPassword, 8, 390, 'dark'),
    ])
    assert.notEqual(a.link, b.link)
    for (const [owner, other] of [[a, b], [b, a]])
      assert.equal((await owner.context.request.get(other.link)).status(), 409)
    assert.equal(readFileSync(outbox, 'utf8'), before)
    assert.deepEqual(errors, [])
    console.log('PASS two members, isolated downloads (3 / 17), reload, location, both themes, desktop and 390px, unchanged outbox')
  } finally { await browser.close() }
} finally {
  writeFileSync(stop, '')
  for (let i = 0; i < 200 && child.exitCode === null && !child.signalCode; i++) await pause(50)
  if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM')
  const [code] = await exited
  rmSync(work, { recursive: true, force: true })
  assert.equal(code, 0, 'preview did not shut down cleanly')
}
