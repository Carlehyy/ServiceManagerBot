// Windows operator entry point. Never creates real accounts or sessions, controls services, or calls the gateway.
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { get } from 'node:http'
import { join, isAbsolute } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = fileURLToPath(new URL('../', import.meta.url))
class PilotError extends Error {}
function ensure(ok, message) {
  if (!ok) throw new PilotError(message)
}

function volume(root, runtime) {
  const program = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const result = spawnSync(program, [
    '-NoProfile', '-NonInteractive', '-File', join(repo, 'scripts', 'assistant-pilot-volume.ps1'),
    '-Path', root, '-ListenerPort', String(runtime.port), '-ListenerPid', String(runtime.pid),
    '-RecordedAt', String(runtime.recordedAt),
  ], { windowsHide: true, timeout: 60000, stdio: ['ignore', 'ignore', 'inherit'] })
  ensure(result.status === 0, '目录权限或服务进程校验失败。请核对上方诊断、后台监听和启动配置。')
}

async function probe(scope) {
  const { probeIsolation, PilotProbeError } = await import('./assistant-pilot-probe.mjs')
  try { await probeIsolation(scope.root, scope.mode, scope.volumeEntry) } catch (error) {
    if (error instanceof PilotProbeError) throw new PilotError(error.message)
    throw error
  }
  console.log('PASS 三名合成普通成员默认开放，同名写入、六次本人下载、只读写入拒绝、两两跨账号读取和移入回收站拒绝，管理员无权访问。')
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

export async function configurePilot(action, baseDir, port = 3111) {
  ensure(process.platform === 'win32' && Number(process.versions.node.split('.')[0]) >= 22,
    '请在内网 Windows 主机上使用 Node 22 或更高版本。')
  ensure(action === 'verify' || action === 'verify-live', '仅支持 verify 和 verify-live。')
  const { readWorkspaceRuntime } = await import('../dist/smbot/personal-assistant/folder-pilot.js')
  const { readWorkspaceBindings } = await import('../dist/smbot/personal-assistant/folder-pilot-bindings.js')
  const sameRun = (first, second) => JSON.stringify(first) === JSON.stringify(second)
  async function inspect() {
    let runtime
    try {
      runtime = readWorkspaceRuntime(baseDir, port)
      if (runtime.liveCheck !== 2) throw Error()
      volume(runtime.scope.root, runtime)
      await health(port)
      if (!sameRun(runtime, readWorkspaceRuntime(baseDir, port))) throw Error()
    } catch (error) {
      if (error instanceof PilotError) throw error
      throw new PilotError('个人目录与运行实例未能匹配。请核对运行目录，并确认已用本版重启后台。')
    }
    try {
      const { count, fingerprint } = readWorkspaceBindings(baseDir, runtime.scope)
      return { runtime, count, fingerprint }
    } catch { throw new PilotError('真实目录绑定核验失败。请避开写入时段重试，仍失败请核对账号归属、目录和索引。') }
  }
  const before = await inspect()
  console.log('PASS 本机后台已加载个人目录，进程、存储实体和权限一致（' + before.runtime.scope.mode + '）。')
  await probe(before.runtime.scope)
  const after = await inspect()
  ensure(sameRun(before.runtime, after.runtime), '核验期间服务发生变化，请重新验证。')
  if (before.count < 2 || after.count < 2) {
    console.log('待确认 两次核对时已绑定的有效成员分别为 ' + before.count + '、' + after.count +
      ' 人。需至少两人已使用个人目录。未补建目录，未在成员目录内读写文件。')
    return 2
  }
  ensure(before.fingerprint === after.fingerprint, '核验期间账号或目录绑定发生变化，请重新验证。')
  console.log('PASS 已核对全部目录绑定，其中有效普通成员 ' + after.count + ' 人。原件、暂存和回收站目录各自独立。')
  if (action === 'verify') {
    console.log('未读取或改写成员文件，未模拟真实成员登录。')
    return 0
  }
  try {
    const { verifyLivePilot } = await import('../dist/smbot/personal-assistant/folder-pilot-live.js')
    if (!sameRun(after.runtime, readWorkspaceRuntime(baseDir, port))) throw Error()
    verifyLivePilot(baseDir, after.runtime.scope, after.fingerprint)
  } catch {
    throw new PilotError('真实目录读写验证未通过。请核对服务版本、目录绑定、权限及测试文件清理情况。')
  }
  const final = await inspect()
  ensure(sameRun(after.runtime, final.runtime) && after.fingerprint === final.fingerprint,
    '真实目录验证期间服务或绑定发生变化，请重新核对。')
  console.log('PASS 同一运行实例。自动选取两名已绑定成员，分别写入同名测试文件并读回本人内容，交叉使用对方版本读取、编辑、移入回收站均被拒绝。本轮测试文件已清理。未模拟真实成员登录。')
  return 0
}

async function main() {
  const direct = process.argv[2] !== undefined
  const input = direct ? undefined : createInterface({ input: process.stdin, output: process.stdout })
  const ask = async message => (await input.question(message)).trim()
  try {
    const actions = { 2: 'verify', 5: 'test', 6: 'verify-live' }
    const action = process.argv[2] ?? actions[await ask(
      '2 无人值守验证（成员目录只读）   5 离线自测   6 真实目录读写验证（自动选两名成员，创建并清理测试文件）\n请选择：')]
    ensure(Object.values(actions).includes(action), '请选择 2、5 或 6。')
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
    process.exitCode = await configurePilot(action, realpathSync.native(dir)) ?? 0
  } finally { input?.close() }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(error instanceof PilotError ? error.message : '操作未通过。请检查本版构建及依赖、运行目录、账号、权限和个人目录配置。')
    process.exitCode = 1
  })
}
