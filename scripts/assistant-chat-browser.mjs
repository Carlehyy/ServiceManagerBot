// Run from the repository root after building the web client. Uses only the synthetic ACP preview.
import { PDFDocument } from "pdf-lib"
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const work = mkdtempSync(join(tmpdir(), 'artifacts-browser-'))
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
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(20000)
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const click = (name, scope) => button(name, scope).click()
  const panel = page.getByRole('complementary', { name: '成果预览' })
  const assistant = page.getByRole('region', { name: '当前对话' })
  const chat = page.getByRole('region', { name: '当前聊天' })
  const prompt = assistant.getByRole('textbox', { name: '消息' })
  const draft = chat.getByRole('textbox', { name: '发送消息' })
  const verifyWidth = async area => assert(await area.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  const openAssistant = async () => {
    if (page.viewportSize().width < 768) await click('更多')
    await click('超级助理')
    await prompt.waitFor()
  }
  const preview = '预览 验收周报.md'
  const file = page.getByRole('dialog', { name: '验收周报.md', exact: true })
  try {
    await page.goto(url + '/digital-employee')
    await page.locator('#username').fill(user)
    await page.locator('#password').fill(pass)
    await page.locator('[form=login-form]').click()
    await openAssistant()
    const log = assistant.getByRole('log',{name:'助理消息'})
    const send = async text => {
      await prompt.fill(text)
      await click('发送', assistant)
      await log.getByText(text,{exact:true}).last().waitFor()
      await button('停止', assistant).waitFor({ state:'hidden',timeout:20000 })
      await prompt.waitFor()
    }
    const shot = async name => {
      if (process.env.PHASE_SCREENS) await page.getByRole('dialog').first().screenshot({ path: join(process.env.PHASE_SCREENS,name+'.png') })
    }
    const atEnd = async () => {
      await page.waitForFunction(() => {
        const view=document.querySelector('[role=log][aria-label="助理消息"]')
        return view && view.scrollHeight - view.clientHeight - view.scrollTop <= 2
      },null,{timeout:3500})
    }
    const theme = async (width, color) => {
      await page.setViewportSize({width,height:width===390?844:840})
      await page.evaluate(c => {localStorage.setItem('smbot-theme',c);document.documentElement.classList.toggle('dark',c==='dark')},color)
    }
    await send('生成滚动样本十二行')
    const last=log.getByRole('cell',{name:'样本12',exact:true}).last()
    await last.waitFor()
    await atEnd()
    const inside = await last.evaluate(el => {
      const box=el.closest('[data-slot="table-container"]')
      return box.scrollHeight-box.clientHeight
    })
    assert(inside<=1,'Nested table hides '+inside+'px')
    await prompt.fill('第一行\n第二行\n第三行\n第四行\n第五行\n第六行')
    await atEnd()
    assert(await prompt.evaluate(el=>el.clientHeight<=74))
    await click('展开编辑',assistant)
    assert(await prompt.evaluate(el=>el.clientHeight>74))
    await click('收起编辑',assistant)
    await atEnd()
    await shot('one-float')
    await prompt.fill('')
    if(await button('全屏').isVisible())await click('全屏')
    for (const width of [390, 1280, 390, 1280, 390]) {
      await theme(width, 'light')
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
      await atEnd()
      await verifyWidth(assistant)
    }
    await send('生成滚动样本八十行')
    await button('查看全部 80 行', log).waitFor()
    await atEnd()
    await click('查看全部 80 行', log)
    const expanded = page.getByRole('dialog',{name:'表格详情'})
    await expanded.getByRole('searchbox',{name:'筛选表格'}).waitFor()
    await page.keyboard.press('Escape')
    await expanded.waitFor({state:'hidden'})
    await log.focus()
    await page.keyboard.press('Home')
    await button('回到最新消息',assistant).waitFor()
    await click('回到最新消息',assistant)
    await atEnd()
    await shot('one-mobile')
    await theme(1240,'dark')
    await prompt.fill('模拟慢回复')
    await click('发送',assistant)
    await button('停止',assistant).waitFor()
    await log.focus()
    await page.keyboard.press('Home')
    await button('停止',assistant).waitFor({state:'hidden'})
    await assistant.getByRole('button',{name:/有新回复/}).waitFor()
    assert(await log.evaluate(el=>el.scrollTop<10),'Reading position moved')
    await shot('one-dark')
    await send('展示 Markdown 示例')
    await atEnd()
    console.log('PASS follow, history, resize, table, draft, reduced space')
    await send('生成验收周报.md 文件')
    await click('展开执行过程',log)
    await log.getByText('整理交付文件',{exact:true}).waitFor()
    await click('收起执行过程',log)
    await click('继续处理文件', log)
    await log.getByText('提炼摘要',{exact:true}).waitFor()
    await atEnd()
    await shot('two-choice')
    await log.getByText('提炼摘要',{exact:true}).click()
    assert.match(await prompt.inputValue(),/摘要/)
    await click('移除附件验收周报.md',assistant)
    await prompt.fill('')
    await theme(390,'dark')
    await click('展开执行过程',log)
    await log.getByText('整理交付文件',{exact:true}).click({trial:true})
    await atEnd()
    await verifyWidth(assistant)
    await shot('two-run')
    await click(preview,log)
    await file.getByText('待复核').waitFor()
    await click('关闭预览',file)
    await theme(1230,'light')
    console.log('PASS real tool receipts, choice, file context and preview')
    await prompt.fill('演示工具处理过程')
    await click('发送',assistant)
    await log.getByText('查询项目',{exact:true}).last().waitFor()
    await log.getByText('正在整理结果',{exact:true}).waitFor()
    await shot('two-live')
    await log.getByText('工具处理结束。').waitFor()
    await atEnd()
    console.log('PASS in-flight trace')
    if (process.env.ASSISTANT_OFFICE_SAMPLES) {
      for (const ext of ['docx', 'xlsx', 'pptx']) {
        const name = 'sample.' + ext
        const data = readFileSync(join(process.env.ASSISTANT_OFFICE_SAMPLES, name))
        if (!await page.locator('#private-file').isVisible()) await click('工作文件', assistant)
        await page.locator('#private-file').setInputFiles({ name, mimeType:'application/octet-stream', buffer:data })
        await click('预览 ' + name, assistant)
        await panel.locator('canvas').waitFor({timeout:20000})
        await click('关闭预览', panel)
        await click('移除附件' + name, assistant)
        console.log('PASS ' + ext)
      }
    }
    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width=420;canvas.height=220
      const ctx=canvas.getContext('2d')
      ctx.fillStyle='#f1f6f8';ctx.fillRect(0,0,420,220)
      ctx.fillStyle='#224d50';ctx.font='22px sans-serif';ctx.fillText('Quarterly review',26,38)
      for(let i=1;i<=7;i++) ctx.fillRect(44*i-15,192-i*18,30,i*18)
      return canvas.toDataURL().split(',')[1]
    })
    const input=page.locator('#private-file')
    const attach = async (name,mimeType,buffer) => {
      if (!await input.isVisible()) await click('工作文件',assistant)
      await input.setInputFiles({name,mimeType,buffer})
      await button('移除附件'+name,assistant).waitFor()
    }
    await attach('进度图.png','image/png',Buffer.from(png,'base64'))
    await click('预览 进度图.png',assistant)
    await panel.getByRole('img',{name:'进度图.png'}).waitFor()
    await click('放大',panel)
    await click('关闭预览',panel)
    await send('为附件写一句图注，说明可读范围')
    await button('放大 进度图.png',assistant).waitFor()
    await atEnd()
    await shot('three-image')
    await theme(390,'light')
    const pdf=await PDFDocument.create()
    pdf.addPage().drawText('Report: 12 tasks')
    pdf.addPage().drawText('Forecast: 23 tasks')
    await attach('简报.pdf','application/pdf',Buffer.from(await pdf.save()))
    await click('预览 简报.pdf',assistant)
    const doc=page.getByRole('dialog',{name:'简报.pdf',exact:true})
    await click('下一页',doc)
    await doc.locator('canvas[aria-label="第 2 页"]').waitFor()
    await doc.locator('canvas').evaluate(el=>el.width)
    await shot('three-pdf')
    await click('关闭预览',doc)
    await verifyWidth(assistant)
    console.log('PASS protected image, thumbnail, original preview and PDF paging')
    await click('已选 2 页',assistant)
    const scope=page.getByRole('dialog',{name:'选择本轮读取范围'})
    await scope.getByText(/已提取 2 \/ 2 页文字/).first().waitFor()
    await scope.getByLabel('页码',{exact:true}).fill('2')
    await scope.screenshot({path:join(process.env.PHASE_SCREENS ?? work,'four-read.png')})
    await click('使用所选页',scope)
    await click('工作文件',assistant)
    await click('进度图.png',page.getByRole('region',{name:'工作文件'}))
    await button('已选 1 页',assistant).waitFor()
    assert.equal(await assistant.getByRole('button',{name:/^移除附件/}).count(),2)
    await send('简报中预测有几项任务')
    await log.getByText('第 2 页预测有 23 项任务。',{exact:true}).waitFor()
    await click('第 2 页',log)
    await doc.locator('canvas[aria-label="第 2 页"]').waitFor()
    await click('关闭预览',doc)
    await theme(1370,'dark')
    const scan = await PDFDocument.create()
    const chart = await scan.embedPng(Buffer.from(png, 'base64'))
    for (let i=0;i<2;i++) scan.addPage([400,250]).drawImage(chart)
    await attach('扫描.pdf','application/pdf',Buffer.from(await scan.save()))
    await click('已选 2 页',assistant)
    await scope.getByText(/可读取 2 \/ 2 页/).first().waitFor()
    await scope.getByLabel('页码',{exact:true}).fill('2')
    await scope.screenshot({path:join(process.env.PHASE_SCREENS ?? work, 'vision-pages.png')})
    await click('仅文字',scope)
    assert(await button('使用所选页',scope).isDisabled())
    await click('智能读取',scope)
    await click('使用所选页',scope)
    await shot('vision-selection')
    await send('扫描页上有什么')
    await log.getByText('离线模型收到 1 张图像。').last().waitFor()
    await log.getByLabel('本轮图像来源').last().getByRole('button',{name:/扫描.pdf/}).click()
    await panel.locator('canvas[aria-label="第 2 页"]').waitFor()
    await click('关闭预览',panel)
    await theme(390,'dark')
    await page.reload()
    await openAssistant()
    await prompt.fill('右上角是什么颜色？')
    await button('不带图',assistant).waitFor()
    await verifyWidth(assistant)
    await shot('vision-follow')
    await click('发送',assistant)
    await button('停止',assistant).waitFor({state:'hidden'})
    await log.getByLabel('本轮图像来源').nth(3).waitFor()
    await prompt.fill('图上还有什么？')
    await click('不带图',assistant)
    await button('不带图',assistant).waitFor({state:'hidden'})
    await theme(1370,'dark')
    if (await button('全屏').isVisible()) await click('全屏')
    console.log('PASS image-only PDF, visual source, refresh, follow-up and opt-out')
    await prompt.fill('模拟慢回复')
    await click('发送',assistant)
    await click('暂停',log)
    await button('继续处理',log).waitFor({timeout:15000})
    await shot('four-hold')
    await click('继续处理',log)
    await button('停止',assistant).waitFor({state:'hidden'})
    await send('把上一份文件改为复核通过')
    await button(preview,assistant).last().click()
    await click('对比上一版',panel)
    await panel.getByText('新增',{exact:true}).waitFor()
    await panel.getByText('移除',{exact:true}).waitFor()
    await shot('four-diff')
    await click('返回正文',panel)
    await click('关闭预览',panel)
    await click('工作文件', assistant)
    await input.setInputFiles(['上午.png', '下午.png'].map(name => ({ name, mimeType:'image/png', buffer: Buffer.from(png, 'base64') })))
    await button('移除附件上午.png',assistant).waitFor()
    await button('移除附件下午.png',assistant).waitFor()
    for (const width of [1370, 390, 1370]) {
      await theme(width, 'dark')
      await page.reload()
      await openAssistant()
      await button('放大 进度图.png',assistant).last().waitFor()
      assert.equal(await button('放大 进度图.png',assistant).count(), 2)
      await button('第 2 页',log).first().waitFor()
      await log.locator('img[loading="lazy"]').evaluateAll(images => Promise.all(images.map(img => img.decode())))
      await atEnd()
    }
    await prompt.fill('模拟慢回复')
    await click('发送',assistant)
    await click('暂停',log)
    await button('继续处理',log).waitFor({timeout:15000})
    await click('停止',assistant)
    await button('停止',assistant).waitFor({state:'hidden'})
    await button('继续处理',log).waitFor({state:'hidden'})
    const paste = () => prompt.evaluate((el, png) => {
      const data = new DataTransfer()
      data.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], 'image.png',{ type: 'image/png' }))
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    },png)
    await paste()
    await button('移除附件image.png',assistant).waitFor()
    await paste()
    await button('移除附件image-2.png',assistant).waitFor()
    await send('对比这两张图')
    await log.getByText('离线模型收到 2 张图像。').waitFor()
    await atEnd()
    console.log('PASS repeated clipboard names and multi-image message')
    if (process.env.ASSISTANT_OFFICE_SAMPLES) {
      const files = [['docx', 'wordprocessingml.document'], ['xlsx', 'spreadsheetml.sheet'], ['pptx', 'presentationml.presentation']]
        .map(([ext, suffix]) => ({ subtype: 'vnd.openxmlformats-officedocument.' + suffix,
          data: readFileSync(join(process.env.ASSISTANT_OFFICE_SAMPLES, 'sample.' + ext)).toString('base64') }))
      await prompt.evaluate((el, files) => {
        const data = new DataTransfer()
        for (const {subtype, data: bytes} of files)
          data.items.add(new File([Uint8Array.from(atob(bytes), c => c.charCodeAt(0))], 'clipboard.' + subtype, { type: 'application/' + subtype }))
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
      }, files)
      for (const ext of ['docx', 'xlsx', 'pptx']) await button('移除附件clipboard.' + ext, assistant).waitFor()
      await assistant.getByText(/将向当前模型发送 3 张图像/).waitFor({timeout:60000})
      await send('逐份检查三份办公附件第一页的图像')
      await log.getByText('离线模型收到 3 张图像。').waitFor({timeout:60000})
      const sources = log.getByLabel('本轮图像来源').last()
      for (const ext of ['docx', 'xlsx', 'pptx'])
        await button('clipboard.' + ext + ' 第 1 页', sources).waitFor()
      console.log('PASS paste of original Office files, one visual page per file and three sources')
    }
    console.log('PASS batch upload, refresh, historical attachment, stop from paused state')
    console.log('PASS page selection and sources, multiple attachments, pause/resume and version diff')
    assert.deepEqual(errors,[])
  } catch (error) {
    console.error('viewport', await page.getByRole('log',{name:'助理消息'}).evaluate(el => ({
      top: el.scrollTop, gap: el.scrollHeight-el.clientHeight-el.scrollTop, height: el.clientHeight,
      total: el.scrollHeight, jump: !!el.parentElement.querySelector('button[aria-label*="回到最新"]'),
    })).catch(()=>null))
    console.error((await assistant.innerText({timeout:800}).catch(()=>'' )).slice(-340),errors)
    throw error
  } finally { await browser.close() }
} finally {
  writeFileSync(stop, '')
  for (let i = 0; i < 200 && child.exitCode === null && !child.signalCode; i++) await pause(50)
  if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM')
  const [code] = await exited
  rmSync(work, { recursive: true, force: true })
  assert.equal(code, 0, 'preview did not shut down cleanly')
}
