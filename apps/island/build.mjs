import createUpdater from './updater.cjs'
import placement from './placement.cjs'
import { downloadArtifact } from '@electron/get'
import { createHash, createPublicKey, sign } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const target = process.argv[2] ?? process.platform + '-' + process.arch
// Pinned from the electron@40.10.2 npm package (checksums.json).
const checksums = {
  'electron-v40.10.2-win32-x64.zip': '25ea6cfdc06deba58dafa6a3fc1fbd6dcda9e06a14035150ee1d9f73bca2e651',
  'electron-v40.10.2-darwin-arm64.zip': 'e889b35e399f374f5dca932195287b373c4b43f8bf242e50c35f88a751511a13',
  'electron-v40.10.2-darwin-x64.zip': '5d171014187fb737f34c70b09ea886215e3d88a1b79cb5370a0815c34dd15668',
  'electron-v40.10.2-linux-x64.zip': '0246201400600ac089c51a36f15a8045b5db723ba42b864f732a9b4e48731e97',
}
if (!Object.hasOwn(checksums, 'electron-v40.10.2-' + target + '.zip')) throw Error('Unsupported target')
if (!process.env.ISLAND_SIGNING_KEY) throw Error('Set ISLAND_SIGNING_KEY to the Ed25519 private key path')
const key = readFileSync(process.env.ISLAND_SIGNING_KEY)
const pub = createPublicKey(key).export({ type: 'spki', format: 'pem' })
const version = Number(process.env.ISLAND_BUILD)
if (!Number.isSafeInteger(version) || version < 1) throw Error('Set ISLAND_BUILD to an increasing integer')
const [platform, arch] = target.split('-')
const runtime = await downloadArtifact({ artifactName: 'electron', version: '40.10.2', platform, arch, checksums })
const dir = fileURLToPath(new URL('../../dist/island/' + target + '/', import.meta.url))
mkdirSync(dir, { recursive: true })
copyFileSync(runtime, dir + 'runtime.zip')
const hash = data => createHash('sha256').update(data).digest('hex')
const read = file => readFileSync(new URL(file, import.meta.url), 'utf8')
const notes = '手动安装显示下载进度和安装步骤。Mac 可从菜单栏恢复灵动岛，退出后按 ⌘ 空格搜索 SMBot 重新打开。'
const main = [
  'const release = ' + JSON.stringify({ version, pub, target, notes }),
  'const createUpdater = ' + createUpdater.toString(),
  'const placement = ' + placement.toString(),
  ...Object.entries(placement).map(([key, fn]) => 'placement.' + key + ' = ' + fn.toString()),
  read('main.cjs'),
].join('\n')
writeFileSync(dir + 'main.cjs', main)
const file = platform === 'win32' ? 'install.ps1' : 'install.sh'
const runtimeBytes = readFileSync(runtime)
const info = { notes, size: runtimeBytes.length, runtime: hash(runtimeBytes), main: hash(main) }
// Windows PowerShell 5.1 needs a BOM to decode Chinese messages on non-UTF8 systems.
const script = (platform === 'win32' ? '\uFEFF' : '') + read(file).replace('@UPDATE@', Buffer.from(JSON.stringify(info)).toString('base64')).replaceAll('@TARGET@', target).replaceAll('@VERSION@', String(version))
  .replaceAll('@RUNTIME@', info.runtime).replaceAll('@MAIN@', info.main)
writeFileSync(dir + file, script)
const sha256 = hash(script)
const signature = sign(null, Buffer.from(JSON.stringify({ target, version, sha256 })), key).toString('base64')
writeFileSync(dir + 'release.json', JSON.stringify({ target, version, sha256, signature }))
