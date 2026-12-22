const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const placement = require('./placement.cjs')

// Run the desktop entry against synthetic Windows events, without touching the real startup folder.
async function desktop(noTray = false) {
  const app = new EventEmitter()
  const files = new Map()
  const win = new EventEmitter()
  const tray = new EventEmitter()
  const empty = () => {}
  const page = Object.assign(new EventEmitter(), {
    session: { setPermissionRequestHandler: empty }, setWindowOpenHandler: empty, send: empty,
  })
  Object.assign(win, {
    webContents: page, setBounds: empty, setSkipTaskbar: value => { win.skipTaskbar = value },
    show: () => { win.visible = true }, hide: () => { win.visible = false },
    isMinimized: () => false, focus: empty, minimize: () => { win.minimized = true },
    loadURL: async () => { win.emit('ready-to-show') },
  })
  Object.assign(app, {
    getPath: () => '/profile', setName: empty, setPath: empty, requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(), quit: () => app.emit('before-quit'),
  })
  class Tray {
    constructor() {
      if (noTray) throw Error('unavailable')
      return Object.assign(tray, { setToolTip: empty, displayBalloon: empty, setContextMenu: menu => { tray.menu = menu } })
    }
  }
  const electron = {
    app, Tray, ipcMain: new EventEmitter(), BrowserWindow: class { constructor() { return win } },
    screen: Object.assign(new EventEmitter(), { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) }),
    shell: { writeShortcutLink: (file, _action, options) => { files.set(file, options); return true } },
    nativeImage: { createFromBitmap: empty }, Menu: { setApplicationMenu: empty, buildFromTemplate: items => items },
  }
  electron.screen.getDisplayNearestPoint = electron.screen.getPrimaryDisplay
  const fs = {
    readFileSync: () => 'https://test.example', writeFileSync: (file, value) => files.set(file, value),
    existsSync: file => files.has(file), unlinkSync: file => files.delete(file),
  }
  vm.runInNewContext(readFileSync(path.join(__dirname, 'main.cjs'), 'utf8'), {
    require: name => name === 'electron' ? electron : name === 'node:fs' ? fs : require(name),
    process: { platform: 'win32', argv: ['--background'], execPath: 'electron.exe' },
    __dirname: '/app/build', __filename: '/app/build/main.cjs', URL, Buffer, placement,
    setInterval: empty, fetch: () => new Promise(empty), release: { target: 'win32-x64' }, AbortSignal,
  })
  await Promise.resolve()
  return { win, app, tray, files }
}

test('后台启动、托盘唤起、关闭隐藏和显式退出', async () => {
  const { win, tray, app } = await desktop()
  assert.ok(!win.visible && win.skipTaskbar)
  tray.emit('click')
  assert.equal(win.visible, true)
  let prevented = 0
  const close = () => win.emit('close', { preventDefault: () => prevented++ })
  close()
  assert.equal(win.visible, false)
  app.emit('second-instance')
  assert.equal(win.visible, true)
  tray.menu.find(i => i.label === '退出灵动岛').click()
  close()
  assert.equal(prevented, 1)
})

test('托盘开关设置后台启动参数并保留拒绝自启的偏好', async () => {
  const { tray, files } = await desktop()
  const toggle = tray.menu.find(i => i.type === 'checkbox')
  toggle.click({ checked: true })
  const shortcut = [...files.keys()].find(file => file.endsWith('.lnk'))
  assert.match(files.get(shortcut).args, /--background$/)
  toggle.click({ checked: false })
  assert.equal(files.has(shortcut), false)
  assert.ok([...files.keys()].some(file => file.endsWith('startup-off')))
})

test('没有托盘时仍可从任务栏恢复', async () => {
  const { win } = await desktop(true)
  assert.equal(win.skipTaskbar, false)
  assert.equal(win.visible, true)
  win.emit('close', { preventDefault() {} })
  assert.equal(win.minimized, true)
})
