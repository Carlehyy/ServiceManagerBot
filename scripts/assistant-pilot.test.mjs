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
import { digest } from '../dist/smbot/personal-assistant/folder-store-fs.js'
import { readWorkspaceBindings } from '../dist/smbot/personal-assistant/folder-pilot-bindings.js'
import { pilotFile, readWorkspaceRuntime } from '../dist/smbot/personal-assistant/folder-pilot.js'
import { configurePilot } from './assistant-pilot.mjs'

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'pilot-test-')))
const base = join(home, 'platform')
const config = join(base, 'eabot_config')
const root = join(base, 'data', 'assistant-workspaces')
const mode = 'shared'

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

async function unattended(auth, members) {
  for (const key of Object.keys(process.env)) if (/^(SMBOT_|ACP_PREVIEW_)/i.test(key)) delete process.env[key]
  writeFileSync(join(config, 'config.json'), '{}')
  const loader = new ConfigLoader(base)
  loader.load()
  const ports = { host: '127.0.0.1', callback: 0, admin: 0, ui: 0, connectGateway: false, wsUrl: 'ws://127.0.0.1:0' }
  const receipt = pilotFile(base) + '.runtime'
  const servers = await startServers({
    admin: { baseDir: base, loader, auth, token: randomUUID(), ports, hostDiagnostics: false, dataMode: mode,
      env: { SMBOT_OPERATIONS: '0', SMBOT_PERSONAL_ASSISTANT_MEMBER_IDS: String(members[0].id) }, smartRouting: null },
    ports, callback: { disabled: true }, xiaolubanUpstream: null,
  })
  try {
    const snapshot = JSON.parse(readFileSync(receipt, 'utf8'))
    assert(snapshot.port > 0 && ![3111, 4080, 4081, 4082].includes(snapshot.port))
    const verify = (action = 'verify') => configurePilot(action, base, snapshot.port)
    const { scope } = readWorkspaceRuntime(base, snapshot.port)
    assert.equal(scope.root, root)
    assert.equal(scope.mode, mode)
    const bindings = () => readWorkspaceBindings(base, scope)
    assert.equal(bindings().count, 0)
    assert(!existsSync(pilotFile(base)))
    const sessionFile = join(config, SESSIONS_FILE)
    const sessions = () => existsSync(sessionFile) ? createHash('sha256').update(readFileSync(sessionFile)).digest('hex') : null
    const before = sessions()
    for (const patch of [{ pid: process.pid + 1 }, { recordedAt: 1 }]) {
      writeFileSync(receipt, JSON.stringify({ ...snapshot, ...patch }))
      await assert.rejects(verify(), /服务进程/)
    }
    for (const patch of [{ liveCheck: 1 }, { fingerprint: digest(randomUUID()) }]) {
      writeFileSync(receipt, JSON.stringify({ ...snapshot, ...patch }))
      await assert.rejects(verify('verify-live'), /运行实例/)
    }
    writeFileSync(receipt, JSON.stringify(snapshot))
    const dir = join(root, mode)
    // The service prepared the mode directory, not a single member slot.
    const empty = treeDigest()
    assert.equal(await verify(), 2)
    assert.equal(await verify('verify-live'), 2)
    assert.deepEqual(readdirSync(dir), [])
    assert.equal(treeDigest(), empty)
    // A replacement, even at exactly the same path, is not the running scope.
    const original = join(home, 'original')
    renameSync(dir, original)
    mkdirSync(dir)
    await assert.rejects(verify('verify-live'), /运行实例/)
    assert.deepEqual(readdirSync(dir), [])
    rmSync(dir, { recursive: true })
    renameSync(original, dir)
    const [first, second, third] = members
    const open = m => new FolderStore(dir, m.id, auth.workspaceIdentity(m.id))
    open(first).close()
    const partial = treeDigest()
    assert.equal(await verify('verify-live'), 2)
    assert.equal(treeDigest(), partial)
    assert.equal(sessions(), before)
    for (const m of [first, third, second]) {
      const store = open(m)
      try { store.apply({ op: 'create', path: 'same.txt', data: Buffer.from(randomUUID()) }, randomUUID()) }
      finally { store.close() }
    }
    assert.equal(bindings().count, 3)
    assert.deepEqual(bindings().pair.map(m => m.id), [first.id, second.id])
    const index = join(dir, 'index.sqlite')
    const bytes = readFileSync(index)
    const contents = treeDigest()
    // The operator and service are separate processes. A real operation must
    // never lose its lock between a filesystem write and the ensuing receipt.
    const runChild = () => spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { readWorkspaceRuntime } from './dist/smbot/personal-assistant/folder-pilot.js'
      import { readWorkspaceBindings } from './dist/smbot/personal-assistant/folder-pilot-bindings.js'
      import { verifyLivePilot } from './dist/smbot/personal-assistant/folder-pilot-live.js'
      const base = process.argv[1]
      const { scope } = readWorkspaceRuntime(base, Number(process.argv[2]))
      const { fingerprint } = readWorkspaceBindings(base, scope)
      try { verifyLivePilot(base, scope, fingerprint) } catch { process.exitCode = 2 }
    `, base, String(snapshot.port)], { cwd: new URL('../', import.meta.url), timeout: 30000 }).status
    const memberIndex = new FolderIndex(dir, first.id, digest(auth.workspaceIdentity(first.id)))
    try { memberIndex.guarded(() => assert.equal(runChild(), 2)) }
    finally { memberIndex.db.close() }
    assert.equal(runChild(), 0)
    assert.equal(await verify(), 0)
    assert.equal(sessions(), before)
    assert.equal(treeDigest(), contents)
    const users = join(config, USERS_FILE)
    const originalAccounts = readFileSync(users)
    const existing = auth.createSession(second.id)
    const active = sessions()
    assert.equal(await verify('verify-live'), 0)
    assert.equal(sessions(), active)
    assert.equal(auth.userBySession(existing.token)?.id, second.id)
    assert.equal(treeDigest(), contents)
    assert(readFileSync(index).equals(bytes))
    assert(readFileSync(users).equals(originalAccounts))
    assert(auth.setPlatformUserEnabled(first.id, false, 1).ok)
    assert.deepEqual(bindings().pair.map(m => m.id), [second.id, third.id])
    const switchedAccounts = readFileSync(users)
    const switchedSessions = sessions()
    assert.equal(await verify('verify-live'), 0)
    assert.equal(sessions(), switchedSessions)
    assert.equal(auth.userBySession(existing.token)?.id, second.id)
    assert(readFileSync(users).equals(switchedAccounts))
    assert.equal(treeDigest(), contents)
    assert.deepEqual(readdirSync(root), [mode])
  } finally { await servers.close() }
  assert(!existsSync(receipt))
  console.log('PASS default workspace, both verification modes, changed pair, preserved sessions, stale PID rejected, no files or index changes, no residue')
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
  for (const action of ['enable', 'disable']) await assert.rejects(configurePilot(action, base), /仅支持/)
  for (const action of ['verify', 'verify-live']) await assert.rejects(configurePilot(action, base), /运行实例/)
  assert(!existsSync(root) && !existsSync(pilotFile(base)))
  await unattended(auth, members)
  assert(!existsSync(pilotFile(base)))
} finally { rmSync(home, { recursive: true, force: true, maxRetries: 3 }) }
