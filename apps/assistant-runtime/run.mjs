// No command line, mount, network setting or environment is supplied by the model.
import { spawnSync } from 'node:child_process'
import { applyLimits, unitOptions } from './limits.mjs'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const type = { darwin: 'seatbelt', linux: 'bubblewrap', win32: 'processcontainer' }[process.platform]
if (Number(process.versions.node.split('.')[0]) < 24 || !type) process.exit(2)
// A transient service isolates only this job, never the platform process.
// Inherit the stdin pipe, keeping file contents and code out of process arguments.
if (process.platform === 'linux' && process.argv[2] !== '--unit') {
  const child = spawnSync('/usr/bin/systemd-run', [
    ...unitOptions, '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin',
    process.execPath, import.meta.filename, '--unit',
  ], { stdio: 'inherit' })
  process.exit(child.status ?? 2)
}
const limits = await applyLimits()
if (limits.pids && !limits.pids().includes(process.pid)) process.exit(2)
const { run, getPlatformSupport } = await import('@microsoft/mxc-sdk/v1')
if (!getPlatformSupport().availableMethods.includes(type)) process.exit(2)
const node = realpathSync(process.execPath)
const guest = join(import.meta.dirname, 'guest.mjs')
if (/["%$!^`\r\n]/.test(node + guest)) process.exit(2)
let data = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) {
  data += chunk
  if (data.length > 512 * 1024) process.exit(3)
}
const dir = mkdtempSync(join(realpathSync(tmpdir()), 'assistant-job-'))
try {
  writeFileSync(join(dir, 'input.json'), data, { mode: 0o600, flag: 'wx' })
  const result = await run({
    containment: { type },
    command: '"' + node + '" "' + guest + '"',
    workingDirectory: dir,
    filesystem: { readonlyPaths: [dir, dirname(node), guest, join(import.meta.dirname, 'package.json'), join(import.meta.dirname, 'node_modules')] },
    network: { egress: { default: 'deny' } },
    inheritDefaultEnvironment: false,
    environment: { HOME: dir, TMP: dir, TEMP: dir, TMPDIR: dir },
    timeoutMs: 6000,
  })
  const residual = limits.pids?.().some(pid => pid !== process.pid)
  if (residual || result.exitCode !== 0 || result.timedOut || result.warnings.length) process.exitCode = 3
  else process.stdout.write(result.stdout)
} finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
