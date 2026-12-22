const test = require('node:test')
const assert = require('node:assert/strict')
const { generateKeyPairSync, sign, createHash } = require('node:crypto')
const { mkdtempSync, rmSync, readdirSync } = require('node:fs')
const path = require('node:path')
const { tmpdir } = require('node:os')
const createUpdater = require('./updater.cjs')

function fixture(t) {
  const profile = mkdtempSync(path.join(tmpdir(), 'island-test-'))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const target = 'win32-x64'
  const hash = b => createHash('sha256').update(b).digest('hex')
  const bytes = Buffer.from('test-runtime')
  const header = { notes: '新版说明', size: bytes.length, runtime: hash(bytes), main: hash('app') }
  const script = '# SMBOT-UPDATE ' + Buffer.from(JSON.stringify(header)).toString('base64')
  const manifest = version => {
    const data = { target, version, sha256: hash(script) }
    const signature = sign(null, Buffer.from(JSON.stringify(data)), privateKey).toString('base64')
    return JSON.stringify({ ...data, signature })
  }
  const files = { 'release.json': manifest(6), 'install.ps1': script, 'runtime.zip': bytes }
  const states = []
  const updater = createUpdater({
    release: { target, version: 6, pub: publicKey, notes: '当前说明' },
    origin: 'https://test.example', profile, publish: state => states.push(state),
    request: async url => new Response(files[path.basename(url)]),
  })
  return { updater, manifest, states, files, profile }
}

test('并发检查合并，已是最新版本时保留当前说明', async t => {
  const { updater, states } = fixture(t)
  await Promise.all([updater.check(), updater.check()])
  assert.deepEqual(states.map(s => s.phase), ['checking', 'current'])
  assert.equal(updater.state().notes, '当前说明')
})

test('清单、脚本或下载损坏时不安装，清理临时目录并允许重试', async t => {
  const { updater, manifest, files, profile } = fixture(t)
  files['release.json'] = manifest(7).replace('"version":7','"version":8')
  await updater.check()
  assert.equal(updater.state().phase, 'error')
  files['release.json'] = manifest(7)
  const original = files['install.ps1']
  files['install.ps1'] += 'changed'
  await updater.check()
  assert.equal(updater.state().phase, 'error')
  files['install.ps1'] = original
  files['runtime.zip'] = Buffer.from('fake-runtime')
  await updater.check()
  assert.equal(updater.state().phase, 'error')
  assert.deepEqual(readdirSync(profile), [])
  files['release.json'] = manifest(6)
  await updater.check()
  assert.equal(updater.state().phase, 'current')
})
