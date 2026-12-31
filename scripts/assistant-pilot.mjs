// Windows operator entry point. No account creation, process control or gateway calls.
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { linkSync, mkdtempSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = fileURLToPath(new URL('../', import.meta.url))
const restart = '请在维护窗口按原启动方式重启已核实的 3111 实例。脚本没有重启服务。'
class PilotError extends Error {}
function ensure(ok, message) {
  if (!ok) throw new PilotError(message)
}

function volume(root, create) {
  const program = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const result = spawnSync(program, [
    '-NoProfile', '-NonInteractive', '-File', join(repo, 'scripts', 'assistant-pilot-volume.ps1'),
    '-Path', root, ...(create ? ['-Create'] : []),
  ], { windowsHide: true, timeout: 60000, stdio: ['ignore', 'ignore', 'inherit'] })
  ensure(result.status === 0, '本地固定 NTFS、路径、服务账号或目录权限检查失败。请检查上面的诊断。')
}

// Only this newly allocated, synthetic subdirectory can be removed.
async function probe(root) {
  const { FolderStore } = await import('../dist/smbot/personal-assistant/folder-store.js')
  const { TurnError } = await import('../dist/smbot/personal-assistant/registry.js')
  const temp = mkdtempSync(join(root, 'probe-'))
  const accounts = [randomUUID(), randomUUID()]
  const path = '隔离.txt', request = randomUUID()
  function run(i, action) {
    const store = new FolderStore(temp, i + 1, accounts[i])
    try { return action(store) } finally { store.close() }
  }
  try {
    const versions = accounts.map((value, i) => run(i, store =>
      store.apply({ op: 'create', path, data: Buffer.from(value) }, request).entry.version))
    for (let i = 0; i < 2; i++) run(i, store => {
      let refused = false
      try { store.read(path, versions[1 - i]) } catch (e) { refused = e instanceof TurnError }
      ensure(refused && store.read(path, versions[i]).toString() === accounts[i], '同名文件隔离失败，已停止。')
    })
  } finally { rmSync(temp, { recursive: true, force: true, maxRetries: 3 }) }
  console.log('PASS 目标卷合成双账号同名写入、重新打开、本人读取及双向跨账号拒绝。')
}

function publish(file, data) {
  const temp = file + '.' + randomUUID() + '.tmp'
  writeFileSync(temp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600, flush: true })
  try { linkSync(temp, file) } finally { unlinkSync(temp) }
}

export async function configurePilot(action, baseDir, ask) {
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
      ensure(await ask('请确认运行身份与原服务一致，启动配置没有全局目录开关。输入 ENABLE 写入试用：') === 'ENABLE', '已取消。')
      volume(root, true)
      const canonical = realpathSync.native(root)
      ensure(!readdirSync(canonical).length, '首开只接受空目录。已有文件未更改。')
      pilot = createPilot(baseDir, mode, canonical, names)
    }
    await probe(pilot.root)
    checkPilot(baseDir, pilot)
    publish(file, pilot)
    if (saved) unlinkSync(file + '.disabled')
    console.log('已写入两名普通成员的试用配置（' + pilot.mode + '）。' + restart + '重启后执行“验证”。')
    return
  }
  ensure(active, '未配置双人试用或已封存。')
  ensure(!readPilot(baseDir, true), '检测到未完成的封存或恢复，请先执行撤销。')
  const names = checkPilot(baseDir, active)
  volume(active.root, false)
  console.log('PASS 本地双人配置、身份、目录和 ACL（' + active.mode + '）。尚未核验运行中的实例。')
  if (action === 'verify') {
    const { verifyPilotBrowser, PilotVerificationError } = await import('./assistant-pilot-browser.mjs')
    try { await verifyPilotBrowser(names, active.id) } catch (error) {
      if (error instanceof PilotVerificationError) throw new PilotError(error.message)
      throw error
    }
  }
}

async function main() {
  const input = createInterface({ input: process.stdin, output: process.stdout })
  const ask = async message => (await input.question(message)).trim()
  try {
    const actions = ['enable', 'verify', 'check', 'disable', 'test']
    const action = process.argv[2] ?? actions[Number(await ask(
      '1 开通或恢复   2 双人登录验证   3 检查本地配置   4 撤销试用   5 离线自测\n请选择：')) - 1]
    ensure(actions.includes(action), '请选择 1 至 5。')
    if (action === 'test') {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SMBOT_|ACP_PREVIEW_)/i.test(k)))
      const result = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'apps/smbot/tests/assistant-folder',
        '--testTimeout=90000', '--hookTimeout=90000'], { cwd: repo, stdio: 'inherit', env })
      ensure(result.status === 0, '离线自测未通过。')
      return
    }
    const base = process.env.SMBOT_BASE_DIR?.trim() || repo
    console.log('请用原服务 Windows 账号运行。先核对 3111 的进程和启动配置。')
    const dir = await ask('实际 SMBOT_BASE_DIR（回车使用 ' + base + '）：') || base
    ensure(isAbsolute(dir) && /^[a-z]:\\/i.test(dir), '必须使用本地绝对路径。')
    await configurePilot(action, realpathSync.native(dir), ask)
  } finally { input.close() }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(error instanceof PilotError ? error.message : '操作未通过。请检查本版构建及依赖、运行目录、账号、权限和试用配置。')
    process.exitCode = 1
  })
}
