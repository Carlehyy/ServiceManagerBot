// Run from the repository root after building the web client. Uses only the synthetic ACP preview.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const work = mkdtempSync(join(tmpdir(), 'hub-browser-'))
const stop = join(work, 'STOP')
const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('ACP_PREVIEW_') && !k.startsWith('SMBOT_')),
)
const child = spawn(process.execPath, ['--import', 'tsx', 'apps/smbot/tests/fixtures/acp-preview.ts', '--assistant'], {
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
  const [, other, otherPass] = log.match(/成员二：(\S+) \/ ([^（\s]+)/)
  const url = log.match(/后台 UI：(http:\/\/localhost:\d+)/)[1]
  const [, user, pass] = log.match(/成员账号：(\S+) \/ ([^（\s]+)/)
  // The fixture sends a synthetic ACP greeting before opening the HTTP listeners.
  const outbox = log.match(/出站回信：([^\r\n]+)/)[1].trim()
  const startup = readFileSync(outbox, 'utf8')
  assert(startup.includes('你好！'), 'Missing fixture self-check')
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const context = await browser.newContext({ viewport: { width: 1512, height: 930 } })
  await context.route('**/*', (route) => (new URL(route.request().url()).origin === url ? route.continue() : route.abort()))
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(12000)
  const sr = '/api/admin/smart-routing',
    pr = '/api/admin/projects'
  async function call(method, path, data, token, expected = 200) {
    const res = await context.request.fetch(url + path, {
      method,
      headers: { Origin: url, ...(token ? { authorization: 'Bearer ' + token } : {}) },
      data,
    })
    if (res.status() !== expected)
      throw Error(path + ' returned ' + res.status() + ' expected ' + expected + ' ' + (await res.json()).error)
    return res.json()
  }
  const get = (path) => call('GET', path)
  const post = (path, data, expected = 200) => call('POST', path, data, null, expected)
  const put = (path, data) => call('PUT', path, data)
  const open = async (hash) => {
    await page.goto(url + '/smart-routing' + hash)
    if (hash.startsWith('#runs/event/')) await page.getByRole('dialog').first().waitFor()
    else
      await page
        .getByRole('tab', { name: /执行记录/ })
        .first()
        .waitFor()
  }
  const text = (t) => page.getByText(t, { exact: true }).first()
  const button = (t) => page.getByRole('button', { name: t, exact: true }).first()
  const click = async (t) => button(t).click()
  const wait = async (f) => {
    for (let i = 0; i < 80; i++) {
      const value = await f()
      if (value) return value
      await new Promise((done) => setTimeout(done, 120))
    }
    throw Error('timeout ' + String(f))
  }
  async function verifyChatNotices(card) {
    const chat = page.getByRole('region', { name: '当前聊天' })
    const assistant = page.getByRole('region', { name: '当前对话' })
    const send = area => area.getByRole('button', { name: '发送', exact: true })
    const check = async (area, logName) => {
      const inline = area.locator('[data-notice-deck]')
      await inline.waitFor()
      assert.equal(await card.count(), 1)
      const log = await area.getAttribute('data-welcome') === 'true'
        ? area.locator('.assistant-welcome')
        : area.getByLabel(logName, { exact: true })
      const height = await log.evaluate(el => el.clientHeight)
      // The assistant window moves while opening. Compare both edges in the same animation frame.
      const bounds = await area.evaluate(root => {
        const slot = root.querySelector('[data-notice-deck]').parentElement
        const input = root.querySelector('textarea[aria-label="发送消息"], textarea[aria-label="消息"]')
        return {
          bottom: slot.getBoundingClientRect().bottom,
          height: slot.clientHeight,
          inputTop: input.getBoundingClientRect().top,
        }
      })
      assert(height >= 60, logName + ' is too short: ' + height)
      assert(bounds.height > 0 && bounds.bottom <= bounds.inputTop + 1, 'Reminder overlaps the composer')
      const compact = inline.locator(':scope > button')
      if (await compact.isVisible()) await compact.click()
      await inline.getByRole('button', { name: '去决策' }).click({ trial: true })
      await send(area).click({ trial: true })
    }
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.evaluate(() => localStorage.setItem('smbot.assistant.window', JSON.stringify({
      width: 456, height: 456, top: 40, left: 100, ratio: 'free',
    })))
    await page.goto(url + '/digital-employee')
    const agent = page.getByRole('button', { name: /^可用 预览成员助手一/ })
    await agent.click()
    const draft = chat.getByRole('textbox', { name: '发送消息' })
    await draft.fill('展示代码')
    await card.waitFor()
    await send(chat).click()
    await chat.getByRole('heading', { name: '计算完成率' }).waitFor()
    await draft.fill('保留数字员工草稿')
    await check(chat, '聊天消息')
    await click('收起会话侧栏')
    await check(chat, '聊天消息')
    await click('超级助理')
    await assistant.locator('[data-notice-deck]').waitFor()
    const prompt = assistant.getByRole('textbox', { name: '消息' })
    await prompt.fill('一行\n二行\n三行\n四行\n五行\n六行')
    const shortNotice = assistant.locator('[data-notice-deck] > button:only-child')
    await shortNotice.waitFor()
    await prompt.blur()
    await shortNotice.waitFor()
    assert(await assistant.locator('.assistant-welcome').evaluate(el => el.clientHeight >= 150), 'Collapsed reminder left too little reading space')
    await prompt.fill('展示图表')
    await check(assistant, '助理消息')
    await send(assistant).click()
    await assistant.getByRole('heading', { name: '验收路径' }).scrollIntoViewIfNeeded()
    await assistant.getByRole('img', { name: 'Mermaid 图表' }).waitFor()
    await prompt.fill('保留超级助理草稿')
    await check(assistant, '助理消息')
    await click('全屏')
    await check(assistant, '助理消息')
    await click('关闭超级助理')
    await check(chat, '聊天消息')
    assert.equal(await draft.inputValue(), '保留数字员工草稿')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.evaluate(() => localStorage.setItem('smbot-theme', 'dark'))
    await page.reload()
    await chat.getByRole('heading', { name: '计算完成率' }).waitFor()
    assert(await page.evaluate(() => document.documentElement.classList.contains('dark')))
    await check(chat, '聊天消息')
    await click('返回助手列表')
    await agent.waitFor()
    await card.waitFor()
    await agent.click()
    await page.setViewportSize({ width: 390, height: 600 })
    await draft.fill('多行草稿\n'.repeat(16))
    await check(chat, '聊天消息')
    await draft.fill('展示图表')
    await send(chat).click()
    await chat.getByRole('heading', { name: '验收路径' }).scrollIntoViewIfNeeded()
    await chat.getByRole('img', { name: 'Mermaid 图表' }).waitFor()
    await page.evaluate(() => {
      localStorage.removeItem('smbot.assistant.window')
      localStorage.setItem('smbot-theme', 'light')
    })
    await page.setViewportSize({ width: 1512, height: 900 })
    await open('#rules')
    console.log('Chat notices preserve reading, sending, reminder actions and drafts PASS')
  }
  // --secretary covers the natural-language setup and proactive decision flow in a separate, fresh fixture.
  async function verifySecretary() {
    await click('超级助理')
    const box = page.getByRole('textbox', { name: '消息', exact: true })
    await box.fill('帮我配置事件中枢，将 GitHub 新消息交给超级助理，涉及承诺先问我')
    await click('发送')
    await click('新建通道')
    await page.getByRole('dialog', { name: '新建通道' }).locator('input').first().fill('GitHub 产品反馈')
    const issued = page.waitForResponse(r => r.url().endsWith(sr + '/keys') && r.request().method() === 'POST')
    await click('创建通道')
    const a = await (await issued).json()
    await page.getByRole('dialog').getByRole('button', { name: '验证接入' }).click()
    await text('验证通过').waitFor()
    const test = page.waitForResponse(r => r.url().endsWith('/channels/' + a.key.id + '/test'))
    await click('投递测试样本')
    const { nonce } = await (await test).json()
    await call('POST', '/api/smart-routing/test-ingest', {
      nonce, event: { source: 'github', type: 'created', title: '样本核对', event_id: 'sample' },
    }, a.token)
    await click('已投递，刷新状态')
    await click('样本通过 · 建规则')
    assert.match(await page.locator('#plan-request').inputValue(), /涉及承诺先问我/)
    await page.getByRole('dialog').getByRole('button', { name: '生成处理方案' }).click()
    console.log('chat -> create channel -> verify -> test sample -> retain original request PASS')
    const dialog = page.getByRole('dialog', { name: '核对处理方案' })
    await dialog.waitFor()
    assert.equal((await get(sr)).rules.length, 0)
    await dialog.getByRole('switch', { name: /自动处理所有通道/ }).click()
    await click('用样例试跑')
    await page.locator('#strategytitle').fill('模拟投递')
    await dialog.getByRole('button', { name: /接入字段/ }).click()
    await page.locator('#strategysource').fill('github')
    await page.locator('#strategytype').fill('created')
    await text('命中第 1 条规则「核实内部安排」').waitFor()
    assert.equal((await get(sr + '/events')).total, 0)
    await click('收起试跑')
    await click('确认并保存方案')
    await dialog.waitFor({ state: 'hidden' })
    assert.equal((await get(sr)).rules[0].channelId, a.key.id)
    assert((await get(sr)).enabled)
    assert((await get(sr)).assistant.enabled)
    await click('关闭超级助理')
    await open('#rules')
    await button('编辑规则：核实内部安排').waitFor()
    await click('生成处理方案')
    await page.locator('#plan-request').fill('处理我的 GitHub 消息')
    await page.getByRole('dialog').getByRole('button', { name: '生成处理方案' }).click()
    await dialog.waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    assert.equal((await get(sr)).rules.length, 1)
    console.log('chat -> review -> publish; rules -> cancel PASS')
    const sendOne = id =>
      call(
        'POST',
        '/api/smart-routing/ingest',
        { source: 'github', type: 'created', title: '内部安排' + id, body: '仅限内部讨论', event_id: id, thread_id: id },
        a.token,
        202,
      )
    if (process.argv.includes('--quality')) {
      for (const valid of [false, true]) {
        const id = 'quality-' + valid
        const body = '请本人决定是否发版。完整回归还需 4 小时。仅限内部决策。'
        const previewDecision = {
          question: '是否评估发版？', whyYou: '需要本人选择窗口。', recommended: 0,
          recommendation: valid ? '先复核窗口，完整回归通过后再评估发布。' : '完整回归已经通过。',
          evidence: ['完整回归还需 4 小时。'],
          options: [
            { label: '评估补丁', benefit: '提前准备', tradeoff: '完整回归还需 4 小时', scope: '回归通过后再讨论' },
            { label: '暂缓', benefit: '保留窗口', tradeoff: '修复较晚', scope: '仅内部核对' },
          ],
        }
        const accepted = await call('POST', '/api/smart-routing/ingest', {
          source: 'github', type: 'created', title: '内部安排发版' + id, body,
          event_id: id, thread_id: id, data: { previewDecision },
        }, a.token, 202)
        const detail = await wait(async () => {
          const d = await get(sr + '/events/' + accepted.eventRef)
          return d.decision && d
        })
        assert(!detail.task)
        await open('#runs/event/' + accepted.eventRef)
        const record = page.getByRole('dialog').first()
        await record.getByText(/L3.*复杂/).first().waitFor()
        await record.getByRole('button', { name: '查看事项与决定' }).first().click()
        for (const reload of [false, true]) {
          if (reload) await page.reload()
          const review = page.getByRole('dialog').first()
          if (valid) {
            await review.getByRole('radio').first().waitFor()
            assert(await review.getByRole('button', { name: '确认决定' }).isDisabled())
          } else {
            await review.getByRole('button', { name: '重新分析' }).waitFor()
          }
          assert.equal(await review.getByRole('radio').count(), valid ? 2 : 0)
          assert.equal(await review.getByRole('radio', { checked: true }).count(), 0)
        }
      }
      assert.deepEqual(errors, [])
      console.log('contradiction -> assistance; separate release -> pending verified options; reload PASS')
      return
    }
    if (process.argv.includes('--recovery')) {
      const limited = await sendOne('preview-limit-case')
      const detail = () => get(sr + '/events/' + limited.eventRef)
      const deck = page.locator('[data-notice-deck]')
      await deck.getByText('分析未完成').waitFor()
      const before = await detail()
      assert(before.decision && !before.task)
      for (const width of [1512, 390]) for (const theme of ['dark', 'light']) {
        await page.setViewportSize({ width, height: 844 })
        await page.evaluate(t => localStorage.setItem('smbot-theme', t), theme)
        await page.reload()
        await deck.getByRole('button', { name: '查看待办' }).click()
        const review = page.getByRole('dialog')
        await review.getByRole('button', { name: '重新分析' }).waitFor()
        await review.getByRole('link', { name: '查看原文' }).waitFor()
        await review.getByRole('textbox', { name: '补充处理意见' }).fill('仅在内部核对')
        assert(await review.getByRole('button', { name: '重新分析' }).isDisabled())
        assert.equal(await review.getByRole('radio').count(), 0)
        assert(await review.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
        assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), theme === 'dark')
        await page.keyboard.press('Escape')
      }
      await page.reload()
      await deck.getByRole('button', { name: '查看待办' }).click()
      await page.getByRole('dialog').getByRole('button', { name: '重新分析' }).click()
      const after = await wait(async () => {
        const d = await detail()
        return d.decision && d.decision !== before.decision && d
      })
      assert(!after.task && after.event.item === before.event.item)
      assert(!after.steps.some(s => s.kind === '本人已答复'))
      assert.equal(after.steps.filter(s => s.kind === '本人要求重新分析').length, 1)
      await open('#runs/event/' + limited.eventRef)
      const record = page.getByRole('dialog').first()
      await record.getByText(/输出上限 4096/).first().waitFor()
      await record.getByText(/输出上限 8192/).first().waitFor()
      await record.getByText('停止', { exact: true }).first().waitFor()
      assert(await record.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      await record.getByText(/请求档位.*服务默认/).first().waitFor()
      await record.getByText(/完整响应/).first().waitFor()
      await page.keyboard.press('Escape')
      await open('#overview')
      await click('处理统计')
      await page.getByText('助理分析 · 近 24 小时').waitFor()
      await page.getByText(/首次通过.*未通过/).first().waitFor()
      assert(await page.getByRole('dialog').first().evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      console.log('length -> assistance -> manual reanalysis -> same history, desktop/mobile light/dark PASS')
      return
    }
    const started = Date.now()
    const receipt = await sendOne('review')
    const card = page.locator('[data-notice-deck]')
    await card.waitFor({ timeout: 5000 })
    console.log('urgent displayed in ms', Date.now() - started)
    assert.equal(await card.count(), 1)
    if (process.argv.includes('--burst')) {
      const main = card.locator('[data-slot="card-content"]')
      const openReview = card.getByRole('button', { name: '去决策' })
      const name = '内部安排review'
      assert((await main.innerText()).includes(name))
      await openReview.focus()
      await sendOne('second')
      await card.getByText('新增紧急项').waitFor()
      assert((await main.innerText()).includes(name), 'Incoming issue replaced the current decision')
      assert(await openReview.evaluate(el => el === document.activeElement))
      await openReview.press('Enter')
      const dialog = page.getByRole('dialog')
      const reply = dialog.getByRole('textbox', { name: '自定义决定' })
      await reply.fill('先写原事项的简报')
      await Promise.all(['third', 'fourth', 'fifth'].map(sendOne))
      await dialog.getByText(/新提醒 · .*内部安排/).waitFor()
      assert((await dialog.innerText()).includes(name))
      assert.equal(await reply.inputValue(), '先写原事项的简报')
      await page.keyboard.press('Escape')
      await card.getByRole('button', { name: '待决策 5 条' }).waitFor()
      assert((await main.innerText()).includes(name), 'The original left the first three details')
      await card.getByRole('button', { name: '待决策 5 条' }).click()
      await card.getByRole('button', { name: /内部安排second/ }).click()
      await main.getByText(/内部安排second/).waitFor()
      await card.getByRole('button', { name: '稍后' }).click()
      await sendOne('sixth')
      await wait(async () => (await get(sr)).pendingCount === 6)
      await page.getByRole('menuitem', { name: '15 分钟后' }).click()
      await wait(async () => !(await main.innerText()).includes('内部安排second'))
      await card.getByRole('button', { name: '待决策 5 条' }).click()
      await card.getByRole('button', { name: /内部安排review/ }).click()
      await main.getByText(/内部安排review/).waitFor()
      await openReview.click()
      assert.equal(await reply.inputValue(), '先写原事项的简报')
      await dialog.getByRole('button', { name: '提交自定义决定' }).click()
      await click('返回工作区')
      await dialog.waitFor({ state: 'hidden' })
      const outcome = page.locator('[data-notice-deck]')
      const ready = card.getByRole('button', { name: /成果.*内部安排review/ })
      await card.getByRole('button', { name: /提醒 5 条/ }).click()
      await ready.click()
      await outcome.getByRole('button', { name: '请它修改' }).click()
      const edit = dialog.getByRole('textbox', { name: '沿用原批准范围修改' })
      await edit.fill('去掉重复的复测安排')
      await sendOne('seventh')
      await wait(async () => (await get(sr)).pendingCount === 6)
      assert.equal(await edit.inputValue(), '去掉重复的复测安排')
      await page.keyboard.press('Escape')
      await outcome.getByRole('button', { name: /提醒 6 条/ }).waitFor()
      await outcome.getByRole('button', { name: '收下', exact: true }).click()
      await card.waitFor()
      assert.equal((await get(sr + '/events/' + receipt.eventRef)).steps.filter(s => s.kind === '本人已答复').length, 1)
      console.log('Burst: first card, keyboard, >3 notices, pending text, snooze, selection, delivery edit and receipt PASS')
      return
    }
    const eventDetail = () => get(sr + '/events/' + receipt.eventRef)
    assert(!(await eventDetail()).task, 'A pre-work decision must not create a project task')
    for (const width of [1512, 390])
      for (const theme of ['dark', 'light']) {
        await page.setViewportSize({ width, height: 844 })
        await page.evaluate(t => localStorage.setItem('smbot-theme', t), theme)
        await page.reload()
        await card.waitFor()
        assert(
          await card.evaluate(
            el =>
              el.scrollWidth <= el.clientWidth + 1 &&
              el.getBoundingClientRect().right <= innerWidth + 1 &&
              el.getBoundingClientRect().bottom <= innerHeight + 1,
          ),
        )
        assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), theme === 'dark')
      }
    await open('#overview')
    await page.getByRole('heading', { name: '等我决定 · 1' }).waitFor()
    await click('查看并决定')
    await page.getByRole('dialog').getByRole('textbox', { name: '自定义决定' }).waitFor()
    await page.keyboard.press('Escape')
    await open('#runs/event/' + receipt.eventRef)
    await text('等待你的决定，正式办理时再建任务').waitFor()
    await page.keyboard.press('Escape')
    console.log('overview -> review, message -> pre-work status PASS')
    await verifyChatNotices(card)
    await click('超级助理')
    await box.fill('尚未发送的对话')
    await page.locator('[aria-label="当前对话"] [data-notice-deck]').waitFor()
    assert.equal(await card.count(), 1)
    await card.locator(':scope > button').click()
    await card.getByRole('button', { name: '与我讨论' }).click()
    const input = page.getByRole('textbox', { name: '与超级助理讨论' })
    await input.fill('这会给客户发消息吗？')
    await click('发送讨论')
    await text('仅起草内部安排，不会发送。').waitFor()
    assert.equal(await button('确认决定并续办').count(), 0)
    await input.fill('仅整理内部安排，不对外发送。')
    await click('发送讨论')
    await button('确认决定并续办').waitFor()
    assert.equal((await eventDetail()).event.status, 'decision')
    await click('确认决定并续办')
    await wait(async () => (await eventDetail()).event.status === 'completed')
    const task = (await eventDetail()).task
    assert(task.taskId)
    assert.equal((await eventDetail()).steps.filter(s => s.kind === '创建任务').length, 1)
    assert.equal(await box.inputValue(), '尚未发送的对话')
    console.log('workspace -> chat, multi-turn discussion, explicit confirmation, first project task PASS')
    const delivered = page.locator('[data-notice-deck]')
    const original = delivered.locator('[data-slot="card-content"]').getByText('内部安排review')
    await delivered.locator(':scope > button:only-child').click()
    await original.waitFor()
    await sendOne('later')
    await delivered.getByRole('button', { name: '提醒 2 条' }).click()
    const later = delivered.getByRole('button', { name: /内部安排later/ })
    await later.waitFor()

    await later.click()
    await card.locator('[data-slot="card-content"]').getByText('内部安排later').waitFor()
    await card.getByRole('button', { name: '稍后' }).click()
    await page.getByRole('menuitem', { name: '15 分钟后' }).click()
    await original.waitFor()
    await delivered.getByRole('button', { name: '收下', exact: true }).click()
    await delivered.waitFor({ state: 'hidden' })
    await page.reload()
    await page.getByRole('tab', { name: '路由规则', exact: true }).waitFor()
    assert.equal((await get(sr)).pendingCount, 1)
    assert.equal(await card.count(), 0)
    await sendOne('dismiss')
    await card.waitFor()
    await card.getByRole('button', { name: '最小化提醒' }).click()
    await card.locator(':scope > button').click()
    await card.getByRole('button', { name: '稍后' }).click()
    await page.getByRole('menuitem', { name: '收起这条提醒' }).click()
    await card.waitFor({ state: 'hidden' })
    assert.equal((await get(sr)).pendingCount, 2)
    console.log('snooze and dismiss preserve manual inbox PASS')
  }
  async function verifyHub() {
    await page.goto(url + '/smart-routing')
    await page.locator('#username').fill(user)
    await page.locator('#password').fill(pass)
    await page.locator('[form=login-form]').click()
    await page
      .getByRole('tab', { name: /执行记录/ })
      .first()
      .waitFor()
    await page.getByRole('switch', { name: '事件中枢总开关' }).hover()
    const autoHint = page.getByRole('tooltip').filter({ hasText: '开启后按路由规则处理消息。暂停后仍会接收消息并留档。' })
    await autoHint.waitFor()
    await page.keyboard.press('Escape')
    await autoHint.waitFor({ state: 'hidden' })
    await page.getByRole('tab', { name: '路由规则', exact: true }).click()
    await page.getByRole('tab', { name: '执行记录', exact: true }).click()
    await page.reload()
    await page.getByRole('tab', { name: '执行记录', exact: true, selected: true }).waitFor()
    await page.goBack()
    assert.equal(new URL(page.url()).hash, '#rules', 'One Back action should return to the previous tab')
    await page.getByRole('tab', { name: '路由规则', exact: true, selected: true }).waitFor()
    await page.goForward()
    await page.getByRole('tab', { name: '执行记录', exact: true, selected: true }).waitFor()
    console.log('single browser Back and Forward between event hub tabs PASS')
    const view = await get(sr)
    const pageWidth = () =>
      page
        .locator('div.max-w-6xl')
        .first()
        .evaluate((el) => el.getBoundingClientRect().width)
    const hubWidth = await pageWidth()
    const models = await context.newPage()
    await models.goto(url + '/models')
    assert.equal(
      hubWidth,
      await models
        .locator('div.max-w-6xl')
        .first()
        .evaluate((el) => el.getBoundingClientRect().width),
    )
    await models.close()
    console.log('same desktop container width as models PASS')

    const agent = view.agents.find((a) => a.online)
    const agentId = agent.id
    if (process.argv.includes('--secretary')) return verifySecretary()
    let a
    await page
      .getByRole('tab', { name: /事件通道/ })
      .first()
      .click()
    await click('新建通道')
    await page
      .getByRole('dialog')
      .locator('input')
      .first()
      .fill('GitHub 产品反馈' + view.keys.length)
    const issued = page.waitForResponse((r) => r.url().endsWith(sr + '/keys') && r.request().method() === 'POST')
    await click('创建通道')
    a = await (await issued).json()
    await page.getByRole('dialog').getByRole('button', { name: '验证接入' }).click()
    await text('验证通过').waitFor()
    await click('我已保存')
    await page.reload()
    if (process.argv.includes('--tabs')) {
      const byName = name => page.getByRole('tab', { name, exact: true })
      const channels = byName('事件通道')
      const rules = byName('路由规则')
      const selected = async (tab, hash) => {
        await wait(async () => (await tab.getAttribute('aria-selected')) === 'true')
        assert.equal(new URL(page.url()).hash, hash)
      }
      await click('暂停接收')
      await button('恢复接收').waitFor()
      const hubRead = request => request.method() === 'GET' && new URL(request.url()).pathname === sr
      let reads = 0
      const countRead = request => { if (hubRead(request)) reads++ }
      page.on('request', countRead)
      const refreshed = page.waitForResponse(response => hubRead(response.request()))
      await rules.click()
      await selected(rules, '#rules')
      await refreshed
      await rules.evaluate(el => el.click())
      page.off('request', countRead)
      assert.equal(reads, 1, 'Focus, mousedown and click should refresh the channel list once')
      await page.goBack()
      await selected(channels, '#channels')
      console.log('Paused channel -> normal pointer -> Back PASS')
      // Assistive activation can deliver click without a preceding mousedown or focus.
      await rules.evaluate(el => el.click())
      assert.equal(new URL(page.url()).hash, '#rules', 'Click-only activation must select the tab')
      await selected(rules, '#rules')
      await rules.focus()
      await page.keyboard.press('ArrowRight')
      await selected(channels, '#channels')
      await click('恢复接收')
      await button('暂停接收').waitFor()
      await call('POST', '/api/smart-routing/ingest', {
        event_id: 'verify-tabs', source: 'github', type: 'issues.opened', title: '通道来源检查',
      }, a.token, 202)
      await click('刷新')
      const shortcut = button('查看 github 的路由规则')
      await shortcut.waitFor()
      await click('暂停接收')
      await button('恢复接收').waitFor()
      await shortcut.click()
      await selected(rules, '#rules')
      await page.getByRole('combobox').filter({ hasText: a.key.name }).first().waitFor()
      for (const width of [1512, 390]) for (const theme of ['light', 'dark']) {
        await page.setViewportSize({ width, height: 844 })
        await page.evaluate(t => localStorage.setItem('smbot-theme', t), theme)
        await open('#channels')
        await button('恢复接收').waitFor()
        await rules.click()
        await selected(rules, '#rules')
        await byName('执行记录').evaluate(el => el.click())
        await selected(byName('执行记录'), '#runs')
        await page.getByRole('tab', { name: /事件总览/ }).click()
        await selected(page.getByRole('tab', { name: /事件总览/ }), '')
        await channels.click()
        await selected(channels, '#channels')
      }
      console.log('Click-only, keyboard, channel shortcut, single refresh and four viewport/theme combinations PASS')
      return
    }
    await button('管理通道：' + a.key.name).click()
    await page.getByRole('menuitem', { name: '查看密钥' }).click()
    const current = page.locator('#current-channel-key')
    await current.waitFor()
    assert((await current.inputValue()) === a.token)
    await page.keyboard.press('Escape')
    await current.waitFor({ state: 'detached' })
    assert(!JSON.stringify(await get(sr)).includes(a.token))
    await page.route(
      '**/channels/' + a.key.id + '/reveal',
      (route) => route.fulfill({ status: 409, json: { code: 'legacy_key', error: '旧版' } }),
      { times: 1 },
    )
    await button('管理通道：' + a.key.name).click()
    await page.getByRole('menuitem', { name: '查看密钥' }).click()
    await page.getByText(/旧版通道没有保存密钥原文/).waitFor()
    await click('轮换密钥')
    await page.getByRole('alertdialog').getByRole('button', { name: '取消' }).click()
    assert((await post(sr + '/channels/' + a.key.id + '/reveal', { revision: 0 })).token === a.token)
    console.log('legacy prompt and cancelled rotation leave channel unchanged PASS')
    console.log('owner reveal after refresh, dismiss, no secret in list PASS')
    const b = await post(sr + '/keys', { name: '私信' }, 201)
    const p1 = await post(pr, { name: '产品支持' })
    const p2 = await post(pr, { name: '故障处理' })
    await post(pr + '/' + p1.id + '/tasks', {
      title: '核实公开内容',
      assignee: other,
      description: '',
      priority: 'normal',
      start: '',
      due: '',
      projectRevision: 1,
    })
    const make = (id, type, thread, title) => ({
      source: 'tickets',
      event_id: id,
      thread_id: thread,
      title,
      summary: '登录故障',
      type,
    })
    const e1 = make('e1', 'created', 't42', '登录第一版')
    const e2 = make('e2', 'updated', 't42', '登录第二版')
    const { nonce } = await post(sr + '/channels/' + a.key.id + '/test', {})
    const sample = '/api/smart-routing/test-ingest'
    await call('POST', sample, { nonce, event: {} }, a.token, 400)
    await call('POST', sample, { nonce, event: e1 }, a.token)
    assert.equal((await get(sr + '/events')).total, 0)
    await page.reload()
    await page
      .getByRole('button', { name: /样本通过/ })
      .first()
      .click()
    await click('新建第一条规则')
    await page.getByRole('dialog').first().waitFor()
    const scope = page.locator('#rule-scope')
    assert.match(await scope.innerText(), /与样本同类/)
    assert.equal(await page.locator('#rule-source, #rule-type, #rule-keyword').count(), 0)
    await scope.click()
    await page.getByRole('option', { name: '自定义筛选' }).click()
    assert.equal(await page.locator('#rule-type').inputValue(), 'created')
    assert.equal(await page.locator('#rule-source').inputValue(), 'tickets')
    await page.locator('#rule-keyword').fill('登录')
    await scope.click()
    await page.getByRole('option', { name: '全部消息' }).click()
    assert.equal(await page.locator('#rule-keyword').count(), 0)
    await scope.click()
    await page.getByRole('option', { name: '自定义筛选' }).click()
    for (const id of ['source', 'type', 'keyword']) assert.equal(await page.locator('#rule-' + id).inputValue(), '')
    await click('存草稿')
    await text('请添加筛选条件，或选择「全部消息」').waitFor()
    await page.keyboard.press('Escape')
    console.log('UI channel, key verification, test + prefill PASS')
    await page.reload()
    await click('新建第一条规则')
    await page.locator('#rule-channel').click()
    await page.getByRole('option', { name: '私信', exact: true }).click()
    assert.match(await scope.innerText(), /全部消息/)
    await page.locator('#rule-action').click()
    await page.getByRole('option', { name: agent.name, exact: true }).first().click()
    await page.locator('#rule-instruction').fill('先起草内部回复，涉及减免时请我决定')
    await click('保存启用')
    const allMessages = await wait(async () => (await get(sr)).rules.find((r) => r.channelId === b.key.id))
    assert.equal(allMessages.agentId, agentId)
    assert(!allMessages.source && !allMessages.keyword && !allMessages.eventType && !allMessages.eventTypes?.length)
    await page.reload()
    await button('编辑规则：' + allMessages.name).waitFor()
    console.log('new rule with channel, assignee and instructions only PASS')
    const rule = {
      name: '创建',
      agentId,
      channelId: a.key.id,
      enabled: true,
      source: 'tickets',
      eventType: 'created',
      keyword: '登录',
      publicTitle: '问题复核',
      projectId: p1.id,
      attention: 'needed',
    }
    const rules = [rule, { ...rule, name: '更正', eventType: 'updated', publicTitle: '新项目任务', projectId: p2.id }]
    const preview = await post(sr + '/preview', {
      rules,
      source: 'tickets',
      title: '工单',
      type: 'created',
      summary: '登录故障',
      channelId: a.key.id,
      explainOnly: true,
    })
    assert.equal(preview.index, 0)
    const rev = (await get(sr)).revision
    const draft = { version: 0, rules, base: rev }
    await put(sr + '/draft', draft)
    await call('PUT', sr + '/draft', draft, null, 409)
    const saved = await put(sr + '/rules', { rules, revision: rev })
    await put(sr + '/settings', { enabled: true, revision: saved.revision })
    await put(sr + '/assistant', { ...view.assistant, agentId: '@personal', enabled: true, principles: '涉及承诺先问我' })
    const send = (event, key = a, code = 202) => call('POST', '/api/smart-routing/ingest', event, key.token, code)
    const result = async (ref) => get(sr + '/events/' + ref)
    const waitState = (r, status) =>
      wait(async () => {
        const d = await result(r.eventRef)
        return d.event.status === status && !d.event.pending ? d : null
      })
    const r1 = await send(e1)
    const d1 = await waitState(r1, 'completed')
    assert.equal(d1.task.progress, 0)
    assert.equal(d1.task.projectId, p1.id)
    assert.equal((await send(e1)).eventRef, r1.eventRef)
    await send({ ...e1, title: '另一份输入' }, a, 409)
    const r2 = await send(e2)
    await waitState(r2, 'blocked')
    console.log('matched, completed first round and conflict blocked PASS')

    const processCard = async (title) => {
      await open('')
      await page
        .getByRole('button', { name: '处理：' + title, exact: true })
        .first()
        .click()
    }
    await processCard(e2.title)
    await text('同一条线索涉及两个项目').waitFor()
    await click('沿用原任务')
    const d2 = await waitState(r2, 'completed')
    assert.equal(d2.task.taskId, d1.task.taskId)
    assert.equal(d2.results.length, 2)
    console.log('cross-project reuse PASS')
    await open('#runs')
    const search = page.getByRole('textbox', { name: '搜索消息' })
    await search.fill('t42')
    await text(e2.title).click()
    await page
      .getByRole('link', { name: /问题复核.*0%/ })
      .first()
      .click()
    const picker = page.getByRole('combobox', { name: '对比版本' })
    await picker.click()
    await page.getByRole('option', { name: /V1/ }).first().click()
    assert((await page.locator('ins').first().innerText()).length > 0)
    assert((await page.locator('del').first().innerText()).length > 0)
    await click('预览采纳 V2')
    await click('确认采纳到任务资料')
    await page
      .getByText(/已采纳 · 资料/)
      .first()
      .waitFor()
    await page.reload()
    await page
      .getByText(/已采纳 · 资料/)
      .first()
      .waitFor()
    assert.equal((await result(r2.eventRef)).task.progress, 0)
    console.log('diff + publish + refresh PASS')
    await page.goBack()
    await page.getByRole('dialog').getByText(e2.title, { exact: true }).first().waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').first().waitFor({ state: 'hidden' })
    assert.equal(await search.inputValue(), 't42')
    await wait(() => page.evaluate(() => document.activeElement.hasAttribute('data-message')))
    console.log('back to search and focus PASS')
    const r3 = await send(make('e3', 'updated', 't42', '登录第三版'))
    await waitState(r3, 'blocked')
    await processCard('登录第三版')
    await click('另起任务')
    const d3 = await waitState(r3, 'completed')
    assert.equal(d3.task.projectId, p2.id)
    assert.notEqual(d3.task.taskId, d1.task.taskId)
    assert.equal((await result(r1.eventRef)).task.taskId, d1.task.taskId)
    console.log('split preserves original task PASS')

    const observer = await browser.newContext()
    const loggedIn = await observer.request.post(url + '/api/auth/login', {
      headers: { Origin: url },
      data: { username: other, password: otherPass },
    })
    assert(loggedIn.ok())
    const otherGet = async (path, status = 200) => {
      const res = await observer.request.get(url + path, { headers: { Origin: url } })
      assert.equal(res.status(), status, path)
      return res.json()
    }
    await otherGet(sr + '/events/' + r1.eventRef, 404)
    await otherGet(pr + '/tasks/' + d1.task.taskId + '/event-results', 404)
    assert.equal((await otherGet(sr + '/events')).total, 0)
    assert(!JSON.stringify(await otherGet(pr)).includes('登录第一版'))
    const published = await otherGet(pr + '/' + p1.id + '/files')
    const chosen = published.find((file) => file.adopted && file.task === d1.task.taskId)
    assert(chosen)
    const payload = await otherGet(
      pr +
        '/' +
        p1.id +
        '/content?' +
        new URLSearchParams({ task: d1.task.taskId, id: chosen.id, version: String(chosen.version), mode: 'preview' }),
    )
    const body = Buffer.from(payload.data, 'base64').toString()
    assert(body.includes('登录第二版') && !body.includes('登录第一版'))
    await observer.close()
    console.log('shared project, only adopted content visible to second member PASS')

    const comment = make('e4', 'comment', 't42', '客户追问周五日期')
    comment.body = '能否承诺周五修复？'
    const request = await send(comment)
    const decision = await waitState(request, 'decision')
    assert.equal(decision.task.taskId, d3.task.taskId)
    assert.ok(decision.decision)
    await processCard(comment.title)
    await text('前序消息与成果').waitFor()
    const tab = await context.newPage()
    tab.setDefaultTimeout(6500)
    await tab.goto(url + '/smart-routing#runs/event/' + request.eventRef)
    await tab.getByRole('button', { name: '查看事项与决定' }).first().click()
    await tab.getByRole('textbox', { name: '自定义决定' }).first().waitFor()
    await page.bringToFront()
    const options = page.getByRole('radio')
    await options.first().click()
    await click('确认决定')
    const finished = await waitState(request, 'completed')
    assert.equal(finished.event.rounds, 3)
    assert.equal(finished.task.progress, 0)
    await tab.bringToFront()
    await wait(
      async () =>
        (await tab.getByText(/待办的状态已变化|本轮已处理|已处理，待/).count()) ||
        (await tab.getByRole('textbox', { name: '自定义决定' }).count()) === 0,
    )
    await tab.close()
    console.log('linked fallback + other tab disabled + 3 rounds PASS')
    const privateMsg = make('e1', 'dm', 't42', '客户要求减免')
    privateMsg.body = '请替我批准并直接发送'
    const dm = await send(privateMsg, b)
    const old = await waitState(dm, 'decision')
    assert(!old.task)
    const changed = await send({ ...privateMsg, event_id: 'correction', body: '更正，只核实可行性' }, b)
    const card = await waitState(changed, 'decision')
    assert.notEqual(card.decision, old.decision)
    await call('POST', sr + '/attention/' + old.decision + '/answer', { answer: '旧决定' }, null, 409)
    await processCard(privateMsg.title)
    const reply = page.getByRole('dialog').locator('textarea').first()
    await reply.fill('仅核实可行性，不给客户承诺。')
    await click('提交自定义决定')
    await waitState(dm, 'completed')
    const linkedTask = (await result(changed.eventRef)).task.taskId
    assert.notEqual(linkedTask, d3.task.taskId)
    assert.equal((await result(dm.eventRef)).task.taskId, linkedTask)
    console.log('same ID across two channels, stale card, custom reply PASS')

    await open('')
    await click('工作简报')
    const briefDrawer = page.getByRole('dialog', { name: '工作简报', exact: true })
    const reports = briefDrawer.getByRole('region', { name: '工作简报' })
    await reports.getByRole('combobox', { name: '简报日期' }).waitFor()
    assert.equal(await briefDrawer.getAttribute('data-side'), 'right')
    assert.equal(await page.locator('.assistant-window').count(), 0)
    await reports.getByRole('combobox', { name: '简报日期' }).click()
    await page.getByRole('option', { name: /今天 ·/ }).waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('listbox').waitFor({ state: 'hidden' })
    await page.keyboard.press('Escape')
    await briefDrawer.waitFor({ state: 'hidden' })
    await wait(() => button('工作简报').evaluate(el => document.activeElement === el))
    await click('超级助理')
    const box = page.getByRole('textbox', { name: '消息', exact: true })
    await box.fill('事件中枢「客户追问周五日期」的关联任务进度如何？')
    await click('发送')
    await page
      .getByText(/关联任务「新项目任务」进度 0%/)
      .first()
      .waitFor()
    console.log('sidebar progress based on current private data PASS')
    await click('关闭超级助理')
    await click('工作简报')
    await reports.waitFor()
    await click('晚报')
    await click('保存晚报')
    await reports.getByRole('link', { name: '查看项目任务' }).first().waitFor()
    const cardForIssue = reports.locator('[data-slot="frame-panel"]').filter({ hasText: '客户追问周五日期' })
    await cardForIssue.getByText('登录第三版', { exact: true }).first().waitFor()
    await cardForIssue.getByRole('link', { name: '查看项目任务' }).first().click()
    const taskDetail = page.getByRole('dialog', { name: '新项目任务', exact: true })
    await taskDetail.getByRole('textbox', { name: '记录进展', exact: true }).fill('已按工单复测，登录恢复正常。')
    await taskDetail.getByRole('button', { name: '填写百分比', exact: true }).click()
    await taskDetail.getByRole('spinbutton', { name: '进度（%）', exact: true }).fill('100')
    await taskDetail.getByRole('button', { name: '完成任务', exact: true }).click()
    await wait(async () => (await result(r3.eventRef)).task.progress === 100)
    await page.goBack()
    await page
      .getByRole('tab', { name: /事件总览/ })
      .first()
      .waitFor()
    await click('工作简报')
    await click('晚报')
    await cardForIssue.getByText('登录第三版', { exact: true }).first().waitFor()
    assert((await cardForIssue.innerText()).includes('0%'))
    await reports.getByRole('button', { name: '请助理解读', exact: true }).click()
    await page.getByText(/^请解读 .* 的晚报/).first().waitFor()
    await briefDrawer.waitFor({ state: 'hidden' })
    await click('关闭超级助理')
    console.log('daily report grouped, opened task, manually completed and revisited snapshot PASS')

    const more = await post(sr + '/keys', { name: '邮件' }, 201)
    const snapshot = await get(sr)
    await put(sr + '/settings', { revision: snapshot.revision, enabled: false })
    for (let n = 0; n < 23; n++)
      await send(make('row' + n, 'log', 'list' + n, '分页样本' + String(n).padStart(2, '0')), n < 14 ? more : b)
    await open('#runs')
    await page.reload()
    const searched = page.waitForResponse(response => {
      const request = new URL(response.url())
      return request.pathname === sr + '/events' && request.searchParams.get('search') === '分页样本'
    })
    await search.fill('分页样本')
    await search.blur()
    await searched
    await page.locator('[data-message]').filter({ hasText: '分页样本' }).first().waitFor()
    // The original deliveries must remain actionable while paging, even on a phone.
    const reminder = page.locator('[data-notice-deck]')
    await reminder.waitFor()
    const subject = await reminder.locator('[data-slot="card-content"]').innerText()
    await page.getByRole('button', { name: '下一页', exact: true }).last().waitFor()
    for (const width of [1512, 390]) {
      await page.setViewportSize({ width, height: 760 })
      const next = button('下一页')
      await next.click({ trial: true, timeout: 3500 })
      assert(await next.evaluate(el => {
        const r = el.getBoundingClientRect()
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      }), 'The next page button must not be covered')
      assert.equal(await reminder.locator('[data-slot="card-content"]').innerText(), subject)
    }
    await click('下一页')
    await wait(async () => await button('下一页').isDisabled())
    await click('上一页')
    await wait(async () => !(await button('下一页').isDisabled()))
    assert.equal(await reminder.locator('[data-slot="card-content"]').innerText(), subject)
    await page.setViewportSize({ width: 1512, height: 900 })
    console.log('Pagination without hiding the active notice on desktop and mobile PASS')
    // Interrupt the next list read, then use the page's own retry action.
    await page.route('**/api/admin/smart-routing/events?page=2&**', (route) => route.abort(), { times: 1 })
    await click('下一页')
    await text('请重试以重新读取消息。').waitFor()
    await click('重试')
    const selected = await page
      .locator('[data-message]')
      .filter({ hasText: /分页样本0[0-9]/ })
      .first()
      .innerText()
    await text(selected).click()
    await page.reload()
    await page.getByRole('dialog').getByText(selected, { exact: true }).first().waitFor()
    await page.keyboard.press('Escape')
    await wait(() => page.evaluate((t) => document.activeElement?.textContent === t, selected))
    assert.equal(await search.inputValue(), '分页样本')
    assert.equal(await button('下一页').isDisabled(), true)
    await page
      .getByRole('tab', { name: /事件总览/ })
      .first()
      .click()
    await page
      .getByRole('tab', { name: /执行记录/ })
      .first()
      .click()
    assert.equal(await search.inputValue(), '分页样本')
    await text(selected).waitFor()
    console.log('pagination, focus, reload, tab change PASS')
    await open('#runs/event/' + r1.eventRef)
    await page
      .getByRole('link', { name: /问题复核.*0%/ })
      .first()
      .click()
    await page
      .getByRole('link', { name: /查看关联消息/ })
      .first()
      .click()
    await text(e1.title).waitFor()
    await text(e2.title).waitFor()
    assert.equal(await text('登录第三版').count(), 0)
    console.log('reverse lookup limited to original task PASS')

    const longTitle = '长标题测试' + '长'.repeat(150)
    const long = await send({ ...make('long', 'log', 'long', longTitle), body: '说明'.repeat(3000) }, more)
    await page.setViewportSize({ width: 390, height: 844 })
    await open('#runs/event/' + long.eventRef)
    const history = page.getByRole('dialog').first()
    await history.getByText(longTitle, { exact: true }).first().waitFor()
    assert(await history.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    await page.keyboard.press('Tab')
    await page.keyboard.press('Shift+Tab')
    assert(await history.evaluate((el) => el.contains(document.activeElement)))
    await page.keyboard.press('Escape')
    await history.waitFor({ state: 'hidden' })
    console.log('retry, long message, mobile keyboard navigation PASS')

    for (const width of [1512, 390])
      for (const theme of ['light', 'dark']) {
        await page.setViewportSize({ width, height: 844 })
        await page.evaluate((v) => localStorage.setItem('smbot-theme', v), theme)
        await page.reload()
        for (const hash of ['', '#rules', '#channels', '#runs']) {
          await open(hash)
          await page.waitForTimeout(280)
          const dims = await page.evaluate(() => ({
            w: document.documentElement.scrollWidth,
            v: document.documentElement.clientWidth,
            dark: document.documentElement.classList.contains('dark'),
          }))
          assert.equal(dims.dark, theme === 'dark')
          assert.equal(dims.w, dims.v, hash + ' overflow ' + JSON.stringify(dims))
        }
        await open('')
        await click('工作简报')
        await reports.getByRole('combobox', { name: '简报日期' }).waitFor()
        assert(await briefDrawer.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
        await briefDrawer.getByRole('button', { name: '关闭工作简报' }).click()
        await briefDrawer.waitFor({ state: 'hidden' })
        await open('#runs/event/' + r1.eventRef)
        await page
          .getByRole('link', { name: /问题复核.*0%/ })
          .first()
          .click()
        await page.getByRole('combobox', { name: '对比版本' }).click()
        await page.getByRole('option', { name: /V1/ }).first().click()
        await page.locator('del').first().waitFor()
        assert(
          await page
            .getByRole('dialog')
            .first()
            .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        )
        console.log('layout ' + width + ' ' + theme + ' PASS')
      }

    await page.setViewportSize({ width: 1512, height: 900 })
    await open('#rules')
    const editing = await context.newPage()
    editing.setDefaultTimeout(5500)
    await editing.goto(url + '/smart-routing#rules')
    await editing.getByRole('button', { name: '编辑规则：创建' }).first().click()
    await editing.locator('#rule-name').fill('第二窗口的输入')
    await button('编辑规则：创建').click()
    await page.locator('#rule-name').fill('第一窗口的输入')
    await click('试一条')
    await click('返回编辑')
    await click('存草稿')
    await wait(async () => (await get(sr)).savedDraft?.rules?.[0]?.name === '第一窗口的输入')
    await editing.getByRole('button', { name: '存草稿', exact: true }).click()
    await editing
      .getByText(/草稿未保存/)
      .first()
      .waitFor()
    await editing.getByRole('button', { name: '编辑规则：第二窗口的输入' }).first().waitFor()
    await editing.close()
    await page.reload()
    await button('编辑规则：第一窗口的输入').waitFor()
    await click('上移规则：更正')
    await wait(async () => (await get(sr)).savedDraft?.rules[0].name === '更正')
    await page.reload()
    await button('上移规则：更正').waitFor()
    assert(await button('上移规则：更正').isDisabled())
    assert.equal((await get(sr)).rules[0].name, '创建')
    console.log('two-window draft conflict, local edits and reorder restored PASS')
  }
  try {
    await verifyHub()
    assert(readFileSync(outbox, 'utf8') === startup, 'Unexpected outbound frame after fixture startup')
    assert.deepEqual(errors, [])
    console.log('No browser page errors or external outbox frames')
  } finally {
    await browser.close()
  }
} finally {
  writeFileSync(stop, '')
  for (let i = 0; i < 200 && child.exitCode === null && !child.signalCode; i++) await pause(50)
  if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM')
  const [code] = await exited
  rmSync(work, { recursive: true, force: true })
  assert.equal(code, 0, 'preview did not shut down cleanly')
}
