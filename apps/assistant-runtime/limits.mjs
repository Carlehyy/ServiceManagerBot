// Each task gets a separate worker. Never limit the calling shell.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'

const memory = 512 * 1024 ** 2
const tasks = 64
export const unitOptions = [
  '--user', '--quiet', '--pipe', '--wait', '--collect',
  '-p', 'CPUQuota=50%', '-p', 'MemoryMax=' + memory, '-p', 'MemorySwapMax=0',
  '-p', 'TasksMax=' + tasks, '-p', 'RuntimeMaxSec=45s', '-p', 'KillMode=control-group',
]

export function linuxLimits(read) {
  const [quota, period] = read('cpu.max').split(/\s+/).map(Number)
  assert.ok(period > 0 && quota > 0 && quota / period <= 0.5, 'cpu.max')
  assert.equal(Number(read('memory.max')), memory, 'memory.max')
  assert.equal(read('memory.swap.max').trim(), '0', 'memory.swap.max')
  assert.equal(Number(read('pids.max')), tasks, 'pids.max')
  const throttles = () => Number(read('cpu.stat').match(/^nr_throttled (\d+)/m)?.[1])
  const before = throttles()
  assert.ok(Number.isFinite(before), 'Missing CPU counters')
  return {
    name: 'cgroup-v2',
    pids: () => read('cgroup.procs').trim().split(/\s+/).map(Number),
    verify: () => assert.ok(throttles() > before, 'No CPU throttling observed'),
  }
}

async function windowsLimits(loadFfi) {
  // Win64 ABI for JOBOBJECT_EXTENDED_LIMIT_INFORMATION. Keep an unnamed,
  // non-inheritable handle for this worker's lifetime. OS closes it on exit.
  const { default: ffi } = await loadFfi()
  assert.equal(ffi.sizeof('void *'), 8)
  const kernel = ffi.load('kernel32.dll')
  const create = kernel.func('void * CreateJobObjectW(void *, void *)')
  const assign = kernel.func('int AssignProcessToJobObject(void *, void *)')
  const self = kernel.func('void * GetCurrentProcess()')
  const set = kernel.func('int SetInformationJobObject(void *, int, void *, uint32_t)')
  const query = kernel.func('int QueryInformationJobObject(void *, int, _Out_ void *, uint32_t, void *)')
  const job = create(null, null)
  assert.ok(job, 'CreateJobObject')
  const get = (type, size) => {
    const data = Buffer.alloc(size)
    assert.ok(query(job, type, data, size, null), 'QueryInformationJobObject')
    return data
  }
  const extended = Buffer.alloc(144)
  const flags = 0x2000 | 0x200 | 0x8 // KILL_ON_JOB_CLOSE | JOB_MEMORY | ACTIVE_PROCESS
  extended.writeUInt32LE(flags, 16)
  extended.writeUInt32LE(tasks, 40)
  extended.writeBigUInt64LE(BigInt(memory), 120)
  const cpu = Buffer.alloc(8)
  cpu.writeUInt32LE(0x1 | 0x4, 0) // ENABLE | HARD_CAP
  const rate = Math.floor(5000 / cpus().length) // half of one CPU, in 1/100 percent of host
  cpu.writeUInt32LE(rate, 4)
  assert.ok(set(job, 9, extended, extended.length), 'Job memory and process limits')
  assert.ok(set(job, 15, cpu, cpu.length), 'Job CPU hard cap')
  assert.ok(assign(job, self()), 'Assign worker to Job')
  const verify = () => {
    const limits = get(9, 144)
    assert.equal(limits.readUInt32LE(16) & flags, flags)
    assert.equal(limits.readUInt32LE(40), tasks)
    assert.equal(limits.readBigUInt64LE(120), BigInt(memory))
    assert.deepEqual(get(15, 8), cpu)
  }
  verify()
  return {
    name: 'windows-job',
    pids: () => {
      const data = get(3, 8 + tasks * 8)
      const count = data.readUInt32LE(4)
      assert.equal(count, data.readUInt32LE(0))
      return Array.from({ length: count }, (_, i) => Number(data.readBigUInt64LE(8 + 8 * i)))
    },
    verify,
  }
}

export async function applyLimits(loadFfi = () => import('koffi')) {
  if (process.platform === 'win32') return windowsLimits(loadFfi)
  if (process.platform === 'linux') {
    const path = readFileSync('/proc/self/cgroup', 'utf8').match(/^0::(\/.*)$/m)?.[1]
    assert.ok(path && path !== '/' && !path.split('/').includes('..'), 'Need a dedicated cgroup v2 unit')
    return linuxLimits(name => readFileSync(join('/sys/fs/cgroup', path, name), 'utf8').trim())
  }
  assert.equal(process.platform, 'darwin')
  return { name: 'macos-diagnostic-only', verify() {} }
}
