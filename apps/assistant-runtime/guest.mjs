// Fixed, read-only entrypoint inside MXC. No host bindings are exposed to QuickJS.
import { readFileSync } from 'node:fs'
import { getQuickJS, shouldInterruptAfterDeadline } from 'quickjs-emscripten'

const { code, file } = JSON.parse(readFileSync('input.json', 'utf8'))
const engine = await getQuickJS()
const context = engine.newContext()
try {
  context.runtime.setMemoryLimit(32 * 1024 * 1024)
  context.runtime.setMaxStackSize(512 * 1024)
  context.runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + 1500))
  const result = context.evalCode('JSON.stringify((function(file){"use strict";\n' + code
    + '\n})(' + JSON.stringify(file) + '))')
  if (result.error) {
    result.error.dispose()
    throw new Error('script_failed')
  }
  try {
    if (context.typeof(result.value) !== 'string') throw new Error('invalid_output')
    const output = context.getString(result.value)
    if (Buffer.byteLength(output) > 256 * 1024) throw new Error('oversize')
    process.stdout.write(output)
  } finally { result.value.dispose() }
} finally { context.dispose() }
