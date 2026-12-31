// Exercise the compiled application on the selected volume. Only the temporary
// platform knows these accounts. No listener, gateway, model or live session.
import { randomInt, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, parse, resolve } from 'node:path'

export class PilotProbeError extends Error {}

function check(condition) {
  if (!condition) throw Error('pilot_probe_failed')
}

async function workspace(root) {
  const { directory, identity } = await import('../dist/smbot/personal-assistant/folder-store-fs.js')
  const { winFiles } = await import('../dist/smbot/personal-assistant/folder-store-win.js')
  check(typeof root === 'string' && isAbsolute(root) && resolve(root) !== parse(root).root)
  // macOS exposes its temporary directory through the system /var alias.
  if (process.platform === 'darwin' && /^\/(?:var|tmp)\//.test(root))
    root = join(realpathSync.native('/' + root.split('/')[1]), ...root.split('/').slice(2))
  const windows = winFiles()
  windows?.checkVolume(root)
  const stamp = path => identity(lstatSync(path, { bigint: true }))
  return directory(root, () => {
    const parent = stamp(root)
    const home = mkdtempSync(join(root, 'probe-'))
    const original = directory(home, () => stamp(home))
    const pin = windows?.pin(home, true, false)
    return {
      home,
      remove() {
        pin?.release()
        directory(root, () => {
          // Never remove a supplied path or a replacement tree.
          check(stamp(root) === parent && directory(home, () => stamp(home)) === original)
          rmSync(home, { recursive: true, maxRetries: 4 })
        })
      },
    }
  })
}

export async function probeIsolation(root, mode) {
  let stage = '加载服务端构建'
  let temporary, app
  try {
    check(mode === 'isolated' || mode === 'shared')
    const { default: Fastify } = await import('fastify')
    const { ADMIN_PASSWORD_ENV, AuthService, DEFAULT_USER, SESSION_COOKIE } = await import('../dist/smbot/admin/auth.js')
    const { registerAdminRoutes } = await import('../dist/smbot/admin/routes.js')
    const { ConfigLoader } = await import('../dist/smbot/config/loader.js')
    const { createPilot, pilotFile, assistantPolicy } = await import('../dist/smbot/personal-assistant/folder-pilot.js')
    const { registerAssistant } = await import('../dist/smbot/personal-assistant/routes.js')

    stage = '建立临时运行目录'
    temporary = await workspace(root)
    const baseDir = join(temporary.home, 'platform')
    const storage = join(temporary.home, 'storage')
    const dir = join(baseDir, 'eabot_config')
    mkdirSync(baseDir)
    mkdirSync(dir)
    mkdirSync(storage)
    writeFileSync(join(dir, 'config.json'), '{}', { flag: 'wx' })
    const loader = new ConfigLoader(baseDir)
    loader.load()

    stage = '创建合成成员与试用配置'
    const env = { [ADMIN_PASSWORD_ENV]: randomUUID(), SMBOT_DATA_MODE: mode, SMBOT_CONNECT_GATEWAY: '0' }
    const auth = new AuthService({ dir, env })
    const seed = randomInt(100000, 999998)
    const [a, b, other] = [0, 1, 2].map(index => {
      const username = 't00' + (seed + index)
      const created = auth.createPlatformUser({ username, name: '合成成员', email: username + '@example.invalid' })
      check(created.ok)
      const password = randomUUID()
      check(auth.changePassword(created.user.id, created.initialPassword, password) === 'ok')
      return { id: created.user.id, username, password, role: 'user' }
    })
    const admin = { username: DEFAULT_USER, password: env[ADMIN_PASSWORD_ENV], role: 'admin' }
    // A baseline member still has an assistant, but must not inherit folder access.
    env.SMBOT_PERSONAL_ASSISTANT_MEMBER_IDS = String(other.id)
    const pilot = createPilot(baseDir, mode, storage, [a.username, b.username])
    writeFileSync(pilotFile(baseDir), JSON.stringify(pilot), { flag: 'wx' })
    const policy = assistantPolicy(baseDir, mode, env, auth)
    check(policy.access?.folderPilot?.id === pilot.id && policy.root === storage)

    stage = '装配临时登录和个人目录服务'
    app = Fastify({ logger: false })
    await registerAdminRoutes(app, {
      auth, baseDir, loader, env, dataMode: mode, token: randomUUID(), hostDiagnostics: false,
      ports: { host: '127.0.0.1', callback: 0, admin: 0, ui: 0, connectGateway: false, wsUrl: 'ws://127.0.0.1:0' },
    })
    await app.register(async child => {
      const noModel = async () => { throw Error('offline_probe') }
      registerAssistant(child, baseDir, auth, noModel, undefined, {}, undefined, undefined,
        policy.access, undefined, undefined, policy.root)
    })

    const assistant = '/api/personal-assistant'
    const folders = assistant + '/folders'
    const request = async (member, method, url, payload, status = 200) => {
      const headers = { host: '127.0.0.1', origin: 'http://127.0.0.1' }
      if (member?.cookie) headers.cookie = member.cookie
      const result = await app.inject({ method, url, headers, payload })
      check(result.statusCode === status)
      return result
    }
    const open = (member, status) => request(member, 'POST', assistant, { action: 'open', username: member.username }, status)
    const file = (member, call, status) => request(member, 'POST', folders, {
      username: member.username, readOnly: false, ...call,
    }, status)
    const download = (member, version, status) => request(member, 'GET',
      folders + '?' + new URLSearchParams({ path, version, download: '1' }), undefined, status)

    stage = '四个合成账号登录与会话核对'
    const accounts = [a, b, other, admin]
    for (const member of accounts) {
      const { username, password, role } = member
      const login = await request(undefined, 'POST', '/api/auth/login', { username, password })
      const session = login.cookies.find(cookie => cookie.name === SESSION_COOKIE)
      check(session?.httpOnly && session.value)
      member.cookie = SESSION_COOKIE + '=' + session.value
      const { user } = (await request(member, 'GET', '/api/auth/me')).json()
      check(user.username === username && user.role === role && user.mustChangePassword === false)
    }

    stage = '试用名单与角色隔离'
    for (const member of [a, b]) {
      const result = (await open(member)).json()
      check(result.folders === true && result.folderPilot === pilot.id)
    }
    const baseline = (await open(other)).json()
    check(baseline.folders === false && !baseline.folderPilot)
    await open(admin, 403)
    for (const member of [other, admin]) await file(member, { op: 'list', path: '' }, 403)

    stage = '双成员同编号同名写入'
    const path = '合成-' + randomUUID() + '.txt'
    const requestId = randomUUID()
    for (const member of [a, b]) {
      member.text = randomUUID()
      const change = { op: 'create', requestId, path, text: member.text }
      await file(member, { ...change, readOnly: true }, 403)
      const { entry, conflict } = (await file(member, change)).json()
      check(!conflict && entry.path === path && entry.directory === false && entry.version)
      member.version = entry.version
    }
    check(a.version !== b.version)
    async function verifyOwnFiles() {
      for (const member of [a, b]) {
        const { entries } = (await file(member, { op: 'list', path: '' })).json()
        check(entries.length === 1 && entries[0].path === path && entries[0].version === member.version)
        const result = await download(member, member.version)
        check(result.rawPayload.equals(Buffer.from(member.text)))
      }
    }
    stage = '本人下载与内容核对'
    await verifyOwnFiles()
    stage = '跨成员读取和写入拒绝'
    for (const [member, foreign] of [[a, b], [b, a]]) {
      await download(member, foreign.version, 409)
      // A fresh request ID ensures a version mismatch, not a replay conflict.
      await file(member, { op: 'trash', path, version: foreign.version, requestId: randomUUID() }, 409)
    }
    for (const member of [other, admin]) {
      await download(member, a.version, 403)
      await file(member, { op: 'create', path, text: randomUUID(), requestId: randomUUID() }, 403)
    }
    stage = '再次核对本人文件与回收站'
    await verifyOwnFiles()
    for (const member of [a, b]) check((await file(member, { op: 'bin' })).json().entries.length === 0)
    stage = '注销合成会话'
    for (const member of accounts) await request(member, 'POST', '/api/auth/logout')
    return { members: 2, downloads: 4, deniedReads: 2, deniedWrites: 2 }
  } catch {
    throw new PilotProbeError(stage + '未通过。')
  } finally {
    try {
      try { await app?.close() } finally { temporary?.remove() }
    } catch {
      throw new PilotProbeError('关闭临时服务或清理合成校验目录失败，请核对本次试用临时目录。')
    }
  }
}
