// Run from the repository root after building the web client. Uses only the synthetic ACP preview.
import { exported, reportFile } from './office-browser.mjs'
import { verifyResults } from './results-browser.mjs'
import { verifyMobileReading } from './employee-mobile-browser.mjs'
import { verifyAnalysis } from './table-analysis-browser.mjs'
import { replyExample } from '../apps/smbot/tests/fixtures/reply-examples.mjs'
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
  const context = await browser.newContext({ viewport: { width: 1512, height: 930 }, hasTouch: true })
  await context.route('**/*', (route) => (new URL(route.request().url()).origin === url ? route.continue() : route.abort()))
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(18000)
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const click = (name, scope) => button(name, scope).click()
  const panel = page.getByRole('complementary', { name: '成果预览' })
  const assistant = page.getByRole('region', { name: '当前对话' })
  const chat = page.getByRole('region', { name: '当前聊天' })
  const prompt = assistant.getByRole('textbox', { name: '消息' })
  const draft = chat.getByRole('textbox', { name: '发送消息' })
  const verifyWidth = async area => assert(await area.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  const openAssistant = async () => {
    if (page.viewportSize().width < 768) {
      await click('会话操作', chat)
      await page.getByRole('menuitem', { name: '打开导航' }).click()
    }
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
        '复核.md': Buffer.from('# 数字员工报告\n\n## 复核\n\n按**期**完成。\n\n' + '合成数据。\n\n'.repeat(45) +
          '## 复核\n\n按期完成。\n\n~~~txt\n# 示例代码\n~~~\n\n' + '合成数据。\n\n'.repeat(42)),
        '汇报.md': Buffer.from([
          '# 交付质量汇报', '', '## 通过率与流程', '', replyExample('展示图表'), '',
          'V52 执行结果 ✅  ·  预算 $5 到 $10  ·  进度 ≥ 75%  ·  🧑‍💻', '',
          '1. 跟踪验收', '   - 抽样复核', '2. 确认交付', '',
          '## 明细记录', '', '| 工单序号 | 交付结果 | 复核人 |', '| --- | --- | --- |',
          ...Array.from({ length: 65 }, (_, i) => '| 编号' + (i + 101) + ' | 已完成 | 甲 |'),
          '| 备注 | ' + '合成数据'.repeat(350) + '末行标记 | 乙 |', '',
          '## 异常输入', '', '~~~mermaid', 'not-a-diagram', '~~~', '',
          '$$', '\\unknownCommand{x}', '$$', '', '结束标记',
        ].join('\n')),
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
    const sources = page.getByRole('dialog', { name: '报告来源' })
    const verifyReader = async scope => {
      const body = scope.getByRole('region', { name: '报告正文' })
      const find = scope.getByRole('searchbox', { name: '搜索报告正文' })
      await find.fill('按期完成')
      await scope.getByText('1 / 2', { exact:true }).waitFor()
      await click('下一处', scope)
      await scope.getByText('2 / 2', { exact:true }).waitFor()
      assert(await body.evaluate(el => el.scrollTop > 500 && CSS.highlights.has('report-match')))
      await find.press('Shift+Enter')
      await scope.getByText('1 / 2', { exact:true }).waitFor()
      await find.fill('查无此词')
      await scope.getByText('无匹配').waitFor()
      await find.clear()
      await click('目录',scope)
      const nav = page.getByRole('navigation', { name:'报告目录' })
      assert.equal(await nav.getByRole('button').count(),3)
      await button('复核',nav).nth(1).click()
      await nav.waitFor({state:'hidden'})
      assert(await body.evaluate(el => el.scrollTop > 500))
      await verifyWidth(scope)
    }
    await click('预览 复核.md',chat)
    await verifyReader(panel)
    await click('全屏预览',panel)
    const wide = page.getByRole('dialog',{name:'复核.md'})
    const outline = wide.getByRole('navigation',{name:'报告目录'})
    await button('复核',outline).nth(1).waitFor()
    await button('复核',outline).nth(1).and(outline.locator('[aria-current=location]')).waitFor()
    await click('回到顶部',wide)
    await outline.locator('[aria-current=location]').filter({ hasText:'数字员工报告' }).waitFor()
    await click('来源',wide)
    await sources.getByText('展示成果样例').waitFor()
    await sources.getByText(/云端交付副本/).waitFor()
    await click('定位原消息',sources)
    await wide.waitFor({state:'hidden'})
    console.log('Employee report, split inline search, duplicate sections, full-screen continuity and message origin PASS')
    const { getDocument, OPS } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const downloadPdf = async (name, trigger) => {
      const [file] = await Promise.all([page.waitForEvent('download',{timeout:30000}), trigger()])
      const bytes = readFileSync(await file.path())
      if (process.env.ARTIFACT_SCREENSHOTS) writeFileSync(join(process.env.ARTIFACT_SCREENSHOTS,name+'.pdf'),bytes)
      const task = getDocument({data:new Uint8Array(bytes),useSystemFonts:true})
      const doc = await task.promise
      const pages = []
      try {
        for (let i = 1; i <= doc.numPages; i++) {
          const sheet = await doc.getPage(i)
          assert(Math.abs(sheet.view[2] - 595) < 1 && Math.abs(sheet.view[3] - 842) < 1)
          const { items } = await sheet.getTextContent()
          const text = items.map(item => item.str).join('').replace(/\s/g, '')
          assert(text.endsWith(i+'/'+doc.numPages))
          for (const item of items.filter(item => item.str.trim())) {
            const [, , , , x, y] = item.transform
            assert(x > 40 && x + item.width < 555 && y > 20 && y < 820, 'Outside page margins: ' + item.str)
          }
          const { fnArray } = await sheet.getOperatorList()
          const body = items.filter(item => item.transform[5] > 50 && item.transform[5] < 790)
            .map(item => item.str).join('').replace(/\s/g, '')
          pages.push({ text, body, images: fnArray.filter(op => op === OPS.paintImageXObject).length,
            paths: fnArray.filter(op => op === OPS.constructPath).length })
        }
        const links = await (await doc.getPage(1)).getAnnotations()
        for (const link of links) assert(await doc.getPageIndex(link.dest[0]) > 0)
        return { pages, links, text: pages.map(p => p.text).join(''), title: (await doc.getMetadata()).info.Title }
      } finally { await task.destroy() }
    }
    await click('预览 汇报.md',chat)
    const rich = await downloadPdf('report', () => click('导出 PDF',panel))
    assert(rich.pages.every(p => p.text.includes('报告/第1版')))
    assert(rich.links.length >= 4 && rich.pages[0].text.includes('目录'))
    assert(rich.pages[1].images >= 3)
    assert(rich.text.includes('V52执行结果'))
    assert.doesNotMatch(rich.text,/flowchart|\\frac|p=9\/12/)
    assert.match(rich.text,/流程图未能绘制，保留原文not-a-diagram/)
    assert.match(rich.text,/公式未能绘制，保留原文\\unknownCommand/)
    assert.match(rich.text,/末行标记.*结束标记.*报告来源.*云端交付副本/)
    const content = rich.pages.slice(1).map(p => p.body).join('')
    const longCell = content.split('备注')[1].split('末行标记')[0]
    assert.equal(longCell.replaceAll('工单序号交付结果复核人','').replace('乙',''), '合成数据'.repeat(350))
    assert.equal((rich.text.match(/编号1\d\d/g) ?? []).length,65)
    for (const p of rich.pages.filter(p => /编号1\d\d|合成数据/.test(p.text))) {
      assert.match(p.text,/工单序号交付结果复核人/)
    }
    console.log('Employee A4 report, contents, diagram, equations, long rows, repeated headers and fallback PASS')
    const document = await reportFile(page,panel,'employee.docx')
    assert(document.images >= 2)
    assert.equal(document.text('word/document.xml').match(/<w:numPr>/g).length,3)
    assert.match(document.text('word/document.xml'),/编号101.*末行标记.*not-a-diagram.*结束标记.*云端交付副本/s)
    const data = await reportFile(page,panel,'employee.xlsx')
    assert.match(data.text('xl/worksheets/sheet1.xml'),/编号101.*编号165.*末行标记/s)
    await panel.getByText('验收路径',{exact:true}).first().scrollIntoViewIfNeeded()
    await exported(page,'diagram.png',() => click('下载流程图 PNG',panel))
    console.log('Employee editable report, long workbook and flowchart PNG PASS')
    await click('关闭预览',panel)
    await click('预览 记录.csv')
    await panel.getByRole('cell',{name:'测试,一'}).waitFor()
    await click('分析表格',panel)
    const sheetDialog = page.getByRole('dialog',{name:'表格详情'})
    await sheetDialog.getByRole('cell',{name:'测试,一'}).waitFor()
    await page.keyboard.press('Escape')
    await sheetDialog.waitFor({state:'hidden'})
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
        await exported(page,'monthly.png',() => click('下载图表 PNG',dialog))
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
      if (scope === chat && page.viewportSize().width > 1000) {
        const matrix = await exported(page,'monthly.xlsx',() => click('下载图表 Excel',dialog))
        assert.match(matrix.text('xl/worksheets/sheet1.xml'),/计划（件）.*实际（件）.*<v>12<.*<v>10<.*<v>18<.*<v>19</)
        await click('分析数据',dialog)
        await sheetDialog.getByRole('row',{name:'二月 18 19'}).waitFor()
        await page.keyboard.press('Escape')
        await sheetDialog.waitFor({state:'hidden'})
      }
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
    const transcript = await downloadPdf('transcript',async () => {
      await employeeHistory.getByRole('button').filter({hasText:'展示成果样例'}).first().click({button:'right'})
      await page.getByRole('menuitem',{name:'导出会话'}).hover()
      await page.getByRole('menuitem',{name:'PDF',exact:true}).click()
    })
    const chartPage = transcript.pages.findIndex(p => p.body.includes('图08交付对照bar') && !p.body.startsWith('目录') && p.paths > 20)
    assert(chartPage > 0 && transcript.pages[0].text.includes('图08交付对照bar' + (chartPage + 1)))
    assert.match(transcript.text,/数据附录.*一月1210.*二月1819/)
    assert.match(transcript.text,/数据点来自本轮输入/)
    assert(transcript.text.includes('{"version":2,"type":"unknown"}'))
    assert.equal((transcript.text.match(/图\d\d交付对照/g) ?? []).length,9)
    console.log('Employee transcript with seven chart types and multi-series appendix PASS')
    for (const [label,extension] of [['Word','docx'],['Excel','xlsx']]) {
      const output = await exported(page,'transcript.'+extension,async () => {
        await employeeHistory.getByRole('button').filter({hasText:'展示成果样例'}).first().click({button:'right'})
        await page.getByRole('menuitem',{name:'导出会话'}).hover()
        await page.getByRole('menuitem',{name:label,exact:true}).click()
      })
      if (extension==='docx') assert.equal(output.images,10)
      else assert.equal(output.sheets,10)
    }
    console.log('All ten conversation figures and sheets PASS')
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
    await click('导出 Office',file)
    await page.getByRole('menuitem',{name:'Excel 数据表'}).click()
    await page.getByText('没有可导出的表格或图表数据').first().waitFor()
    const floating = await reportFile(page,file,'floating.docx')
    assert.match(floating.text('word/document.xml'),/待复核/)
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
    const lookup = '**/api/personal-assistant?artifact=*&source=1'
    await page.route(lookup, route => route.fulfill({ status:503, json:{ error:'unavailable' } }))
    await click('来源',panel)
    await sources.getByText(/部分来源不可用/).waitFor()
    await page.keyboard.press('Escape')
    await sources.waitFor({state:'hidden'})
    await panel.getByText(/第一批 25 件/).waitFor()
    await page.unroute(lookup)
    await ask('这份报告里第一批多少件')
    await assistant.getByText('第一批共 25 件。').waitFor()
    await ask('修订这份报告，增加合计')
    await panel.getByText(/合计 100 件/).waitFor()
    await panel.getByRole('group',{name:'图例'}).waitFor()
    await click('全屏预览',panel)
    const report = page.getByRole('dialog',{name:'交付统计.md'})
    await click('来源',report)
    await sources.getByText('修订这份报告，增加合计').waitFor()
    await click('交付统计.md · 第 1 版',sources)
    const previous = page.getByRole('dialog',{name:'交付统计.md'}).last()
    await previous.getByText(/第一批 25 件/).waitFor()
    assert.equal(await previous.getByText(/合计 100 件/).count(),0)
    await click('关闭预览',previous)
    await sources.waitFor()
    await page.keyboard.press('Escape')
    await sources.waitFor({state:'hidden'})
    await report.getByRole('combobox',{name:'成果版本'}).click()
    await page.getByRole('option',{name:'第 1 版'}).click()
    await click('来源',report)
    await sources.getByText('生成一份数据分析报告').waitFor()
    assert.equal(await sources.getByText('修订这份报告，增加合计').count(),0)
    await page.keyboard.press('Escape')
    await sources.waitFor({state:'hidden'})
    const v1 = await reportFile(page,report,'edition-one.docx')
    assert.match(v1.text('word/document.xml'),/第 1 版/)
    assert.doesNotMatch(v1.text('word/document.xml'),/合计 100 件|生成一份数据分析报告/)
    await report.getByRole('combobox',{name:'成果版本'}).click()
    await page.getByRole('option',{name:'第 2 版'}).click()
    await report.getByText(/合计 100 件/).waitFor()
    await click('退出全屏预览',report)
    await panel.getByText(/合计 100 件/).waitFor()
    const v2 = await reportFile(page,panel,'edition-two.docx')
    assert.equal(v2.images,1)
    assert.match(v2.text('word/document.xml'),/第 2 版.*合计 100 件/s)
    assert.doesNotMatch(v2.text('word/document.xml'),/修订这份报告|smbot-chart/)
    const workbook = await reportFile(page,panel,'edition-two.xlsx')
    assert(workbook.sheets >= 1)
    const assistantPdf = await downloadPdf('assistant', () => click('导出 PDF',panel))
    const { text } = assistantPdf
    assert.equal(assistantPdf.title,'交付统计')
    assert(text.includes('交付统计') && text.includes('核对范围') && text.includes('合计100件'))
    assert(text.includes('计划') && text.includes('实际') && text.includes('一月1210') && text.includes('二月1819'))
    assert(!text.includes('#') && !text.includes('smbot-chart'))
    assert(text.includes('数据未核实') && text.includes('报告来源') && !text.includes('修订这份报告'))
    assert(text.includes('第2版') && text.includes('数据附录'))
    await click('来源',panel)
    await sources.getByText('修订这份报告，增加合计').waitFor()
    await click('定位原消息',sources)
    await panel.waitFor({state:'hidden'})
    await assistant.getByText('修订这份报告，增加合计',{exact:true}).waitFor()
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
      await click('来源',area)
      await sources.getByText('把上一份文件改为复核通过').waitFor()
      await verifyWidth(sources)
      if (process.env.ARTIFACT_SCREENSHOTS) await page.screenshot({path:join(process.env.ARTIFACT_SCREENSHOTS,'source-'+width+'-'+theme+'.png'),animations:'disabled'})
      await page.keyboard.press('Escape')
      await sources.waitFor({state:'hidden'})
      await verifyWidth(area)
      if (process.env.ARTIFACT_SCREENSHOTS) await page.screenshot({path:join(process.env.ARTIFACT_SCREENSHOTS, "file-"+width+"-"+theme+".png")})
      if (width === 390) assert((await area.boundingBox()).height >= 838)
      if (width === 390 && theme === 'dark') {
        await reportFile(page,area,'mobile.docx')
        const mobile = await downloadPdf('mobile', () => click('导出 PDF', area))
        assert(mobile.text.includes('复核通过') && mobile.text.includes('第2版'))
      }
      await click('关闭预览',area)
      await click('关闭超级助理')
      await verifyCharts(chat)
      await verifyMulti(chat)
      if (width === 390) await click('会话记录',chat)
      else await verifySummary(roster,'交付对照 bar')
      await verifySummary(employeeHistory,'交付对照 bar')
      if (width === 390) await page.keyboard.press('Escape')
      await click('预览 复核.md',chat)
      const reading = width === 390 ? wide : panel
      await verifyReader(reading)
      await click('关闭预览',reading)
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
    await click('分析表格',page.getByRole('dialog',{name:'验收.tsv'}))
    await sheetDialog.getByText('1 / 1 行').waitFor()
    await page.keyboard.press('Escape')
    await sheetDialog.waitFor({state:'hidden'})
    await click('关闭预览')
    await click('删除验收周报.md')
    await click('删除',page.getByRole('alertdialog'))
    await button('删除验收周报.md').waitFor({state:'hidden'})
    await click('返回对话')
    await assistant.getByText('成果已删除或不可用').nth(1).waitFor()
    assert.equal(await button(preview,assistant).count(),0)
    await click('关闭超级助理')
    await page.setViewportSize({width:1512,height:930})
    await page.evaluate(() => localStorage.setItem('smbot-theme','light'))
    await page.reload()
    await verifyAnalysis({ page, chat, assistant, draft, prompt, button, click, openAssistant, verifyWidth })
    await verifyResults({ outbox, page, chat, assistant, prompt, panel, button, click, openAssistant, verifyWidth })
    await verifyMobileReading({ outbox, page, chat, button, click, draft, agent })
    assert.equal(readFileSync(outbox,'utf8'),startup)
    assert.deepEqual(errors,[])
    console.log('TSV upload, preview, deletion, no page errors or gateway frames PASS')
  } catch (error) {
    if (process.env.ARTIFACT_SCREENSHOTS) await page.screenshot({path:join(process.env.ARTIFACT_SCREENSHOTS,'error.png')})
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
