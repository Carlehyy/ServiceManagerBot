import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Runs inside the synthetic ACP browser journey with a fresh conversation.
export async function verifyMobileReading({ outbox, page, chat, button, click, draft, agent }) {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await click('会话操作', chat)
  await page.getByRole('menuitem', { name: '新建会话' }).click()
  await chat.getByLabel('可以这样开始').waitFor()
  const question = '请汇总工作情况。\n' + '记录已经验收的内容，并标出需要确认的细节。\n'.repeat(18) + '下周优先核对附件预览。'
  await draft.fill(question)
  await click('发送', chat)
  const reply = chat.locator('.ai-content').last()
  await reply.getByText(/普通回复/).first().waitFor()
  const viewport = chat.getByLabel('聊天消息')
  const nav = page.getByRole('navigation', { name: '手机快捷导航' })
  assert.equal(await nav.isVisible(), false)
  for (const width of [320, 390, 399, 400, 430]) {
    await page.setViewportSize({ width, height: 844 })
    await page.waitForFunction(w => document.querySelector('[aria-label="聊天消息"]')?.clientWidth === w, width)
    const area = await reply.boundingBox()
    const prompt = await chat.locator('[data-question] [data-slot="bubble-content"]').first().boundingBox()
    assert.equal(area.width, width - 32)
    assert.equal(prompt.x, area.x)
    assert.equal(prompt.width, area.width)
    assert(await button('快捷内容', chat).isVisible())
    await verifyToolRow(chat)
    assert.equal(await viewport.evaluate(el => el.scrollWidth), width)
  }

  const quick = button('快捷内容', chat)
  assert.equal(await quick.innerText(), '')
  assert(await quick.locator('svg').isVisible())
  await quick.tap()
  await page.getByRole('menuitem', { name: '快捷内容设置' }).waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('menu').waitFor({ state: 'hidden' })

  // Pause following, then expand without moving the start of the prompt.
  await page.setViewportSize({ width: 390, height: 560 })
  await draft.focus()
  assert(await button('快捷内容', chat).isVisible())
  await viewport.click({ position: { x: 8, y: 16 } })
  await viewport.evaluate(el => { el.scrollTop = 0 })
  await button('快捷内容', chat).waitFor({ state: 'hidden' })
  const toggle = button('展开原文', chat)
  await toggle.waitFor()
  assert.equal(await toggle.innerText(), '')
  assert(await toggle.locator('svg').isVisible())
  const prompt = chat.locator('[data-question]').first()
  const collapsed = await prompt.boundingBox()
  await toggle.click()
  const collapse = button('收起原文', chat)
  await collapse.waitFor()
  assert.equal(await collapse.innerText(), '')
  assert.equal(await collapse.getAttribute('aria-expanded'), 'true')
  const expanded = await prompt.boundingBox()
  assert(expanded.height > collapsed.height + 250)
  assert(Math.abs(expanded.y - collapsed.y) <= 1)
  await click('收起原文', chat)
  await click('提问操作', chat)
  await page.getByRole('menuitem', { name: '从此处分支' }).waitFor()
  await page.getByRole('menuitem', { name: '引用消息' }).click()
  await button('取消引用', chat).waitFor()
  await page.waitForFunction(() => document.activeElement?.id === 'employee-message')
  assert(await button('快捷内容', chat).isVisible())
  await click('取消引用', chat)
  await draft.focus()
  await click('回到最新消息', chat)
  await page.waitForFunction(() => {
    const el = document.querySelector('[aria-label="聊天消息"]')
    return el.scrollHeight - el.clientHeight - el.scrollTop < 2
  })
  await draft.fill('继续核对这份记录')
  await click('返回助手列表', chat)
  await nav.waitFor()
  await agent.click()
  await draft.waitFor()
  assert.equal(await draft.inputValue(), '继续核对这份记录')
  await page.reload()
  await draft.waitFor()
  assert.equal(await draft.inputValue(), '继续核对这份记录')
  // Rotating the phone across the desktop breakpoint must keep an in-flight upload alive.
  const upload = '**/files?conversationId=*'
  const pending = Promise.withResolvers()
  const replyToUpload = async route => {
    await pending.promise
    // Synthetic previews have no backing Daemon. Return its standard workspace-relative path.
    await route.fulfill({ json: { path: '附件/00000000-0000-4000-8000-000000000001/rotation.txt' } })
  }
  await page.route(upload, replyToUpload, { times: 1 })
  const request = page.waitForRequest(upload)
  await chat.getByLabel('选择附件').setInputFiles({ name: 'rotation.txt', mimeType: 'text/plain', buffer: Buffer.from('旋转屏幕') })
  await request
  await page.setViewportSize({ width: 1440, height: 900 })
  await button('新建会话', chat).waitFor()
  pending.resolve()
  await button('移除附件 rotation.txt', chat).click({ timeout: 5000 })
  assert(await draft.isEnabled())
  assert.equal(await draft.inputValue(), '继续核对这份记录')
  assert.equal(await button('展开原文', chat).count(), 0)
  await page.setViewportSize({ width: 390, height: 844 })
  // Switch the actual palette without changing light/dark mode or losing the draft.
  const bubble = viewport.locator('[data-question] [data-slot="bubble-content"]').first()
  const palette = async name => {
    await click('会话操作', chat)
    await page.getByRole('menuitem', { name: '切换主题' }).click()
    await page.getByRole('menuitemradio', { name, exact: true }).click()
    await page.getByRole('menu').waitFor({ state: 'hidden' })
    const color = await bubble.evaluate(el => getComputedStyle(el).backgroundColor)
    await page.waitForFunction(expected => {
      const group = document.getElementById('employee-message')?.closest('[data-slot="input-group"]')
      return group && getComputedStyle(group).backgroundColor === expected
    }, color)
    return color
  }
  const blue = await palette('海洋蓝')
  assert.notEqual(await palette('活力橙'), blue)
  assert.equal(await draft.inputValue(), '继续核对这份记录')
  await verifyHistoryLayout({ page, viewport, question, chat, button, click, draft })
  await verifyOlderPage({ page, viewport, question, outbox })
  // The accessible label can be correct even when the actual model name is clipped.
  await draft.tap()
  const model = chat.getByRole('button', { name: /切换模型，当前 .*DeepSeek V4 Pro · 高/ })
  const label = model.getByText('DeepSeek V4 Pro', { exact: true })
  await label.waitFor()
  assert.equal(await model.innerText(), 'DeepSeek V4 Pro')
  for (const width of [400, 390, 360, 320]) {
    await page.setViewportSize({ width, height: 729 })
    await page.waitForFunction(w => document.querySelector('[aria-label="聊天消息"]')?.clientWidth === w, width)
    assert(await label.evaluate(el => el.clientWidth >= el.scrollWidth), width + 'px 应完整显示模型名称')
    const picker = await model.boundingBox()
    const send = await button('发送', chat).boundingBox()
    assert(picker.x + picker.width <= send.x && Math.abs(picker.y - send.y) < 6, '模型和发送应在同一行且不重叠')
  }
  await verifyMobileNotices({ page, chat, button, click, viewport })
  console.log('Mobile reading widths, prompt folding, return to latest, drafts, uploads on resize, desktop layout and paging PASS')
}

// Compare the rendered controls, including the SVGs nested in menu and popover triggers.
async function verifyToolRow(chat) {
  const controls = await chat.locator('[data-slot="input-group-addon"] button:visible').evaluateAll(buttons =>
    buttons.map(button => {
      const box = button.getBoundingClientRect()
      const icon = button.querySelector('svg').getBoundingClientRect()
      return { height: box.height, center: box.y + box.height / 2, width: icon.width, size: icon.height }
    }))
  assert.equal(controls.length, 5)
  assert(controls[0].height >= 32)
  for (const item of controls) assert.deepEqual(item, controls[0], '手机输入栏的按钮、图标和中心线应对齐')
}

async function verifyHistoryLayout({ page, viewport, question, chat, button, click, draft }) {
  await page.setViewportSize({ width: 400, height: 729 })
  await draft.fill('第二次复查。' + question)
  await click('发送', chat)
  await viewport.locator('.ai-content').nth(1).waitFor()
  await page.waitForFunction(() => {
    const el = document.querySelector('[aria-label="聊天消息"]')
    return el.scrollHeight - el.clientHeight - el.scrollTop < 2
  })
  const prompts = viewport.locator('[data-question]')
  const older = prompts.first()
  const latest = prompts.last()
  const height = async item => (await item.locator('.employee-prompt').boundingBox()).height
  const tools = button('快捷内容', chat)
  const jump = button('回到最新消息', chat)
  await viewport.click({ position: { x: 7, y: 20 } })
  await tools.waitFor()
  assert.equal(await height(older), 72)
  assert.equal(await height(latest), 120)
  const idle = await viewport.boundingBox()
  await viewport.evaluate(el => { el.scrollTop = 0 })
  await tools.waitFor({ state: 'hidden' })
  const reading = await viewport.boundingBox()
  assert(reading.height >= idle.height + 26, '回看时应至少多显示一行正文')
  await jump.waitFor()
  assert.equal(await jump.count(), 1)
  assert((await jump.boundingBox()).x < (await draft.boundingBox()).x, '无提醒时“最新”在输入栏左侧')
  const first = await older.boundingBox()
  await click('展开原文', older)
  assert(await height(older) > 400)
  assert(Math.abs((await older.boundingBox()).y - first.y) <= 1)
  await click('收起原文', older)
  assert.equal(await height(older), 72)
  assert(Math.abs((await older.boundingBox()).y - first.y) <= 1)
  // 点按时如果工具行过早展开，合成的 click 会落在新出现的上下文按钮上。
  await draft.tap()
  assert(await draft.evaluate(el => document.activeElement === el))
  await tools.waitFor()
  await draft.fill('草稿不应被折叠')
  await viewport.click({ position: { x: 7, y: 16 } })
  assert(await tools.isVisible())
  assert.equal(await draft.inputValue(), '草稿不应被折叠')
  await draft.fill('')
  await viewport.click({ position: { x: 7, y: 16 } })
  await tools.waitFor({ state: 'hidden' })
  await jump.click()
  await jump.waitFor({ state: 'hidden' })
  await tools.waitFor()
  await page.waitForFunction(() => {
    const el = document.querySelector('[aria-label="聊天消息"]')
    return el.scrollHeight - el.clientHeight - el.scrollTop < 2
  })
}

// Keep the real foreground polling and receipt logic. Only the synthetic notice feed is intercepted.
async function verifyMobileNotices({ page, chat, button, click, viewport }) {
  const pattern = '**/api/admin/smart-routing/notices**'
  const receipts = []
  const queue = [false, true].map((urgent, index) => ({
    id: 'test-' + index, title: urgent ? '确认今天的交接安排' : '核对排期', urgent, at: 1, generation: 1, opened: false, decision: true,
  }))
  const serve = async route => {
    const request = route.request()
    if (request.method() !== 'GET') {
      receipts.push(request.postDataJSON().action)
      return route.fulfill({ json: {} })
    }
    const search = new URL(request.url()).searchParams
    if (search.has('since')) {
      await new Promise(resolve => setTimeout(resolve, 1000))
      return route.fulfill({ json: {} }).catch(() => {})
    }
    await route.fulfill({ json: {
      username: search.get('username'), memberId: 1, preference: { autoOpen: false, revision: 1 }, popup: null,
      asOf: 100, version: '1', total: 2, queue, deliveries: [],
      ready: queue.map(head => ({ ...head, item: { ...head, summary: '请核对交付清单。', options: [] } })),
    } })
  }
  await page.route(pattern, serve)
  try {
    await page.setViewportSize({ width: 320, height: 568 })
    await page.reload()
    const trigger = chat.getByRole('button', { name: /紧急 1.*确认今天的交接安排/ })
    await trigger.waitFor()
    await viewport.locator('[data-history-id]').nth(99).waitFor()
    await page.waitForTimeout(400)
    assert.deepEqual(receipts, [], '折叠入口不应产生已展示回执')
    await viewport.evaluate(el => { el.scrollTop -= 800 })
    const latest = button('回到最新消息', chat)
    await latest.waitFor()
    assert.equal(await latest.count(), 1)
    const reminder = await trigger.boundingBox()
    const jump = await latest.boundingBox()
    assert(reminder.x + reminder.width < jump.x && Math.abs(reminder.y - jump.y) < 4)
    assert.equal(await chat.evaluate(el => el.scrollWidth - el.clientWidth), 0)
    const before = await viewport.boundingBox()
    await trigger.click()
    const dialog = page.getByRole('dialog', { name: '工作提醒' })
    await button('去决策', dialog).click({ trial: true })
    await page.waitForTimeout(350)
    await click('最小化提醒', dialog)
    await dialog.waitFor({ state: 'hidden' })
    await trigger.waitFor()
    assert.deepEqual(await viewport.boundingBox(), before)
    assert.deepEqual(receipts, ['shown'])
  } finally {
    await page.unroute(pattern, serve)
  }
}

// Older prompts all require a fold button. Adding them after scroll restoration moves the visible text.
async function verifyOlderPage({ page, viewport, question, outbox }) {
  const id = new URL(page.url()).searchParams.get('c')
  assert(id && outbox.includes('smbot-acp-preview-'))
  const db = new DatabaseSync(join(dirname(outbox), 'smbot_digital_employee.db'))
  try {
    const { first } = db.prepare('SELECT min(created_at) AS first FROM digital_employee_messages WHERE conversation_id=?').get(id)
    assert(first)
    const add = db.prepare("INSERT INTO digital_employee_messages(id,conversation_id,role,content,status,created_at) VALUES(?,?,?,?,'complete',?)")
    db.exec('BEGIN')
    db.prepare('UPDATE digital_employee_conversations SET model=?, thought=? WHERE id=?')
      .run('deepseek-official::deepseek-v4-pro', 'high', id)
    for (let n = 1; n <= 60; n++) {
      add.run('mobile-question-' + n, id, 'user', question, first - 2 * n)
      add.run('mobile-answer-' + n, id, 'assistant', '第 ' + n + ' 项已完成', first - 2 * n + 1)
    }
    db.exec('COMMIT')
  } finally {
    db.close()
  }
  await page.reload()
  const items = viewport.locator('[data-history-id]')
  await items.nth(99).waitFor()
  await page.waitForFunction(() => document.querySelector('[aria-label="聊天消息"]')?.scrollTop > 160)
  await viewport.evaluate(el => { el.scrollTop = 65 })
  const firstId = await items.first().getAttribute('data-history-id')
  const anchor = viewport.locator('[data-history-id="' + firstId + '"]')
  const before = await anchor.boundingBox()
  await viewport.dispatchEvent('wheel', { deltaY: -34, bubbles: true })
  await viewport.locator('[data-history-id="mobile-question-60"]').waitFor()
  const after = await anchor.boundingBox()
  assert(Math.abs(after.y - before.y) < 2, '翻页后阅读位置应保持不变')
}
