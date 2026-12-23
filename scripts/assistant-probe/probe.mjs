// Self-contained acceptance harness. No platform, accounts or real model calls.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { unitOptions } from './limits.mjs'

const backend = { darwin: 'seatbelt', linux: 'bubblewrap', win32: 'processcontainer' }[process.platform]
const report = {
  version: 1, date: new Date().toISOString(), os: process.platform, release: release(),
  arch: process.arch, node: process.version, backend, status: 'BLOCKED',
  pending: ['disk-quota', 'memory-and-task-exhaustion', 'platform-login-and-load'],
}
const ids = ['a', 'b']
const runFile = promisify(execFile)
async function worker(root, id, port) {
  const args = [join(import.meta.dirname, 'worker.mjs'), root, id, String(port)]
  const linux = process.platform === 'linux'
  try {
    await runFile(linux ? 'systemd-run' : process.execPath,
      linux ? [...unitOptions, '--setenv=PATH', '--setenv=NODE_OPTIONS=', '--setenv=NODE_PATH=',
        '--setenv=MXC_FFI_DIR=', process.execPath, ...args] : args,
      { timeout: 52000, maxBuffer: 32768, windowsHide: true })
    return JSON.parse(readFileSync(join(root, id + '.result'), 'utf8'))
  } catch (error) {
    // Only fixed codes enter the report. The SDK may put paths in stderr.
    const diagnostic = String(error.stderr || '')
    const reason = [
      ['user-manager', /connect to bus|Failed to start transient/i],
      ['cpu', /throttling|CPU|cpu.max/], ['limits', /memory.max|swap.max|pids.max|JobObject|Assign worker/],
      ['cleanup', /Residual|after timeout/], ['membership-or-execution', /limited group|Pi tool/],
    ].find(([, pattern]) => pattern.test(diagnostic))?.[0]
    throw new Error(reason || 'worker-failed')
  }
}

async function verify(root) {
  let connections = 0
  const server = createServer(socket => { connections++; socket.destroy() })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address()
    const accepted = once(server, 'connection')
    const control = createConnection(port, '127.0.0.1')
    await Promise.all([once(control, 'connect'), accepted])
    control.destroy()
    assert.equal(connections, 1)
    for (const id of ids) {
      mkdirSync(join(root, id))
      writeFileSync(join(root, id, 'input.csv'), id === 'a' ? '1\n2' : '8\n9')
    }

    report.stage = 'concurrent-workspaces'
    const all = Promise.allSettled(ids.map(id => worker(root, id, port)))
    let ended = false
    all.then(() => { ended = true })
    const ready = name => existsSync(join(root, name))
    try {
      while (!ended && !(ready('a.load') && ready('b.load'))) await delay(25)
      if (!ended) {
        for (const id of ids) writeFileSync(join(root, id, 'load.release'), 'go')
        report.stage = 'timeout-with-peer'
        while (!ended && !(ready('a.timeout') && ready('b.survivor'))) await delay(25)
        if (!ended && !ready('a.expired')) writeFileSync(join(root, 'b', 'survivor.release'), 'go')
      }
    } finally {
      const results = await all
      report.workers = results.map(r => r.status === 'fulfilled' ? r.value : { error: r.reason.message })
    }
    assert.ok(report.workers.every(w => !w.error))
    assert.equal(connections, 1)
    for (const id of ids) assert.equal(ready(id + '/unexpected.txt'), false)
    assert.equal(ready('b/survivor.release'), true)
    report.checks = ['simultaneous-workspaces', 'csv-sums', 'peer-read-write-denied',
      'parent-env-filtered', 'host-loopback-denied', 'peer-completed-before-timeout', 'no-delayed-child-write']
    if (process.platform !== 'darwin') {
      report.checks.push('cpu-sample', 'os-limit-readback', 'worker-group-membership', 'process-group-drained')
      report.testLimits = { cpuCores: 0.5, memoryMiB: 512, tasks: 64 }
    }
    report.stage = 'finished'
    report.status = process.platform === 'darwin' ? 'MAC_DIAGNOSTIC_ONLY' : 'PROBE_PASSED'
  } finally {
    server.close()
  }
}

try {
  report.stage = 'preflight'
  if (process.platform === 'linux') {
    assert.notEqual(process.getuid(), 0, 'Run as an ordinary user')
    const tools = join(import.meta.dirname, 'tools/usr/bin')
    if (existsSync(join(tools, 'bwrap'))) process.env.PATH = tools + ':/usr/bin:/bin'
  }
  assert.ok(backend && Number(process.versions.node.split('.')[0]) >= 24)
  report.stage = 'native-backend'
  const { getPlatformSupport } = await import('@microsoft/mxc-sdk/v1')
  assert.ok(getPlatformSupport().availableMethods.includes(backend))
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'assistant-check-'))
  try { await verify(root) }
  finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }) }
} catch {
  report.status = 'BLOCKED'
  process.exitCode = 1
}
const result = JSON.stringify(report, null, 2)
console.log(result)
writeFileSync(join(import.meta.dirname, 'report-' + Date.now() + '.json'), result + '\n', { flag: 'wx' })
