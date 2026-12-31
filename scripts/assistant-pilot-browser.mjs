// The production entry point only accepts identity expectations. Browser login
// belongs to the two members. No storage state, tracing, video or HAR is saved.
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'

const production = 'http://127.0.0.1:3111'
const assistant = '/api/personal-assistant'
const folders = assistant + '/folders'
const networkTimeout = 15000

export class PilotVerificationError extends Error {}

function requireMatch(condition) {
  if (!condition) throw Error('pilot_check_failed')
}

async function launch(fixture) {
  const options = {
    headless: !!fixture,
    args: ['--no-proxy-server', '--disable-background-networking', '--disable-component-update', '--disable-sync'],
  }
  if (fixture) return chromium.launch(fixture.executablePath
    ? { ...options, executablePath: fixture.executablePath } : { ...options, channel: 'chrome' })
  try { return await chromium.launch({ ...options, channel: 'msedge' }) }
  catch { return chromium.launch({ ...options, channel: 'chrome' }) }
}

async function signIn(context, origin, index, fixture) {
  const page = await context.newPage()
  page.setDefaultTimeout(networkTimeout)
  const login = origin + '/api/auth/login'
  const waiting = origin + '/pilot-' + randomUUID()
  let submitted = false
  let checking
  await context.routeWebSocket('**/*', socket => socket.close())
  await context.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const reject = () => route.abort().catch(() => {})
    if (url.origin !== origin || url.username || url.password || request.redirectedFrom()) return reject()
    if (checking && url.href === waiting && request.isNavigationRequest()) {
      // Keep the session, but do not display the first member's workspace to
      // the second member or let normal dashboard polling load private data.
      return route.fulfill({ contentType: 'text/plain; charset=utf-8', body: '正在核验个人目录，请勿关闭窗口。' })
    }
    if (checking) {
      const allowed = request.method() === 'GET'
        ? url.pathname === '/api/auth/me' || url.pathname === folders
        : request.method() === 'POST' && (url.pathname === assistant || url.pathname === folders)
      // Only our own redirect-rejecting fetch on the inert waiting page.
      if (allowed && request.frame() === checking.mainFrame() && checking.url() === waiting) return route.continue()
      return reject()
    }
    if (submitted) return reject()
    if (request.method() === 'POST' && url.href === login) submitted = true
    else if (request.method() !== 'GET' || !(url.pathname === '/digital-employee' ||
        url.pathname === '/api/auth/me' || url.pathname === '/api/auth/team-name' ||
        url.pathname.startsWith('/assets/') || url.pathname === '/favicon.ico')) return reject()
    // Do not follow even a same-origin redirect on the page or login POST.
    try {
      const response = await route.fetch({ maxRedirects: 0, timeout: networkTimeout })
      if (response.status() >= 300 && response.status() < 400) return reject()
      await route.fulfill({ response })
    } catch { await reject() }
  })
  await page.goto(origin + '/digital-employee', { waitUntil: 'domcontentloaded' })
  await page.locator('#login-form').waitFor()
  if (!fixture) console.log('请第 ' + (index + 1) + ' 位试用成员在新窗口本人登录，完成后保持窗口打开。')
  const timeout = fixture?.timeoutMs ?? 180000
  let timer
  try {
    const [response] = await Promise.race([
      Promise.all([
        page.waitForRequest(r => r.url() === login && r.method() === 'POST', { timeout }).then(r => r.response()),
        fixture?.login(page, index),
      ]),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('login_timeout')), timeout) }),
    ])
    requireMatch(response?.status() === 200)
  } finally { clearTimeout(timer) }
  // Successful login starts SPA navigation. Close that tab rather than
  // racing its redirects and lazy imports with the verification document.
  checking = await context.newPage()
  await page.close()
  await checking.goto(waiting)
  return checking
}

// Project checks in the browser. No account data, conversation, credential,
// session token or downloaded text is returned to the calling process.
async function check(page, test) {
  const result = await page.evaluate(async ({ test, assistant, folders, timeout }) => {
    const { kind, username, pilotId, path, version, text, requestId } = test
    const download = kind === 'download' || kind === 'denied'
    const endpoint = kind === 'identity' ? '/api/auth/me' : kind === 'open' ? assistant :
      download ? folders + '?' + new URLSearchParams({ path, version, download: '1' }) : folders
    const body = kind === 'open' ? { action: 'open', username } :
      kind === 'create' ? { op: 'create', username, readOnly: false, requestId, path, text } : undefined
    const response = await fetch(endpoint, {
      credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.timeout(timeout),
      ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    })
    if (kind === 'denied') return response.status === 409
    if (response.status !== 200) return false
    if (kind === 'download') return response.headers.get('content-disposition')?.startsWith('attachment;') &&
      await response.text() === text
    const data = await response.json()
    if (kind === 'identity') return data.user?.username === username && data.user.role === 'user' &&
      data.user.mustChangePassword === false
    if (kind === 'open') return data.folders === true && data.folderPilot === pilotId && !data.run
    const entry = data.entry
    if (kind === 'create' && !data.conflict && entry?.path === path && entry.directory === false &&
        typeof entry.version === 'string' && entry.version.length <= 256) return entry.version
    return false
  }, { test, assistant, folders, timeout: networkTimeout })
  requireMatch(result)
  return result
}

async function verify(usernames, pilotId, fixture) {
  const origin = fixture?.origin ?? production
  const contexts = []
  const members = []
  let browser
  let path
  let stage = '试用参数校验'
  try {
    requireMatch(Array.isArray(usernames) && usernames.length === 2 &&
      usernames.every(name => typeof name === 'string' && name.trim() === name && name.length > 0) &&
      usernames[0].toLowerCase() !== usernames[1].toLowerCase() && typeof pilotId === 'string' && pilotId.trim())
    stage = '启动浏览器'
    browser = await launch(fixture)
    for (const [index, username] of usernames.entries()) {
      stage = '第 ' + (index + 1) + ' 位成员限时登录'
      const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false })
      contexts.push(context)
      const page = await signIn(context, origin, index, fixture)
      stage = '第 ' + (index + 1) + ' 位成员身份核对'
      await check(page, { kind: 'identity', username })
      members.push({ page, username, text: 'pilot-' + (index + 1) + '-' + randomUUID() })
    }
    stage = '核对两位成员的个人目录及试用标识'
    for (const { page, username } of members) await check(page, { kind: 'open', username, pilotId })
    path = 'pilot-' + randomUUID() + '.txt'
    const requestId = randomUUID()
    stage = '创建两份同名合成文件'
    for (const member of members) {
      const { page, username, text } = member
      await check(page, { kind: 'identity', username })
      member.version = await check(page, { kind: 'create', path, text, username, requestId })
    }
    requireMatch(members[0].version !== members[1].version)
    const download = async () => {
      for (const { page, text, version } of members) await check(page, { kind: 'download', path, text, version })
    }
    stage = '下载并核对本人文件'
    await download()
    stage = '核对双向跨成员下载拒绝'
    for (const [index, { page }] of members.entries())
      await check(page, { kind: 'denied', path, version: members[1 - index].version })
    stage = '重新核对本人文件'
    await download()
    return { file: path, members: 2, downloads: 4, denied: 2 }
  } catch {
    // Playwright errors can include request details. Never relay them.
    throw new PilotVerificationError(stage + '未通过，已停止试用核验。' + (path ? '请核对合成文件 ' + path : ''))
  } finally {
    const cleanup = await Promise.allSettled(contexts.map(async context => {
      try {
        const response = await context.request.post(origin + '/api/auth/logout', {
          headers: { origin }, maxRedirects: 0, timeout: networkTimeout,
        })
        requireMatch(response.status() === 200)
      } finally { await context.close() }
    }))
    const closed = !browser || await browser.close().then(() => true, () => false)
    if (!closed || cleanup.some(result => result.status === 'rejected'))
      throw new PilotVerificationError('未能确认全部临时会话已注销并关闭，请核对试用会话。')
  }
}

export async function verifyPilotBrowser(usernames, pilotId) {
  const result = await verify(usernames, pilotId)
  console.log('PASS 两位普通成员已分别核对同名文件，四次下载内容正确，双向跨成员下载均被拒绝。合成文件 ' + result.file)
  return result
}

// Synthetic tests only. The manual production login cannot take a callback,
// browser override or alternate URL, even if a caller passes extra options.
export async function verifyPilotFixture(usernames, pilotId, { origin, login, executablePath, timeoutMs } = {}) {
  if (typeof origin !== 'string' || !/^http:\/\/(?:localhost|127\.0\.0\.1):[1-9]\d{0,4}$/.test(origin) ||
      !URL.canParse(origin) || new URL(origin).origin !== origin ||
      [3111, 4080, 4081, 4082].includes(Number(new URL(origin).port)) ||
      typeof login !== 'function' || (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)))
    throw new PilotVerificationError('合成核验仅允许独立回环测试入口和测试登录回调。')
  return verify(usernames, pilotId, { origin, login, executablePath, timeoutMs })
}
