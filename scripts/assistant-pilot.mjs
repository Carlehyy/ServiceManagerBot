// Windows operator entry point. Never creates real accounts or sessions, controls services, or calls the gateway.
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { get } from 'node:http'
import { join, isAbsolute } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = fileURLToPath(new URL('../', import.meta.url))
const restart = '请在维护窗口按原启动方式重启已核实的 3111 实例。脚本没有重启服务。'
class PilotError extends Error {}
function ensure(ok, message) {
  if (!ok) throw new PilotError(message)
}

function volume(root, create, runtime) {
  const program = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const result = spawnSync(program, [
    '-NoProfile', '-NonInteractive', '-File', join(repo, 'scripts', 'assistant-pilot-volume.ps1'),
    '-Path', root, ...(create ? ['-Create'] : []),
    ...(runtime ? ['-ListenerPort', String(runtime.port), '-ListenerPid', String(runtime.pid),
      '-RecordedAt', String(runtime.recordedAt)] : []),
  ], { windowsHide: true, timeout: 60000, stdio: ['ignore', 'ignore', 'inherit'] })
  ensure(result.status === 0, runtime
    ? '目录权限或服务进程校验失败。请核对上方诊断、后台监听和启动配置。'
    : '本地固定 NTFS、路径、服务账号或目录权限检查失败。请检查上面的诊断。')
}

async function probe(pilot) {
  const { probeIsolation, PilotProbeError } = await import('./assistant-pilot-probe.mjs')
  try { await probeIsolation(pilot.root, pilot.mode) } catch (error) {
    if (error instanceof PilotProbeError) throw new PilotError(error.message)
    throw error
  }
  console.log('PASS 合成账号同名写入、四次本人下载、双向跨账号读取和移入回收站拒绝，第三人及管理员均无权访问。')
}

// Only the existing public health check goes to the running service. No
// credentials, automatic redirects, environment proxies or member requests.
async function health(port) {
  try {
    const response = await new Promise((resolve, reject) => {
      get({ hostname: '127.0.0.1', port, path: '/api/admin/health', agent: false,
        signal: AbortSignal.timeout(5000) }, resolve).on('error', reject)
    })
    let body = ''
    for await (const chunk of response) {
      body += chunk
      if (body.length > 2048) throw Error()
    }
    const data = JSON.parse(body)
    if (response.statusCode !== 200 || data.ok !== true || data.service !== 'smbot-admin') throw Error()
  } catch { throw new PilotError('本机后台健康检查失败，请核对服务和监听端口。') }
}

async function verify(baseDir, pilot, port, live) {
  const { checkPilot, readPilot, readPilotRuntime } = await import('../dist/smbot/personal-assistant/folder-pilot.js')
  const { checkPilotBindings } = await import('../dist/smbot/personal-assistant/folder-pilot-bindings.js')
  async function inspect() {
    let runtime
    try {
      runtime = readPilotRuntime(baseDir, pilot, port)
      if (live && runtime.liveCheck !== 1) throw new PilotError('请先在维护窗口升级并重启原服务，再执行真实目录读写验证。')
      volume(pilot.root, false, runtime)
      await health(port)
      const current = readPilot(baseDir)
      if (!current || readPilot(baseDir, true) || JSON.stringify(current) !== JSON.stringify(pilot) ||
          readPilotRuntime(baseDir, current, port).run !== runtime.run) throw Error()
      checkPilot(baseDir, current)
    } catch (error) {
      if (error instanceof PilotError) throw error
      throw new PilotError('当前试用配置、账号和运行实例未能匹配。请核对运行目录，并确认已用本版重启后台。')
    }
    try { return { run: runtime.run, count: checkPilotBindings(pilot) } }
    catch { throw new PilotError('真实目录绑定核验失败。请避开写入时段重试，仍失败请核对账号归属、目录和索引。') }
  }
  const before = await inspect()
  console.log('PASS 本机后台已加载本次双人试用，账号、根目录和权限一致（' + pilot.mode + '）。')
  await probe(pilot)
  const after = await inspect()
  ensure(before.run === after.run && before.count <= after.count, '核验期间服务或绑定发生变化，请重新验证。')
  if (live && (before.count !== 2 || after.count !== 2)) {
    console.log('待确认 两次实际目录绑定核对分别为 ' + before.count + '/2、' + after.count + '/2。未补建目录，未执行真实目录读写验证。')
    return 2
  }
  if (after.count < 2) {
    console.log('待确认 实际目录绑定 ' + after.count + '/2。请核对是否为旧版尚未使用的目录。曾有数据时先核对备份，未自动补建。')
    return 2
  }
  if (!live) {
    console.log('PASS 实际目录绑定 2/2，两个成员的原件、暂存和回收站目录各自独立。未读取文件内容。')
    return 0
  }
  try {
    const { verifyLivePilot } = await import('../dist/smbot/personal-assistant/folder-pilot-live.js')
    if (readPilotRuntime(baseDir, pilot, port).run !== after.run) throw Error()
    verifyLivePilot(baseDir, pilot)
  } catch {
    throw new PilotError('真实目录读写验证未通过。请核对服务版本、目录绑定、权限及测试文件清理情况。')
  }
  const final = await inspect()
  ensure(final.run === after.run && final.count === 2, '真实目录验证期间服务或绑定发生变化，请重新核对。')
  console.log('PASS 实际目录绑定 2/2，同一运行实例。两个成员目录分别写入同名测试文件并读回本人内容，交叉使用对方版本读取、编辑、移入回收站均被拒绝。测试文件已清理。未模拟真实成员登录。')
  return 0
}

// Provision only a new enrollment. Recovery and verification never create
// missing live directories, even when a previous installation looks empty.
async function provision(baseDir, pilot) {
  const { readMemberIdentities } = await import('../dist/smbot/admin/auth.js')
  const { directory, digest, identity } = await import('../dist/smbot/personal-assistant/folder-store-fs.js')
  const { FolderStore } = await import('../dist/smbot/personal-assistant/folder-store.js')
  const { checkPilotBindings } = await import('../dist/smbot/personal-assistant/folder-pilot-bindings.js')
  const accounts = readMemberIdentities(join(baseDir, 'eabot_config'))
  const pair = pilot.members.map(m => accounts.find(a => a.id === m.id && digest(a.owner) === m.owner))
  ensure(pair.every(Boolean), '试用账号已变化，请重新核对。')
  directory(pilot.root, () => {
    ensure(identity(lstatSync(pilot.root, { bigint: true })) === pilot.volumeEntry && !readdirSync(pilot.root).length,
      '首开目录已变化，未写入试用配置。')
    const root = join(pilot.root, pilot.mode)
    mkdirSync(root)
    for (const account of pair) new FolderStore(root, account.id, account.owner).close()
    ensure(checkPilotBindings(pilot) === 2, '未能建立独立目录，试用未开通。')
  })
  console.log('PASS 已为两个成员建立独立的空目录。')
}

function publish(file, data) {
  const temp = file + '.' + randomUUID() + '.tmp'
  writeFileSync(temp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600, flush: true })
  try { linkSync(temp, file) } finally { unlinkSync(temp) }
}

export async function configurePilot(action, baseDir, ask, uiPort = 3111) {
  ensure(process.platform === 'win32' && Number(process.versions.node.split('.')[0]) >= 22,
    '请在内网 Windows 主机上使用 Node 22 或更高版本。')
  const { createPilot, pilotFile, checkPilotLocation, checkPilot, readPilot } =
    await import('../dist/smbot/personal-assistant/folder-pilot.js')
  const file = pilotFile(baseDir)
  const active = readPilot(baseDir)
  ensure(!process.env.SMBOT_ASSISTANT_WORKSPACE_ROOT, '请先核对原全局目录开关。不要与双人试用同时设置。')
  if (action === 'disable') {
    ensure(active, '没有已配置的试用。')
    ensure(await ask('核对待办、备份及原服务未设置全局目录开关后输入 STOP 撤销试用：') === 'STOP', '已取消。')
    ensure(readPilot(baseDir)?.id === active.id, '配置已变化，请重新核对。')
    const prior = readPilot(baseDir, true)
    if (prior) {
      // Resume may have stopped between publishing the new generation and
      // removing its archive. Keep the archive only for the exact same pair.
      ensure(JSON.stringify({ ...prior, id: active.id }) === JSON.stringify(active),
        '现有封存副本与试用不符，已停止。请在维护窗口核对两份配置。')
    } else publish(file + '.disabled', active)
    unlinkSync(file)
    console.log('已封存双人配置。原助理名单保持不变。' + restart)
    return
  }
  if (action === 'enable') {
    ensure(!active, '试用已配置，请用“检查”或“验证”。')
    const saved = readPilot(baseDir, true)
    let pilot
    if (saved) {
      checkPilot(baseDir, saved)
      volume(saved.root, false)
      ensure(await ask('检测到已封存的双人试用。输入 RESUME 恢复原名单和原目录：') === 'RESUME', '已取消。')
      pilot = { ...saved, id: randomUUID() }
    } else {
      const mode = await ask('原实例实际 SMBOT_DATA_MODE（shared 或 isolated，未设置填 isolated）：')
      ensure(mode === 'shared' || mode === 'isolated', '数据模式无效。')
      const names = [await ask('普通成员 A 的平台登录名：'), await ask('普通成员 B 的平台登录名：')]
      ensure(names.every(Boolean) && names[0] !== names[1], '请输入两个不同的普通成员登录名。')
      const { readMemberIdentities } = await import('../dist/smbot/admin/auth.js')
      const users = readMemberIdentities(join(baseDir, 'eabot_config'))
      ensure(names.every(name => users.some(u => u.username === name)), '仅允许已启用并完成首次改密的普通成员。')
      const root = await ask('新建空目录的绝对路径（父目录须存在，示例 D:\\SMBotPilot）：')
      checkPilotLocation(baseDir, root)
      checkPilotLocation(repo, root)
      ensure(await ask('请确认运行身份与原服务一致，启动配置没有全局目录开关。输入 ENABLE 创建两人空目录并开通：') === 'ENABLE', '已取消。')
      volume(root, true)
      const canonical = realpathSync.native(root)
      ensure(!readdirSync(canonical).length, '首开只接受空目录。已有文件未更改。')
      pilot = createPilot(baseDir, mode, canonical, names)
    }
    await probe(pilot)
    checkPilot(baseDir, pilot)
    if (!saved) await provision(baseDir, pilot)
    publish(file, pilot)
    if (saved) unlinkSync(file + '.disabled')
    console.log('已写入两名普通成员的试用配置（' + pilot.mode + '）。' + restart + '重启后执行“验证”。')
    return
  }
  ensure(active, '未配置双人试用或已封存。')
  ensure(!readPilot(baseDir, true), '检测到未完成的封存或恢复，请先执行撤销。')
  if (action === 'verify' || action === 'verify-live') return verify(baseDir, active, uiPort, action === 'verify-live')
  checkPilot(baseDir, active)
  volume(active.root, false)
  console.log('PASS 本地双人配置、身份、目录和 ACL（' + active.mode + '）。尚未核验运行中的实例。')
}

async function main() {
  const direct = process.argv[2] === 'verify' || process.argv[2] === 'verify-live'
  const input = direct ? undefined : createInterface({ input: process.stdin, output: process.stdout })
  const ask = async message => (await input.question(message)).trim()
  try {
    const actions = ['enable', 'verify', 'check', 'disable', 'test', 'verify-live']
    const action = process.argv[2] ?? actions[Number(await ask(
      '1 开通或恢复   2 无人值守隔离验证   3 检查本地配置   4 撤销试用   5 离线自测   6 真实目录读写验证（创建并清理测试文件）\n请选择：')) - 1]
    ensure(actions.includes(action), '请选择 1 至 6。')
    if (action === 'test') {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SMBOT_|ACP_PREVIEW_)/i.test(k)))
      const result = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'apps/smbot/tests/assistant-folder',
        '--testTimeout=90000', '--hookTimeout=90000'], { cwd: repo, stdio: 'inherit', env })
      ensure(result.status === 0, '离线自测未通过。')
      return
    }
    const base = process.env.SMBOT_BASE_DIR?.trim() || repo
    console.log('请用原服务 Windows 账号运行。先核对 3111 的进程和启动配置。')
    const dir = direct ? base : await ask('实际 SMBOT_BASE_DIR（回车使用 ' + base + '）：') || base
    ensure(isAbsolute(dir) && /^[a-z]:\\/i.test(dir), '必须使用本地绝对路径。')
    process.exitCode = await configurePilot(action, realpathSync.native(dir), ask) ?? 0
  } finally { input?.close() }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(error instanceof PilotError ? error.message : '操作未通过。请检查本版构建及依赖、运行目录、账号、权限和试用配置。')
    process.exitCode = 1
  })
}
