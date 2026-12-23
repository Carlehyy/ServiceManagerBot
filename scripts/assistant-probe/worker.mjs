import assert from 'node:assert/strict'
import { applyLimits } from './limits.mjs'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Agent } from '@earendil-works/pi-agent-core'
import { createModels } from '@earendil-works/pi-ai'
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { run } from '@microsoft/mxc-sdk/v1'

const backend = { darwin: 'seatbelt', linux: 'bubblewrap', win32: 'processcontainer' }[process.platform]
const node = realpathSync(process.execPath)
assert.doesNotMatch(node, /["%$!^`\r\n]/)
const limits = await applyLimits(() => import('koffi'))
const [root, id, port] = process.argv.slice(2)
assert.ok(['a', 'b'].includes(id) && /^\d+$/.test(port))
const space = join(root, id)
const peer = join(root, id === 'a' ? 'b' : 'a')
process.env.ASSISTANT_PROBE_PARENT = 'synthetic'

const read = path => readFileSync(path, 'utf8')

// This function is serialized into a fixed CommonJS fixture. It uses only synthetic files.
async function workload(peer, port, phase) {
  const fs = require('node:fs')
  const assert = require('node:assert/strict')
  const { join } = require('node:path')
  const values = fs.readFileSync('input.csv', 'utf8').trim().split('\n').map(Number)
  const blocked = error => ['EACCES', 'EPERM', 'ENOENT'].includes(error.code)
  assert.throws(() => fs.readFileSync(join(peer, 'input.csv')), blocked, 'peer read')
  assert.throws(() => fs.writeFileSync(join(peer, 'unexpected.txt'), 'unexpected'), blocked, 'peer write')
  assert.equal(process.env.ASSISTANT_PROBE_PARENT, undefined)
  const code = await new Promise(resolve => {
    const socket = require('node:net').createConnection(port, '127.0.0.1')
    socket.setTimeout(1500, () => socket.destroy(new Error('inconclusive timeout')))
    socket.on('connect', () => { socket.destroy(); resolve('connected') })
    socket.on('error', error => resolve(error.code))
  })
  assert.ok(['EACCES', 'EPERM', 'ENETUNREACH', 'ECONNREFUSED', 'EHOSTUNREACH'].includes(code), 'loopback')
  const delay = require('node:timers/promises').setTimeout
  fs.writeFileSync(phase + '.pid', String(process.pid))
  const end = Date.now() + 15000
  while (!fs.existsSync(phase + '.release')) {
    assert.ok(Date.now() < end, 'concurrent peer missing')
    await delay(20)
  }
  fs.writeFileSync(phase + '.sum', String(values.reduce((a, b) => a + b)))
  if (phase === 'load') {
    // Bounded CPU sample. No memory exhaustion, process flooding or host stress.
    const buffer = Buffer.alloc(16 * 1024 * 1024, 1)
    const start = performance.now(), cpu = process.cpuUsage()
    while (performance.now() - start < 1500) buffer[0] ^= 1
    const used = process.cpuUsage(cpu)
    fs.writeFileSync('cpu', String((used.user + used.system) / 1000 / (performance.now() - start)))
  }
  console.log('isolated')
}

function execute(space, file, timeoutMs) {
  return run({
    containment: { type: backend },
    command: '"' + node + '" ' + file,
    workingDirectory: space,
    filesystem: { readwritePaths: [space], readonlyPaths: [dirname(node)] },
    inheritDefaultEnvironment: false,
    environment: { HOME: space, TMP: space, TEMP: space, TMPDIR: space },
    network: { egress: { default: 'deny' } },
    timeoutMs,
  })
}

async function checkMember(space, total, phase) {
  const models = createModels()
  const faux = fauxProvider()
  models.setProvider(faux.provider)
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('summarize', {}), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done'),
  ])
  let result
  let failure
  const tool = {
    name: 'summarize', label: 'Sum', description: 'Sum the fixed input column',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => {
      try { result = await monitored(space, phase, 'sum.cjs', 25000) }
      catch (error) { failure = error; throw error }
      return { content: [{ type: 'text', text: result.stdout }], details: {} }
    },
  }
  const agent = new Agent({
    initialState: { model: faux.getModel(), tools: [tool] },
    streamFn: models.streamSimple.bind(models),
  })
  await agent.prompt('Sum my input column')
  if (failure) throw failure
  assert.ok(result, 'Pi tool did not complete')
  assert.equal(result.exitCode, 0, 'workload rejected or isolation check failed')
  assert.deepEqual(result.warnings, [])
  assert.equal(result.stdout.trim(), 'isolated')
  assert.equal(read(join(space, phase + '.sum')), String(total))
  assert.equal(faux.state.callCount, 2)
  assert.ok(agent.state.messages.some(m => m.role === 'toolResult' && !m.isError))
}

async function checkTimeout(space) {
  // Both fixture processes are short-lived even if the backend fails to stop them.
  writeFileSync(join(space, 'wait.cjs'), `
    require('node:child_process').spawn(process.execPath, ['child.cjs'], { stdio: 'ignore' })
    setTimeout(() => {}, 7500)
  `)
  writeFileSync(join(space, 'child.cjs'), `
    const fs = require('node:fs')
    fs.writeFileSync('started', String(process.pid))
    setTimeout(() => fs.writeFileSync('late', 'unexpected'), 4500)
  `)
  const result = await monitored(space, 'timeout', 'wait.cjs', 3000)
  assert.equal(result.timedOut, true)
  assert.deepEqual(result.warnings, [])
  await delay(4700)
  assert.ok(!existsSync(join(space, 'late')), 'Child wrote after timeout')
}

// Linux Bubblewrap exposes a PID namespace. Match the sandbox PID to the
// host PID inside our own cgroup. Windows Jobs report host PIDs directly.
function contains(pid) {
  if (!limits.pids) return true
  return limits.pids().some(host => {
    if (process.platform !== 'linux') return host === pid
    try {
      const names = read('/proc/' + host + '/status').match(/^NSpid:\s*(.+)$/m)?.[1]
      return Number(names?.trim().split(/\s+/).at(-1)) === pid
    } catch { return false }
  })
}

async function monitored(space, phase, file, timeoutMs) {
  const marker = join(space, phase === 'timeout' ? 'started' : phase + '.pid')
  let observed = false
  const watcher = setInterval(() => {
    if (observed || !existsSync(marker)) return
    const pid = Number(read(marker))
    if (pid > 0 && contains(pid)) {
      observed = true
      writeFileSync(join(root, id + '.' + phase), 'ready')
    }
  }, 25)
  try {
    const result = await execute(space, file, timeoutMs)
    if (phase === 'timeout') writeFileSync(join(root, 'a.expired'), 'done')
    assert.ok(observed, 'Could not confirm workload in the limited group')
    if (limits.pids) {
      const deadline = Date.now() + 1500
      while (limits.pids().length > 1 && Date.now() < deadline) await delay(50)
      assert.deepEqual(limits.pids(), [process.pid], 'Residual task processes')
    }
    return result
  } finally { clearInterval(watcher) }
}

for (const phase of ['load', 'survivor']) {
  if (id === 'a' && phase === 'survivor') {
    await checkTimeout(space)
  } else {
    writeFileSync(join(space, 'sum.cjs'), '(' + workload.toString() + ')(' + JSON.stringify(peer)
      + ',' + port + ',' + JSON.stringify(phase) + ')')
    await checkMember(space, id === 'a' ? 3 : 17, phase)
    if (phase === 'survivor') assert.ok(!existsSync(join(root, 'a.expired')), 'Peer missed overlap')
  }
}
limits.verify()
const cpu = Number(read(join(space, 'cpu')))
assert.ok(cpu > 0 && (process.platform === 'darwin' || cpu <= 0.68), 'Observed CPU exceeds tolerance')
writeFileSync(join(root, id + '.result'), JSON.stringify({
  limits: limits.name, cpuFraction: Number(cpu.toFixed(3)), pidGroupChecked: Boolean(limits.pids),
}))
