// Self contained: build.mjs embeds this function into the signed desktop entry.
module.exports = function createUpdater({ release, profile, origin, publish, request = fetch, run }) {
  const { createHash, verify } = require('node:crypto')
  const fs = require('node:fs')
  const path = require('node:path')
  const { promisify } = require('node:util')
  const execute = run ?? promisify(require('node:child_process').execFile)
  const base = origin + '/api/island/' + release.target + '/'
  const windows = release.target.startsWith('win32')
  const hash = bytes => createHash('sha256').update(bytes).digest('hex')
  const initial = { current: release.version, notes: release.notes, phase: 'idle' }
  let state = initial
  let checking, pending
  function update(changes) {
    state = { ...state, ...changes }
    publish(state)
  }
  async function download(name, max, consume) {
    const response = await request(base + name, {
      redirect: 'error', signal: AbortSignal.timeout(consume ? 600000 : 15000),
    })
    if (!response.ok) throw Error()
    const chunks = []
    let total = 0
    for await (const chunk of response.body) {
      total += chunk.length
      if (total > max) throw Error()
      if (consume) consume(chunk, total)
      else chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }
  async function checkRelease() {
    let temp
    let message = '无法连接平台，请检查网络后重试。'
    update({ ...initial, latest: undefined, message: '', progress: 0, phase: 'checking' })
    try {
      const bytes = await download('release.json', 16384)
      message = '版本信息校验失败，已停止更新。'
      const { target, version, sha256, signature } = JSON.parse(bytes)
      const payload = Buffer.from(JSON.stringify({ target, version, sha256 }))
      if (target !== release.target || !Number.isSafeInteger(version) || version < 1 ||
          !verify(null, payload, release.pub, Buffer.from(signature, 'base64'))) throw Error()
      if (version <= release.version) return update({ phase: 'current' })
      const name = windows ? 'install.ps1' : 'install.sh'
      message = '无法获取更新说明，请稍后重试。'
      const script = await download(name, 1024 * 1024)
      message = '安装文件校验失败，已停止更新。'
      if (hash(script) !== sha256) throw Error()
      // Version 5 signs exactly three manifest fields. Put new metadata inside the signed installer.
      const encoded = script.toString().match(/^# SMBOT-UPDATE ([A-Za-z0-9+/=]+)$/m)?.[1]
      const info = JSON.parse(Buffer.from(encoded, 'base64'))
      if (!Number.isSafeInteger(info.size) || info.size < 1 || info.size > 1024 ** 3 ||
          typeof info.notes !== 'string' || !/^[a-f0-9]{64}$/.test(info.main)) throw Error()
      update({ phase: 'downloading', latest: version, notes: info.notes })
      message = '下载未完成，请检查网络和可用磁盘空间。'
      temp = fs.mkdtempSync(path.join(profile, 'upgrade-'))
      const archive = path.join(temp, 'runtime.zip')
      const fd = fs.openSync(archive, 'wx')
      const digest = createHash('sha256')
      try {
        await download('runtime.zip', info.size, (chunk, total) => {
          if (fs.writeSync(fd, chunk) !== chunk.length) throw Error()
          digest.update(chunk)
          const progress = Math.floor(total * 100 / info.size)
          if (progress !== state.progress) update({ progress })
        })
      } finally { fs.closeSync(fd) }
      message = '下载文件不完整或校验失败，请重试。'
      if (digest.digest('hex') !== info.runtime || state.progress !== 100) throw Error()
      update({ phase: 'installing' })
      message = '安装失败，请检查磁盘空间和安装目录权限。'
      const file = path.join(temp, name)
      fs.writeFileSync(file, script)
      const { stdout } = await execute(windows ? 'powershell.exe' : '/bin/sh',
        [...(windows ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] : []), file, origin, 'update', archive],
        { windowsHide: true, timeout: 900000 })
      const folder = stdout.match(/^SMBOT_BUILD=(build-[a-zA-Z0-9-]+)$/m)?.[1]
      if (!folder?.startsWith('build-' + version + '-')) throw Error()
      const dir = path.join(path.dirname(profile), folder)
      const binary = windows ? 'SMBot.exe' : target.startsWith('darwin') ? 'Electron.app/Contents/MacOS/Electron' : 'electron'
      const execPath = path.join(dir, binary)
      const entry = path.join(dir, 'main.cjs')
      if (!fs.existsSync(execPath) || hash(fs.readFileSync(entry)) !== info.main ||
          fs.readFileSync(path.join(dir, 'origin'), 'utf8').trim() !== origin) throw Error()
      pending = { execPath, args: [entry] }
      update({ phase: 'ready' })
    } catch {
      update({ phase: 'error', message })
    } finally {
      if (temp) try { fs.rmSync(temp, { recursive: true, force: true }) } catch { /* best effort if the installer still holds a file */ }
    }
  }
  return {
    state: () => state,
    pending: () => pending,
    check() {
      if (pending) return Promise.resolve()
      checking ??= checkRelease().finally(() => { checking = undefined })
      return checking
    },
    restart(app) {
      if (!pending) return
      try {
        app.relaunch(pending)
        app.quit()
      } catch {
        pending = undefined
        update({ phase: 'error', message: '重启失败，请退出后从 SMBot 快捷方式打开。' })
      }
    },
  }
}
