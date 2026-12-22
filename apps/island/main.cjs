// release is embedded by build.mjs. Never expose Node or a general IPC channel to the platform.
const { app, BrowserWindow, screen, ipcMain, Menu } = require('electron')
const { readFileSync, writeFileSync, existsSync, unlinkSync } = require('node:fs')
const { createHash, verify } = require('node:crypto')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const path = require('node:path')
const origin = new URL(readFileSync(path.join(__dirname, 'origin'), 'utf8').trim()).origin
if (!/^https?:\/\//.test(origin)) throw Error('Invalid platform')
app.setName('SMBot Island')
app.setPath('userData', path.join(path.dirname(__dirname), 'profile'))
const installed = path.join(app.getPath('userData'), 'updated')
let updating = false
async function upgrade() {
  if (updating) return
  updating = true
  try {
    const base = origin + '/api/island/' + release.target + '/'
    async function download(file) {
      const response = await fetch(base + file, { redirect: 'error', signal: AbortSignal.timeout(15000) })
      if (!response.ok) throw Error('Download failed')
      return Buffer.from(await response.arrayBuffer())
    }
    const { target, version, sha256, signature } = JSON.parse(await download('release.json'))
    if (target !== release.target || !Number.isSafeInteger(version) || version <= release.version ||
      (existsSync(installed) && version <= Number(readFileSync(installed, 'utf8')))) return
    if (!verify(null, Buffer.from(JSON.stringify({ target, version, sha256 })), release.pub, Buffer.from(signature, 'base64'))) return
    const windows = process.platform === 'win32'
    const name = windows ? 'install.ps1' : 'install.sh'
    const script = await download(name)
    if (createHash('sha256').update(script).digest('hex') !== sha256) return
    const file = path.join(app.getPath('userData'), name)
    writeFileSync(file, script, { mode: 0o600 })
    try {
      await promisify(execFile)(windows ? 'powershell.exe' : '/bin/sh',
        [...(windows ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] : []), file, origin, 'update'],
        { windowsHide: true, timeout: 900000 })
      writeFileSync(installed, String(version))
    } finally { unlinkSync(file) }
  } catch { console.warn('Island update unavailable. Retrying later.') }
  finally { updating = false }
}

if (!app.requestSingleInstanceLock()) app.quit()
else app.whenReady().then(() => {
  const preload = path.join(__dirname, 'preload.cjs')
  writeFileSync(preload, `
    const { contextBridge, ipcRenderer } = require('electron')
    contextBridge.exposeInMainWorld('smbotIsland', {
      resize: open => ipcRenderer.send('island', open === true ? 'expand' : 'fold'),
      quit: () => ipcRenderer.send('island', 'quit')
    })
  `)
  const win = new BrowserWindow({
    show: false, frame: false, transparent: true, alwaysOnTop: true, resizable: false,
    webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  })
  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([
    { label: '灵动岛', submenu: [{ role: 'quit' }] },
    { role: 'editMenu' },
  ]) : null)
  const page = win.webContents
  page.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape' && !page.getURL().startsWith(origin + '/')) app.quit()
  })
  page.setWindowOpenHandler(() => ({ action: 'deny' }))
  page.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  for (const event of ['will-navigate', 'will-redirect']) {
    page.on(event, (e, url) => { if (new URL(url).origin !== origin) e.preventDefault() })
  }
  function position(open) {
    const area = screen.getPrimaryDisplay().workArea
    const width = Math.min(area.width, open ? 450 : 220)
    const height = Math.min(area.height - 8, open ? 720 : 40)
    win.setBounds({ x: area.x + Math.floor((area.width - width) / 2), y: area.y + 6, width, height })
  }
  ipcMain.on('island', (event, action) => {
    if (event.senderFrame !== page.mainFrame || new URL(page.getURL()).origin !== origin) return
    if (action === 'quit') app.quit()
    else position(action === 'expand')
  })
  position(true)
  win.once('ready-to-show', () => win.show())
  app.on('second-instance', () => { win.show(); win.focus() })
  async function load() {
    try { await win.loadURL(origin + '/digital-employee') }
    catch { if (!win.isDestroyed()) setTimeout(load, 10000) }
  }
  load()
  upgrade()
  setInterval(upgrade, 3600000)
})
app.on('window-all-closed', () => app.quit())
