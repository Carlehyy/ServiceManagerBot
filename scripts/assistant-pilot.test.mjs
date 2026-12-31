// Windows-only round trip against the same compiled modules used by the operator.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthService, ADMIN_PASSWORD_ENV, SESSIONS_FILE, USERS_FILE } from '../dist/smbot/admin/auth.js'
import { ConfigLoader } from '../dist/smbot/config/loader.js'
import { startServers } from '../dist/smbot/http/server.js'
import { FolderStore } from '../dist/smbot/personal-assistant/folder-store.js'
import { assistantPolicy, pilotFile, readPilot } from '../dist/smbot/personal-assistant/folder-pilot.js'
import { configurePilot } from './assistant-pilot.mjs'

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'pilot-test-')))
const base = join(home, 'platform')
const config = join(base, 'eabot_config')
const root = join(home, '工作 文件')
const run = (action, ...answers) => configurePilot(action, base, async () => answers.shift())
async function unattended(auth, pilot) {
  for (const key of Object.keys(process.env)) if (/^(SMBOT_|ACP_PREVIEW_)/i.test(key)) delete process.env[key]
  writeFileSync(join(config, 'config.json'), '{}')
  const loader = new ConfigLoader(base)
  loader.load()
  const ports = { host: '127.0.0.1', callback: 0, admin: 0, ui: 0, connectGateway: false, wsUrl: 'ws://127.0.0.1:0' }
  const receipt = pilotFile(base) + '.runtime'
  const servers = await startServers({
    admin: { baseDir: base, loader, auth, token: randomUUID(), ports, hostDiagnostics: false, dataMode: pilot.mode,
      env: { SMBOT_OPERATIONS: '0' }, smartRouting: null },
    ports, callback: { disabled: true }, xiaolubanUpstream: null,
  })
  try {
    const snapshot = JSON.parse(readFileSync(receipt, 'utf8'))
    assert(snapshot.port > 0 && ![3111, 4080, 4081, 4082].includes(snapshot.port))
    const verify = () => configurePilot('verify', base, () => assert.fail('unexpected input'), snapshot.port)
    const sessionFile = join(config, SESSIONS_FILE)
    const sessions = () => existsSync(sessionFile) ? readFileSync(sessionFile) : null
    const before = sessions()
    for (const patch of [{ pid: process.pid + 1 }, { recordedAt: 1 }]) {
      writeFileSync(receipt, JSON.stringify({ ...snapshot, ...patch }))
      await assert.rejects(verify(), /服务进程/)
    }
    writeFileSync(receipt, JSON.stringify(snapshot))
    const dir = join(root, pilot.mode)
    const original = join(home, 'provisioned')
    // Model an older trial with no member visits. Verification must never repair it.
    renameSync(dir, original)
    assert.equal(await verify(), 2)
    assert.deepEqual(readdirSync(root), [])
    renameSync(original, dir)
    for (const m of pilot.members) {
      const store = new FolderStore(dir, m.id, auth.pluginIdentity(m.id).owner)
      try { store.apply({ op: 'create', path: 'same.txt', data: Buffer.from(randomUUID()) }, randomUUID()) }
      finally { store.close() }
    }
    const index = join(dir, 'index.sqlite')
    const bytes = readFileSync(index)
    assert.equal(await verify(), 0)
    assert.deepEqual(sessions(), before)
    assert(readFileSync(index).equals(bytes))
    assert.deepEqual(readdirSync(root), [pilot.mode])
  } finally { await servers.close() }
  assert(!existsSync(receipt))
  console.log('PASS unattended pilot, no member sessions, stale PID rejected, no probe residue')
}

try {
  mkdirSync(config, { recursive: true })
  const auth = new AuthService({ dir: config, env: { [ADMIN_PASSWORD_ENV]: randomUUID() } })
  const members = ['t00900021', 't00900022', 't00900023'].map(username => {
    const c = auth.createPlatformUser({ username, name: '合成成员', email: username + '@example.com' })
    assert(c.ok)
    assert.equal(auth.changePassword(c.user.id, c.initialPassword, randomUUID()), 'ok')
    return c.user
  })
  const [a, b, c] = members
  const file = pilotFile(base)
  const accountsBefore = readFileSync(join(config, USERS_FILE))
  const policy = () => assistantPolicy(base, 'shared', { SMBOT_PERSONAL_ASSISTANT_MEMBER_IDS: String(c.id) }, auth)
  const enable = (second = b.username, confirm = 'ENABLE') => run('enable', 'shared', a.username, second, root, confirm)
  await assert.rejects(enable('admin'))
  await assert.rejects(enable(a.username))
  await assert.rejects(enable(b.username, 'cancel'))
  assert(!existsSync(root) && !existsSync(file))
  await enable()
  const pilot = readPilot(base)
  const area = join(root, pilot.mode, 'originals')
  const slots = readdirSync(area)
  assert.equal(slots.length, 2)
  for (const slot of slots) assert.deepEqual(readdirSync(join(area, slot)), [])
  const { access } = policy()
  for (const m of members) {
    assert(access.allows(m.id))
    assert.equal(access.folderPilot.allows(m.id, auth.pluginIdentity(m.id).owner), m !== c)
  }
  await run('check')
  await assert.rejects(run('verify'), /运行实例/)
  await unattended(auth, pilot)
  await assert.rejects(enable())
  assert.equal(readPilot(base).id, pilot.id)
  const kept = join(root, 'kept.txt')
  writeFileSync(kept, 'synthetic')
  await run('disable', 'STOP')
  assert.equal(policy().access.allows(a.id), false)
  assert.equal(policy().access.allows(c.id), true)
  assert.equal(policy().root, undefined)
  await run('enable', 'RESUME')
  assert.notEqual(readPilot(base).id, pilot.id)
  assert.equal(policy().root, pilot.root)
  assert.equal(readFileSync(kept, 'utf8'), 'synthetic')
  writeFileSync(file + '.disabled', JSON.stringify(pilot))
  assert.equal(policy().root, undefined)
  await assert.rejects(run('check'))
  await run('disable', 'STOP')
  assert(!existsSync(file))
  assert.equal(readPilot(base, true).id, pilot.id)
  assert(readFileSync(join(config, USERS_FILE)).equals(accountsBefore))
  console.log('PASS Windows pilot enable, check, rollback, resume, no account changes')
} finally { rmSync(home, { recursive: true, force: true, maxRetries: 3 }) }
