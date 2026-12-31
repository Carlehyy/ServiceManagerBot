// Windows-only round trip against the same compiled modules used by the operator.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthService, ADMIN_PASSWORD_ENV, SESSIONS_FILE, USERS_FILE } from '../dist/smbot/admin/auth.js'
import { ConfigLoader } from '../dist/smbot/config/loader.js'
import { startServers } from '../dist/smbot/http/server.js'
import { FolderStore } from '../dist/smbot/personal-assistant/folder-store.js'
import { FolderIndex } from '../dist/smbot/personal-assistant/folder-store-index.js'
import { assistantPolicy, pilotFile, readPilot } from '../dist/smbot/personal-assistant/folder-pilot.js'
import { configurePilot } from './assistant-pilot.mjs'

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'pilot-test-')))
const base = join(home, 'platform')
const config = join(base, 'eabot_config')
const root = join(home, '工作 文件')
const run = (action, ...answers) => configurePilot(action, base, async () => answers.shift())

// Include the synthetic originals, version store, index and any new residue.
// Creating and cleaning test files legitimately changes directory timestamps.
function treeDigest() {
  const hash = createHash('sha256')
  function visit(path) {
    const st = lstatSync(path, { bigint: true })
    hash.update(JSON.stringify([path, String(st.dev), String(st.ino), st.isDirectory()]))
    if (st.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(join(path, name))
    } else {
      assert(st.isFile())
      hash.update(String(st.mtimeNs)).update(readFileSync(path))
    }
  }
  visit(root)
  return hash.digest('hex')
}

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
    const verify = (action = 'verify') => configurePilot(action, base, () => assert.fail('unexpected input'), snapshot.port)
    const sessionFile = join(config, SESSIONS_FILE)
    const sessions = () => existsSync(sessionFile) ? createHash('sha256').update(readFileSync(sessionFile)).digest('hex') : null
    const before = sessions()
    for (const patch of [{ pid: process.pid + 1 }, { recordedAt: 1 }]) {
      writeFileSync(receipt, JSON.stringify({ ...snapshot, ...patch }))
      await assert.rejects(verify(), /服务进程/)
    }
    writeFileSync(receipt, JSON.stringify({ ...snapshot, liveCheck: undefined }))
    await assert.rejects(verify('verify-live'), /重启原服务/)
    writeFileSync(receipt, JSON.stringify(snapshot))
    const dir = join(root, pilot.mode)
    const original = join(home, 'provisioned')
    // Model an older trial with no member visits. Verification must never repair it.
    renameSync(dir, original)
    assert.equal(await verify(), 2)
    assert.equal(await verify('verify-live'), 2)
    assert.deepEqual(readdirSync(root), [])
    // A single pre-existing binding must remain exactly as found.
    const first = pilot.members[0]
    new FolderStore(dir, first.id, auth.pluginIdentity(first.id).owner).close()
    const partial = treeDigest()
    assert.equal(await verify('verify-live'), 2)
    assert.equal(treeDigest(), partial)
    assert.equal(sessions(), before)
    renameSync(dir, join(home, 'single-member'))
    renameSync(original, dir)
    for (const m of pilot.members) {
      const store = new FolderStore(dir, m.id, auth.pluginIdentity(m.id).owner)
      try { store.apply({ op: 'create', path: 'same.txt', data: Buffer.from(randomUUID()) }, randomUUID()) }
      finally { store.close() }
    }
    const index = join(dir, 'index.sqlite')
    const bytes = readFileSync(index)
    const contents = treeDigest()
    // The operator and service are separate processes. A real operation must
    // never lose its lock between a filesystem write and the ensuing receipt.
    const runChild = () => spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { readPilot } from './dist/smbot/personal-assistant/folder-pilot.js'
      import { verifyLivePilot } from './dist/smbot/personal-assistant/folder-pilot-live.js'
      const base = process.argv[1]
      const pilot = readPilot(base)
      try { verifyLivePilot(base, pilot) } catch { process.exitCode = 2 }
    `, base], { cwd: new URL('../', import.meta.url), timeout: 30000 }).status
    const memberIndex = new FolderIndex(dir, first.id, first.owner)
    try { memberIndex.guarded(() => assert.equal(runChild(), 2)) }
    finally { memberIndex.db.close() }
    assert.equal(runChild(), 0)
    assert.equal(await verify(), 0)
    assert.equal(sessions(), before)
    assert.equal(treeDigest(), contents)
    const existing = auth.createSession(first.id)
    const active = sessions()
    assert.equal(await verify('verify-live'), 0)
    assert.equal(sessions(), active)
    assert.equal(auth.userBySession(existing.token)?.id, first.id)
    assert.equal(treeDigest(), contents)
    assert(readFileSync(index).equals(bytes))
    assert.deepEqual(readdirSync(root), [pilot.mode])
  } finally { await servers.close() }
  assert(!existsSync(receipt))
  console.log('PASS both verification modes, preserved session, stale PID rejected, no changes to existing files or index, no residue')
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
  await assert.rejects(run('verify-live'), /运行实例/)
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
