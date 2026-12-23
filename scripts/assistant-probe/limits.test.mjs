import { test } from 'node:test'
import assert from 'node:assert/strict'
import { linuxLimits } from './limits.mjs'

const baseline = {
  'memory.max': '536870912', 'memory.swap.max': '0', 'cpu.max': '50000 100000',
  'pids.max': '64', 'cpu.stat': 'usage_usec 500\nnr_throttled 2\n', 'cgroup.procs': '101\n202\n',
}

test('require a real throttling delta, independent of prior CPU history', () => {
  const files = { ...baseline }
  const limits = linuxLimits(key => files[key])
  assert.deepEqual(limits.pids(), [101, 202])
  assert.throws(limits.verify, /No CPU throttling/)
  files['cpu.stat'] = 'nr_throttled 3\n'
  limits.verify()
})

test('never accept absent, unlimited or too permissive controllers', () => {
  for (const [name, value] of [
    ['cpu.max', 'max 100000'], ['cpu.max', '75000 100000'], ['cpu.max', '1 0'],
    ['pids.max', 'max'], ['pids.max', '65'], ['memory.max', 'max'],
    ['memory.max', '1073741824'], ['memory.swap.max', ''], ['memory.swap.max', '1'],
    ['cpu.stat', 'usage_usec 200'],
  ]) {
    assert.throws(() => linuxLimits(key => key === name ? value : baseline[key]), assert.AssertionError)
  }
})
