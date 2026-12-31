// Run from the repository root after building the web client. Uses only the synthetic ACP preview.
import { DatabaseSync } from "node:sqlite"
import { PDFDocument } from "pdf-lib"
import { dirname } from "node:path"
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
  page.setDefaultTimeout(9000)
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
    const agent = page.getByRole('button', { name: /^可用 预览成员助手一/ })
    await agent.click()
    await draft.fill('展示成果样例')
    await click('发送',chat)
    await button('预览 记录.csv', chat).waitFor()
    // This fixture has no target daemon. Seed only its private synthetic delivery BLOBs.
    assert(outbox.includes('smbot-acp-preview-'))
    const db = new DatabaseSync(join(dirname(outbox), 'smbot_digital_employee.db'))
    try {
      const pdf = await PDFDocument.create()
      pdf.addPage().drawText('Page 1')
      pdf.addPage().drawText('Page 2')
      const image = await page.evaluate(() => {
        const canvas = document.createElement('canvas')
        canvas.getContext('2d').fillRect(0,0,80,80)
        return canvas.toDataURL().split(',')[1]
      })
      const files = {
        '说明.pdf': await pdf.save(),
        '示意图.png': Buffer.from(image, 'base64'),
        '配置.json': Buffer.from('{"rows":[1,2]}'),
        '记录.csv': Buffer.from('事项,结果\n"测试,一",通过'),
        '备份.zip': Buffer.from('sample'),
      }
      for (const [name, bytes] of Object.entries(files)) {
        const result = db.prepare('UPDATE employee_deliveries SET content=?,size=? WHERE path=?').run(bytes,bytes.length,name)
        assert.equal(result.changes,1)
      }
    } finally { db.close() }
    await page.reload()
    await chat.getByText('已存云端').first().waitFor()
    assert.equal(await button('预览 备份.zip').count(),0)
    await page.getByRole('link',{name:'下载 备份.zip'}).waitFor()
    await click('预览 记录.csv')
    await panel.getByRole('cell',{name:'测试,一'}).waitFor()
    await verifyWidth(panel)
    if (process.env.ARTIFACT_SCREENSHOTS) await page.screenshot({ path: join(process.env.ARTIFACT_SCREENSHOTS, 'csv.png'), animations: 'disabled' })
    const charts = '展示统计：甲 25，乙 75'
    const comparison = '展示对照：一月 计划 12件 实际 10件；二月 计划 18件 实际 19件'
    const chartCard = (scope, type) => scope.locator('[data-slot=card]').filter({
      has: page.getByText('交付对照 ' + type, {exact:true}),
    }).last()
    const verifyMulti = async scope => {
      for (const type of ['bar','line','area']) {
        const card = chartCard(scope,type)
        await card.getByRole('group', { name:'图例' }).waitFor()
        await card.getByText(/数据点来自本轮输入/).waitFor()
        await card.locator('.recharts-' + type).nth(1).waitFor({ state:'attached' })
        await verifyWidth(card)
        if (type !== 'bar' && scope === chat && page.viewportSize().width === 1512) {
          const visibleDots = card.locator('.recharts-dot:visible')
          await visibleDots.nth(3).waitFor()
          await button('实际',card).press('Space')
          assert.equal(await visibleDots.count(),2, type + ' must hide the entire series including markers')
          await click('实际',card)
          await visibleDots.nth(3).waitFor()
        }
      }
      const card = chartCard(scope,'bar')
      await click('计划',card)
      assert.equal(await button('计划',card).getAttribute('aria-pressed'),'false')
      assert.equal(await button('实际',card).isEnabled(),false)
      await card.locator('.recharts-bar.invisible').waitFor({state:'attached'})
      await click('放大图表',card)
      const dialog = page.getByRole('dialog',{name:'交付对照 bar'})
      await dialog.locator('.recharts-bar.invisible').waitFor({state:'attached'})
      await verifyWidth(dialog)
      if (scope === chat && page.viewportSize().width > 1000) {
        await dialog.locator('.recharts-bar-rectangle:visible').first().hover()
        const tip = dialog.locator('.recharts-tooltip-wrapper')
        await tip.getByText('10件').waitFor()
        assert.doesNotMatch(await tip.innerText(),/计划/)
        const saved = async name => {
          const ready = page.waitForEvent('download')
          await click(name,dialog)
          return readFileSync(await (await ready).path(),'utf8')
        }
        const svg = await saved('下载图表 SVG')
        assert.match(svg,/计划（件）/)
        assert.match(svg,/实际（件）/)
        assert.doesNotMatch(svg,/invisible|<script/i)
        assert.match(svg,/二月\t18\t19/)
        assert.equal((svg.match(/class="recharts-layer recharts-bar-rectangle"/g) ?? []).length,4)
        const csv = await saved('下载图表数据')
        assert.match(csv,/"类别","计划（件）","实际（件）"/)
        assert.match(csv,/"一月","12","10"/)
        assert.match(csv,/"二月","18","19"/)
      }
      await click('数据表',dialog)
      await dialog.getByRole('row',{name:'一月 12 10'}).waitFor()
      await dialog.getByRole('row',{name:'二月 18 19'}).waitFor()
      await click('图形',dialog)
      await click('计划',dialog)
      await dialog.locator('.recharts-bar-rectangle').nth(3).waitFor()
      await page.keyboard.press('Escape')
      await dialog.waitFor({state:'hidden'})
      assert.equal(await button('计划',card).getAttribute('aria-pressed'),'true')
      if (process.env.ARTIFACT_SCREENSHOTS) await card.screenshot({
        path:join(process.env.ARTIFACT_SCREENSHOTS,'compare-'+(scope===chat?'employee':'assistant')+'-'+page.viewportSize().width+'.png'),
      })
      await verifyWidth(scope)
    }
    await click('关闭预览',panel)
    await draft.fill(charts)
    await click('发送',chat)
    const verifyCharts = async scope => {
      await button('数据表',scope).nth(6).waitFor()
      await scope.locator('.recharts-surface').first().waitFor()
      assert.equal(await scope.locator('[data-slot=chart][aria-label^="对比 "]').count(),5)
      await scope.getByText('模型生成 · 数据未核实',{exact:false}).first().waitFor()
      await scope.getByText('数据点来自本轮输入',{exact:false}).first().waitFor()
      await scope.getByText('对比 metric',{exact:true}).waitFor()
      await scope.getByText(/"unknown"/).first().waitFor()
      await verifyWidth(scope)
    }
    const history = page.getByRole('region', { name: '历史对话' })
    const employeeHistory = page.getByRole('list', { name: /预览成员助手一 的会话/ })
    const roster = page.getByRole('list', { name: '助手名册' })
    const verifySummary = async (scope, title = '对比 bar') => {
      const row = scope.getByRole('button').filter({ hasText: '柱状图 · ' + title }).first()
      await row.waitFor()
      assert.doesNotMatch(await row.innerText(), /smbot-chart|"(?:version|points|value|label)"|```/)
    }
    await verifyCharts(chat)
    await verifySummary(roster)
    await verifySummary(employeeHistory)
    await button('放大图表',chat).first().click()
    const large = page.getByRole('dialog',{ name:'对比 bar' })
    await click('数据表',large)
    await large.getByRole('cell',{name:'75'}).waitFor()
    await click('图形',large)
    await large.locator('svg.recharts-surface').first().waitFor()
    for (const [name, pattern] of [['下载图表 SVG', /<svg/], ['下载图表数据', /"甲","25"/]]) {
      const ready = page.waitForEvent('download')
      await click(name,large)
      assert.match(readFileSync(await (await ready).path(),'utf8'),pattern)
    }
    await page.keyboard.press('Escape')
    await large.waitFor({state:'hidden'})
    await draft.fill(comparison)
    await click('发送',chat)
    await verifyMulti(chat)
    await verifySummary(employeeHistory,'交付对照 bar')
    await verifySummary(roster,'交付对照 bar')
    console.log('Employee comparison, legend, full SVG, CSV and table PASS')
    await draft.fill('保留草稿')
    await click('预览 示意图.png')
    await panel.getByRole('img',{name:'示意图.png'}).waitFor()
    await click('放大',panel)
    await panel.getByText('125%').waitFor()
    await click('预览 配置.json')
    await panel.getByText('json',{exact:true}).first().waitFor()
    await click('预览 说明.pdf')
    await click('下一页',panel)
    await panel.locator('canvas[aria-label="第 2 页"]').waitFor()
    await click('全屏预览',panel)
    await click('退出全屏预览')
    await click('关闭预览',panel)
    assert.equal(await draft.inputValue(),'保留草稿')
    console.log('Digital employee cloud snapshots, image zoom, PDF paging, fullscreen, CSV, JSON, fallback and draft PASS')

    await openAssistant()
    await prompt.fill('生成验收周报.md 文件')
    await click('发送',assistant)
    await click(preview,assistant)
    await file.getByText('待复核').waitFor()
    await click('关闭预览',file)
    await click('全屏')
    await click(preview,assistant)
    await panel.getByText('待复核').waitFor()
    await verifyWidth(panel)
    if (process.env.ARTIFACT_SCREENSHOTS) await page.screenshot({ path: join(process.env.ARTIFACT_SCREENSHOTS, 'weekly.png'), animations: 'disabled' })
    await prompt.fill('把上一份文件改为复核通过')
    await click('发送',assistant)
    await panel.getByText('复核通过').waitFor()
    await panel.getByRole('combobox',{name:'成果版本'}).click()
    await page.getByRole('option',{name:'第 1 版'}).click()
    await panel.getByText('待复核').waitFor()
    const down = page.waitForEvent('download')
    await panel.getByRole('link',{name:'导出 Markdown'}).click()
    const download = await down
    assert.equal(download.suggestedFilename(),'验收周报.md')
    assert.match(readFileSync(await download.path(),'utf8'),/待复核/)
    await verifyWidth(assistant)
    await click('关闭预览',panel)
    console.log('Assistant new file, floating and docked preview, revision, previous edition and verified download PASS')
    const ask = async text => { await prompt.fill(text); await click('发送',assistant) }
    await ask('创建项目：统计演练')
    await click('确认执行',assistant)
    await button('确认执行',assistant).waitFor({state:'hidden'})
    await ask('查询统计演练项目')
    await click('4 个来源',assistant)
    await click('查看进度图',assistant)
    await assistant.getByText(/平台查询 · 当前记录/).first().waitFor()
    assert.equal(await assistant.getByRole('link',{name:'任务详情'}).count(),3)
    const projectLink = assistant.getByRole('link',{name:'进入项目'})
    assert.match(await projectLink.getAttribute('href'),/^\/todo#projects\//)
    await click('收起进度图',assistant)
    await ask('生成一份数据分析报告')
    await click('预览 交付统计.md',assistant)
    await panel.getByText(/第一批 25 件/).waitFor()
    await ask('这份报告里第一批多少件')
    await assistant.getByText('第一批共 25 件。').waitFor()
    await ask('修订这份报告，增加合计')
    await panel.getByText(/合计 100 件/).waitFor()
    await panel.getByRole('group',{name:'图例'}).waitFor()
    const pdfReady = page.waitForEvent('download',{timeout:30000})
    await click('导出 PDF',panel)
    const bytes = readFileSync(await (await pdfReady).path())
    const exported = await PDFDocument.load(bytes)
    assert(exported.getPageCount() > 0)
    assert.equal(exported.getTitle(),'交付统计')
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const task = getDocument({data:new Uint8Array(bytes),useSystemFonts:true})
    const doc = await task.promise
    try {
      const content = await (await doc.getPage(1)).getTextContent()
      const text = content.items.map(item => item.str).join('').replace(/\s/g, '')
      assert(text.includes('交付统计') && text.includes('核对范围') && text.includes('合计100件'))
      assert(text.includes('计划') && text.includes('实际') && text.includes('一月1210') && text.includes('二月1819'))
      assert(!text.includes('#') && !text.includes('smbot-chart'))
    } finally { await task.destroy() }
    await click('关闭预览',panel)
    await ask(charts)
    await verifyCharts(assistant)
    await verifySummary(history)
    const search = history.getByRole('searchbox', { name: '搜索会话' })
    await search.fill('对比 donut')
    await history.getByText(/环形图 · 对比 donut/).first().waitFor()
    assert.doesNotMatch(await history.innerText(), /smbot-chart|"points"|```/)
    await search.clear()
    await verifySummary(history)
    await ask(comparison)
    await verifyMulti(assistant)
    await verifySummary(history,'交付对照 bar')
    console.log('Assistant comparison and report PDF with both series PASS')
    console.log('Readable chart summaries in contacts, both histories and assistant search PASS')
    if (process.env.ARTIFACT_SCREENSHOTS) await page.screenshot({path:join(process.env.ARTIFACT_SCREENSHOTS,'charts.png')})
    console.log('Trusted project and task sources, report follow-up, revision, PDF and seven chart formats in both clients PASS')
    for (const [width, theme] of [[1440,'dark'], [390,'light'], [390,'dark']]) {
      await page.setViewportSize({width,height:844})
      await page.evaluate(t => {
        localStorage.setItem('smbot-theme', t)
        localStorage.setItem('smbot-skin', t === 'dark' ? 'blue' : 'teal')
      }, theme)
      await page.reload()
      await openAssistant()
      if (await button('全屏').isVisible()) await click('全屏')
      await verifyCharts(assistant)
      await verifyMulti(assistant)
      if (width === 390) await click('历史对话')
      await verifySummary(history,'交付对照 bar')
      if (width === 390) await click('返回对话',history)
      await assistant.locator('[data-slot=card]').filter({hasText:'对比 pie'}).getByRole('button',{name:'放大图表'}).click()
      const pie = page.getByRole('dialog',{name:'对比 pie'})
      await pie.locator('.recharts-surface').first().waitFor()
      await verifyWidth(pie)
      await pie.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)))
      if (process.env.ARTIFACT_SCREENSHOTS) await page.screenshot({path:join(process.env.ARTIFACT_SCREENSHOTS,'pie-'+width+'-'+theme+'.png')})
      await page.keyboard.press('Escape')
      await pie.waitFor({state:'hidden'})
      await button(preview,assistant).nth(1).click()
      const area = width === 390 ? file : panel
      await area.getByText('复核通过').waitFor()
      await verifyWidth(area)
      if (process.env.ARTIFACT_SCREENSHOTS) await page.screenshot({path:join(process.env.ARTIFACT_SCREENSHOTS, "file-"+width+"-"+theme+".png")})
      if (width === 390) assert((await area.boundingBox()).height >= 838)
      await click('关闭预览',area)
      await click('关闭超级助理')
      await verifyCharts(chat)
      await verifyMulti(chat)
      if (width === 390) await click('展开会话侧栏',chat)
      else await verifySummary(roster,'交付对照 bar')
      await verifySummary(employeeHistory,'交付对照 bar')
      if (width === 390) await page.keyboard.press('Escape')
      await click('预览 记录.csv')
      const sheet = width === 390 ? page.getByRole('dialog',{name:'记录.csv'}) : panel
      await sheet.getByRole('cell',{name:'通过'}).waitFor()
      await verifyWidth(sheet)
      await click('关闭预览',sheet)
      console.log('Reload', width, theme, 'both previews PASS')
    }
    await openAssistant()
    await click('工作文件')
    await page.locator('#private-file').setInputFiles({ name:'验收.tsv', mimeType:'text/plain', buffer:Buffer.from('任务\t分数\n验证\t100') })
    await button('移除附件验收.tsv').waitFor()
    await click('工作文件')
    await click('预览 验收.tsv')
    await page.getByRole('cell',{name:'100'}).waitFor()
    await click('关闭预览')
    await click('删除验收周报.md')
    await click('删除',page.getByRole('alertdialog'))
    await button('删除验收周报.md').waitFor({state:'hidden'})
    await click('返回对话')
    await assistant.getByText('成果已删除或不可用').nth(1).waitFor()
    assert.equal(await button(preview,assistant).count(),0)
    assert.equal(readFileSync(outbox,'utf8'),startup)
    assert.deepEqual(errors,[])
    console.log('TSV upload, preview, deletion, no page errors or gateway frames PASS')
  } catch (error) {
    console.error((await page.locator('body').innerText()).slice(-490),errors)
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
