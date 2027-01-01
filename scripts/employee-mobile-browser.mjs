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
  for (const width of [390, 399, 400, 430]) {
    await page.setViewportSize({ width, height: 844 })
    await page.waitForFunction(w => document.querySelector('[aria-label="聊天消息"]')?.clientWidth === w, width)
    const area = await reply.boundingBox()
    assert.equal(area.width, width - 32)
    assert.equal(await viewport.evaluate(el => el.scrollWidth), width)
  }

  // Pause following, then expand without moving the start of the prompt.
  await page.setViewportSize({ width: 390, height: 560 })
  await viewport.evaluate(el => { el.scrollTop = 0 })
  const toggle = button('展开原文', chat)
  await toggle.waitFor()
  const prompt = chat.locator('[data-question]').first()
  const collapsed = await prompt.boundingBox()
  await toggle.click()
  await button('收起原文', chat).waitFor()
  const expanded = await prompt.boundingBox()
  assert(expanded.height > collapsed.height + 250)
  assert(Math.abs(expanded.y - collapsed.y) <= 1)
  await click('收起原文', chat)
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
  await verifyOlderPage({ page, viewport, question, outbox })
  console.log('Mobile reading widths, prompt folding, return to latest, drafts, uploads on resize, desktop layout and paging PASS')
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
