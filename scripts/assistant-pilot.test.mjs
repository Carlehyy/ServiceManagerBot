// Windows-only round trip against the same compiled modules used by the operator.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthService, ADMIN_PASSWORD_ENV, USERS_FILE } from '../dist/smbot/admin/auth.js'
import { assistantPolicy, pilotFile, readPilot } from '../dist/smbot/personal-assistant/folder-pilot.js'
import { configurePilot } from './assistant-pilot.mjs'

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'pilot-test-')))
const base = join(home, 'platform')
const config = join(base, 'eabot_config')
const root = join(home, '工作 文件')
const run = (action, ...answers) => configurePilot(action, base, async () => answers.shift())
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
  assert.deepEqual(readdirSync(root), [])
  const { access } = policy()
  for (const m of members) {
    assert(access.allows(m.id))
    assert.equal(access.folderPilot.allows(m.id, auth.pluginIdentity(m.id).owner), m !== c)
  }
  await run('check')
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
