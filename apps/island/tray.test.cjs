const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const createUpdater = require('./updater.cjs')
const placement = require('./placement.cjs')

// Run the desktop entry against synthetic Windows events, without touching the real startup folder.
async function desktop(noTray = false, installed) {
  const app = new EventEmitter()
  const files = new Map()
  const win = new EventEmitter()
  const tray = new EventEmitter()
  const empty = () => {}
  const page = Object.assign(new EventEmitter(), {
    getURL: () => 'https://test.example/digital-employee', session: { setPermissionRequestHandler: empty }, setWindowOpenHandler: empty, send: (channel, _state, view) => { if (channel === 'island-update') win.view = view },
  })
  Object.assign(win, {
    isVisible: () => win.visible, getBounds: () => win.bounds, setBounds: b => { win.bounds = b },
    setShape: rects => { win.shape = rects }, webContents: page, setSkipTaskbar: value => { win.skipTaskbar = value },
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
    app, Tray, ipcMain: Object.assign(new EventEmitter(), { handle(name, fn) { this[name] = fn } }), BrowserWindow: class { constructor() { return win } },
    screen: Object.assign(new EventEmitter(), { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) }),
    shell: { openExternal: async url => { win.external = url }, writeShortcutLink: (file, _action, options) => { files.set(file, options); return true } },
    nativeImage: { createFromBitmap: empty }, Menu: { setApplicationMenu: empty, buildFromTemplate: items => items },
  }
  electron.screen.getDisplayNearestPoint = electron.screen.getPrimaryDisplay
  const fs = {
    readFileSync: () => 'https://test.example', writeFileSync: (file, value) => files.set(file, value),
    existsSync: file => files.has(file), unlinkSync: file => files.delete(file),
  }
  let now = 0
  const timers = new Set()
  const tick = ms => {
    now += ms
    for (const fn of [...timers]) { timers.delete(fn); fn() }
  }
  vm.runInNewContext(readFileSync(path.join(__dirname, 'main.cjs'), 'utf8'), {
    require: name => name === 'electron' ? electron : name === 'node:fs' ? fs : require(name),
    process: { platform: 'win32', argv: ['--background'], execPath: 'electron.exe' },
    __dirname: '/app/build', __filename: '/app/build/main.cjs', URL, Buffer, placement,
    createUpdater: options => ({
      ...createUpdater({ ...options, request: () => new Promise(empty) }),
      pending: () => installed,
    }),
    performance: { now: () => now }, setTimeout: fn => { timers.add(fn); return fn }, clearTimeout: fn => timers.delete(fn),
    setInterval: empty, fetch: () => new Promise(empty), release: { target: 'win32-x64', version: 6 }, AbortSignal,
  })
  await Promise.resolve()
  return { win, app, tray, files, tick, assistants: electron.ipcMain['island-assistants'], send: (...args) => electron.ipcMain.emit('island', {}, ...args) }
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
  tray.menu.find(i => i.label?.startsWith('退出灵动岛')).click()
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

test('慢帧不跳过收起，反向展开、托盘恢复及关闭动态效果均取消旧动画', async () => {
  const { win, tray, send, tick } = await desktop()
  tray.emit('click')
  const card = win.getBounds()
  send('fold', true)
  tick(500)
  assert.ok(win.bounds.height < card.height && win.bounds.height > 600)
  for (let i = 0; i < 6; i++) tick(16)
  const mid = win.bounds.height
  send('expand', true)
  tick(16)
  assert.ok(win.bounds.height > mid && win.bounds.height < card.height)
  for (let i = 0; i < 30; i++) tick(16)
  assert.deepEqual(win.bounds, card)
  send('fold', true)
  tick(16)
  tray.emit('click')
  tick(500)
  assert.deepEqual(win.bounds, card)
  send('fold', false)
  assert.equal(win.bounds.height, 48)
})

test('只允许平台主帧打开固定的助手管理地址', async () => {
  const { win, assistants } = await desktop()
  assert.equal(await assistants({}, ''), true)
  assert.equal(win.external, 'https://test.example/assistants')
  assert.equal(await assistants({}, 'https://other.test'), false)
  assert.equal(await assistants({senderFrame:{}}, '#new'), false)
})
test('拖动卡片到右边再收起，保留右侧吸附与原生裁切', async () => {
  const { win, send } = await desktop()
  send('start', 500, 0)
  send('move', 906, 80)
  send('end', 0, 0)
  assert.equal(win.bounds.x + win.bounds.width, 1280)
  send('fold', false)
  assert.equal(win.bounds.x, 1048)
  assert.equal(win.shape[0].width + win.shape[0].x, 232)
})

test('托盘打开和回到屏幕顶部从已吸附的胶囊恢复原尺寸', async () => {
  const { win, tray, send } = await desktop()
  const menu = label => tray.menu.find(item => item.label === label).click()
  menu('打开灵动岛')
  const card = win.getBounds()
  send('fold', false)
  send('start', 600, 20)
  send('move', 25, 700)
  send('end', 0, 0)
  assert.equal(win.bounds.x, 0)
  send('hide')
  assert.equal(win.visible, false)
  menu('回到屏幕顶部')
  assert.equal(win.visible, true)
  assert.deepEqual(win.bounds, card)
})

test('Windows 托盘检查更新和关于入口打开对应面板', async () => {
  const { win, tray } = await desktop()
  tray.menu.find(i => i.label === '检查更新').click()
  assert.equal(win.visible, true)
  assert.equal(win.view, 'check')
  tray.menu.find(i => i.label === '关于 SMBot  ·  v1.0.6').click()
  assert.equal(win.view, 'about')
})

test('重启前再次启用开机启动时指向已安装的新版', async () => {
  const { tray, files } = await desktop(false, { execPath: '/new/SMBot.exe', args: ['/new/main.cjs'] })
  tray.menu.find(i => i.type === 'checkbox').click({ checked: true })
  const shortcut = [...files.values()].find(value => value?.target)
  assert.equal(shortcut.target, '/new/SMBot.exe')
  assert.equal(shortcut.args, '"/new/main.cjs" --background')
})

test('卡片和胶囊在拖动中吸附四边，临界抖动不脱离，拖远后自由移动', async () => {
  for (const open of [true, false]) {
    for (const side of ['l', 'r', 't', 'b', 'rb', 'lt']) {
      const { win, send } = await desktop()
      if (!open) send('fold', false)
      const { x, y, width, height } = win.bounds
      const right = 1280 - width, bottom = 800 - height
      const point = d => ({
        x: side.includes('l') ? d : side.includes('r') ? right - d : right / 2,
        y: side.includes('t') ? d : side.includes('b') ? bottom - d : bottom / 2,
      })
      const move = d => send('move', point(d).x - x, point(d).y - y)
      send('start', 0, 0)
      move(18)
      assert.deepEqual({ ...win.bounds }, { ...point(0), width, height })
      move(25)
      assert.deepEqual({ ...win.bounds }, { ...point(0), width, height })
      move(34)
      assert.deepEqual({ ...win.bounds }, { ...point(34), width, height })
      move(18)
      send('end', 0, 0)
      send(open ? 'fold' : 'expand', false)
      const b = win.bounds
      if (side.includes('l')) assert.equal(b.x, 0)
      if (side.includes('r')) assert.equal(b.x + b.width, 1280)
      if (side.includes('t')) assert.equal(b.y, 0)
      if (side.includes('b')) assert.equal(b.y + b.height, 800)
    }
  }
})
