// Only the throwaway VM may install shortcuts into a real Windows profile.
import { execFile, execFileSync, spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

if (process.platform !== 'win32' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted' || !process.env.GITHUB_ACTIONS) {
  throw Error('Requires a disposable GitHub-hosted Windows runner')
}
const root = path.join(process.env.LOCALAPPDATA, 'SMBot-Island')
if (fs.existsSync(root)) throw Error('Expected a clean profile')
const tmp = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, 'island-'))
const key = path.join(tmp, 'key')
fs.writeFileSync(key, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }))
const old = path.join(tmp, 'base/apps/island')
fs.mkdirSync(old, { recursive: true })
fs.symlinkSync(path.resolve('apps/island/node_modules'), path.join(old, 'node_modules'), 'junction')
const baseline = '1d4498e6dadaeb9353b987542e9e40440bd6c7bb'
for (const name of ['build.mjs', 'main.cjs', 'placement.cjs', 'install.ps1']) {
  fs.writeFileSync(path.join(old, name), execFileSync('git', ['show', baseline + ':apps/island/' + name]))
}
for (const version of [5, 6, 7]) {
  const source = version === 5 ? old : path.resolve('apps/island')
  execFileSync(process.execPath, [path.join(source, 'build.mjs'), 'win32-x64'], {
    stdio: 'inherit', env: { ...process.env, ISLAND_SIGNING_KEY: key, ISLAND_BUILD: String(version) },
  })
  fs.cpSync(path.resolve(source, '../../dist/island/win32-x64'), path.join(tmp, String(version)), { recursive: true })
}
fs.unlinkSync(key)
let serving = '5'
const events = new Set()
const page = `<script>
const api = window.smbotIsland
const report = name => fetch('/probe/' + name)
if (!api.onUpdate) report('legacy')
else api.onUpdate(async s => {
  if (s.current === 7) return report('restarted')
  if (s.phase === 'downloading' && s.progress > 0 && s.progress < 100 && !window.sent) {
    window.sent = true
    report('progress')
  }
  if (s.phase === 'error') report('error')
  if (s.phase === 'ready') {
    await report('ready')
    api.update('restart')
  }
})
</script>`
const server = http.createServer((req, res) => {
  if (req.url === '/digital-employee') {
    res.setHeader('Content-Type', 'text/html')
    return res.end(page)
  }
  if (req.url.startsWith('/probe/')) {
    events.add(req.url.slice(7))
    return res.end('ok')
  }
  const name = req.url.match(/^\/api\/island\/win32-x64\/(release\.json|install\.ps1|runtime\.zip|main\.cjs)$/)?.[1]
  if (!name) return res.writeHead(404).end()
  console.log('Serving', serving, name)
  const file = path.join(tmp, serving, name)
  res.setHeader('Content-Length', fs.statSync(file).size)
  fs.createReadStream(file).pipe(res)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = 'http://127.0.0.1:' + server.address().port
const ps = (...args) => promisify(execFile)('powershell.exe', ['-NoProfile', ...args])
async function waitFor(condition) {
  for (let i = 0; i < 300 && !events.has('error'); i++) {
    if (condition()) return
    await sleep(500)
  }
  throw Error('Upgrade failed. Observed events: ' + [...events].join(', '))
}
async function shortcuts(version) {
  const dir = path.join(root, fs.readdirSync(root).find(f => f.startsWith('build-' + version + '-')))
  const exe = path.join(dir, 'SMBot.exe')
  const entry = path.join(dir, 'main.cjs')
  await ps('-Command', `
    $shell=New-Object -ComObject WScript.Shell
    foreach ($folder in 'DesktopDirectory','Programs','Startup') {
      $link=$shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath($folder)) 'SMBot.lnk'))
      if ($link.TargetPath -ne '${exe}' -or !$link.Arguments.Contains('${entry}')) { throw $folder }
    }`)
  console.log('Verified desktop, Start menu and login shortcuts for', version)
  return spawn(exe, [entry], { stdio: 'ignore' })
}
try {
  await ps('-ExecutionPolicy', 'Bypass', '-File', path.join(tmp, '5/install.ps1'), origin, 'update')
  serving = '6'
  const legacy = await shortcuts(5)
  const marker = path.join(root, 'profile/updated')
  await waitFor(() => events.has('legacy') && fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === '6')
  await promisify(execFile)('taskkill.exe', ['/PID', String(legacy.pid), '/T', '/F'])
  serving = '7'
  const current = await shortcuts(6)
  await waitFor(() => ['progress', 'ready', 'restarted'].every(name => events.has(name)) && current.exitCode === 0)
  const { stdout } = await ps('-ExecutionPolicy', 'Bypass', '-File', path.join(tmp, '7/install.ps1'), origin)
  if (!/1\/5[\s\S]*2\/5[\s\S]*3\/5[\s\S]*4\/5[\s\S]*5\/5/.test(stdout)) throw Error('Missing install progress')
  console.log('Verified manual install progress')
  console.log('Verified legacy auto-update, progress and restart into test build 7')
} finally {
  server.close()
  server.closeAllConnections()
  await ps('-Command', 'Get-Process SMBot -ErrorAction SilentlyContinue | Stop-Process -Force').catch(() => {})
}
