// release is embedded by build.mjs. Never expose Node or a general IPC channel to the platform.
const { app, BrowserWindow, screen, ipcMain, Menu, Tray, nativeImage, shell, dialog } = require('electron')
const { readFileSync, writeFileSync, existsSync, unlinkSync } = require('node:fs')
const path = require('node:path')
const origin = new URL(readFileSync(path.join(__dirname, 'origin'), 'utf8').trim()).origin
if (!/^https?:\/\//.test(origin)) throw Error('Invalid platform')
app.setName('SMBot')
if (process.platform === 'win32') app.setAppUserModelId?.('SMBot')
app.setPath('userData', path.join(path.dirname(__dirname), 'profile'))
if (!app.requestSingleInstanceLock()) app.quit()
else app.whenReady().then(() => {
  const preload = path.join(__dirname, 'preload.cjs')
  writeFileSync(preload, `
    const { contextBridge, ipcRenderer } = require('electron')
    contextBridge.exposeInMainWorld('smbotIsland', {
      resize: (open, animate) => ipcRenderer.send('island', open === true ? 'expand' : 'fold', animate === true),
      assistants: section => ipcRenderer.invoke('island-assistants', section),
      update: action => ipcRenderer.send('island-update', action),
      onUpdate: callback => {
        const listener = (_, state, view) => callback(state, view)
        ipcRenderer.on('island-update', listener)
        ipcRenderer.send('island-update', 'state')
        return () => ipcRenderer.removeListener('island-update', listener)
      },
      onExport: callback => {
        const listener = (_, state) => callback(state)
        ipcRenderer.on('island-export', listener)
        return () => ipcRenderer.removeListener('island-export', listener)
      },
      onDock: callback => {
        const listener = (_, edges) => callback(edges)
        ipcRenderer.on('island-dock', listener)
        ipcRenderer.send('island', 'dock')
        return () => ipcRenderer.removeListener('island-dock', listener)
      },
      hide: () => ipcRenderer.send('island', 'hide'),
      quit: () => ipcRenderer.send('island', 'hide'),
      drag: (phase, x, y) => ipcRenderer.send('island', phase, x, y),
      resizeStart: (edge, x, y) => ipcRenderer.send('island', 'resize-' + edge, x, y),
      onExpand: callback => {
        const listener = () => callback()
        ipcRenderer.on('expand', listener)
        return () => ipcRenderer.removeListener('expand', listener)
      }
    })
  `)
  const win = new BrowserWindow({
    title: 'SMBot', show: false, frame: false, thickFrame: false, transparent: true, hasShadow: false, backgroundColor: '#00000000', alwaysOnTop: true, resizable: false,
    webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  })
  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([
    { label: '灵动岛', submenu: [{ role: 'quit' }] },
    { role: 'editMenu' },
  ]) : null)
  win.on('page-title-updated', event => event.preventDefault())
  const page = win.webContents
  page.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    if (!tray && input.control && input.key.toLowerCase() === 'q') app.quit()
    if (input.key === 'Escape' && !page.getURL().startsWith(origin + '/')) hide()
  })
  page.session.on?.('will-download', (_event, item, source) => {
    if (source !== page || !item.getURL().startsWith('blob:' + origin + '/') || !item.getFilename().endsWith('.json')) return
    item.once('done', (_e, state) => {
      if (!win.isDestroyed()) page.send('island-export', state)
    })
  })
  page.setWindowOpenHandler(() => ({ action: 'deny' }))
  page.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  for (const event of ['will-navigate', 'will-redirect']) {
    page.on(event, (e, url) => { if (new URL(url).origin !== origin) e.preventDefault() })
  }
  const windows = process.platform === 'win32'
  const profile = app.getPath('userData')
  const positionFile = path.join(profile, 'position.json')
  const startupOff = path.join(path.dirname(__dirname), 'startup-off')
  const startupLink = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'SMBot.lnk')
  let anchor, size, drag, tray
  let expanded = true
  let quitting = false
  try {
    const saved = JSON.parse(readFileSync(positionFile, 'utf8'))
    if (Number.isSafeInteger(saved.x) && Number.isSafeInteger(saved.y) && Math.abs(saved.x) <= 1_000_000 && Math.abs(saved.y) <= 1_000_000) {
      anchor = { x: saved.x, y: saved.y }
      size = saved.size
    }
  } catch { /* first launch */ }

  let dock = ''
  let regionKey
  function applyBounds(bounds, area) {
    const { edges } = placement.snap(area, bounds, 0)
    win.setBounds(bounds)
    if (edges !== dock) {
      dock = edges
      page.send('island-dock', edges)
    }
    const key = [bounds.width, bounds.height, edges].join(':')
    if (windows && key !== regionKey && win.setShape) {
      try {
        win.setShape(placement.shape(bounds.width, bounds.height, edges))
        regionKey = key
      } catch { /* CSS clipping remains available on older Windows builds. */ }
    }
  }
  let frame
  function stopMotion() {
    if (frame !== undefined) clearTimeout(frame)
    frame = undefined
  }
  function position(open, animate = false) {
    stopMotion()
    drag = undefined
    expanded = open
    const display = anchor ? screen.getDisplayNearestPoint(anchor) : screen.getPrimaryDisplay()
    const next = placement(display.workArea, anchor, open, size)
    anchor = next.anchor
    if (!animate || !win.isVisible()) return applyBounds(next.bounds, display.workArea)
    const from = win.getBounds()
    const duration = open ? 390 : 330
    let last = performance.now()
    let elapsed = 0
    function tick() {
      // Native window resizing can block during the first paint. Never skip the whole transition.
      const now = performance.now()
      elapsed += Math.min(now - last, 24)
      last = now
      applyBounds(placement.spring(display.workArea, from, next.bounds, elapsed / duration), display.workArea)
      frame = elapsed < duration ? setTimeout(tick, Math.max(1, 16 - (performance.now() - now))) : undefined
    }
    frame = setTimeout(tick, 16)
  }
  function savePosition() {
    try { writeFileSync(positionFile, JSON.stringify({ ...anchor, size })) } catch { /* keep the in-memory position */ }
  }
  function restore() {
    if (win.isMinimized()) win.restore()
    position(true)
    page.send('expand')
    win.show()
    win.focus()
  }
  function hide() {
    if (!tray) return win.minimize()
    win.hide()
    const hint = path.join(profile, 'tray-hint')
    if (windows && !existsSync(hint)) {
      tray.displayBalloon({ title: '灵动岛仍在运行', content: '点击任务栏右侧托盘图标即可恢复。彻底退出后，在开始菜单搜索“SMBot”。' })
      try { writeFileSync(hint, '') } catch { /* optional hint */ }
    }
  }
  function startup(enable) {
    if (enable) {
      const installed = updater.pending()
      const entry = installed?.args[0] ?? __filename
      if (!shell.writeShortcutLink(startupLink, 'create', {
        target: installed?.execPath ?? process.execPath, args: '"' + entry + '" --background', cwd: path.dirname(entry),
      })) throw Error('Startup shortcut unavailable')
      if (existsSync(startupOff)) unlinkSync(startupOff)
    } else {
      writeFileSync(startupOff, '')
      if (existsSync(startupLink)) unlinkSync(startupLink)
    }
  }
  // A high-contrast capsule with a five-bar waveform, drawn in BGRA.
  function trayImage() {
    const pixels = Buffer.alloc(32 * 32 * 4)
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
      const distance = Math.hypot(Math.max(0, Math.abs(x - 15.5) - 5), y - 15.5)
      const bar = [3, 6, 8, 5, 3].some((h, i) => Math.abs(x - 7.5 - 4 * i) < 1 && Math.abs(y - 15.5) < h)
      const value = bar || distance > 9 ? 255 : 12
      pixels.set([value, value, value, distance > 10.5 ? 0 : 255], (32 * y + x) * 4)
    }
    const icon = nativeImage.createFromBitmap(pixels, { width: 32, height: 32 })
    return process.platform === 'darwin' ? icon.resize({ width: 18 }) : icon
  }
  let busy = false
  const updater = createUpdater({ release, profile, origin, publish: state => {
    if (!quitting) page.send('island-update', state)
    if (tray && state.phase === 'ready' && windows) {
      try { tray.displayBalloon({ title: 'SMBot 更新已就绪', content: '打开“检查更新”，选择何时重启。' }) } catch { /* menu still shows readiness */ }
    }
  } })
  const trusted = event => event.senderFrame === page.mainFrame && page.getURL().startsWith(origin + '/')
  function showUpdate(view) {
    if (view === 'check') void updater.check()
    if (!page.getURL().startsWith(origin + '/')) {
      void dialog.showMessageBox({ title: 'SMBot', message: 'SMBot v1.0.' + release.version,
        detail: view === 'about' ? release.notes : '平台页面暂时不可用，请检查网络后重试。' })
      return
    }
    restore()
    page.send('island-update', updater.state(), view)
  }
  ipcMain.on('island-update', (event, action) => {
    if (!trusted(event)) return
    if (action === 'busy' || action === 'idle') busy = action === 'busy'
    if (action === 'state') page.send('island-update', updater.state())
    if (action === 'check') void updater.check()
    if (action === 'restart' && !busy) updater.restart(app)
  })
  try {
    tray = new Tray(trayImage())
    tray.setToolTip('SMBot · 灵动岛')
    tray.on('click', restore)
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开灵动岛', click: restore },
      { label: '回到屏幕顶部', click: () => { anchor = undefined; restore(); savePosition() } },
      ...(windows ? [{
        label: '登录 Windows 后后台启动', type: 'checkbox', checked: existsSync(startupLink),
        click: item => {
          try { startup(item.checked) }
          catch { item.checked = !item.checked; tray.displayBalloon({ title: '灵动岛', content: '无法修改启动项，请检查启动文件夹权限。' }) }
        },
      }] : []),
      { type: 'separator' },
      { label: '检查更新', click: () => showUpdate('check') },
      { label: '关于 SMBot  ·  v1.0.' + release.version, click: () => showUpdate('about') },
      { type: 'separator' },
      { label: windows ? '退出灵动岛（可从开始菜单重开）' : process.platform === 'darwin' ? '退出灵动岛（⌘ 空格搜索 SMBot 重开）' : '退出灵动岛', click: () => app.quit() },
    ]))
    if (windows) {
      win.setSkipTaskbar(true)
      win.on('minimize', () => win.hide())
    }
  } catch {
    tray?.destroy()
    tray = undefined
    win.setSkipTaskbar(false)
  }
  app.on('before-quit', () => { quitting = true })
  win.on('closed', stopMotion)
  win.on('close', event => {
    if (!quitting) { event.preventDefault(); hide() }
  })
  app.on('activate', restore)
  app.on('second-instance', restore)
  for (const name of ['display-removed', 'display-metrics-changed']) {
    screen.on(name, () => { regionKey = undefined; drag = undefined; position(expanded) })
  }
  ipcMain.handle('island-assistants', async (event, section) => {
    if (!trusted(event)) return false
    if (!['', '#new', '#computers'].includes(section)) return false
    try {
      await shell.openExternal(origin + '/assistants' + section)
      return true
    } catch { return false }
  })
  ipcMain.on('island', (event, action, x, y) => {
    if (!trusted(event)) return
    if (action === 'dock') return page.send('island-dock', dock)
    if (action === 'hide' || action === 'quit') return hide()
    if (action === 'expand' || action === 'fold') return position(action === 'expand', x === true)
    if (![x, y].every(v => Number.isSafeInteger(v) && Math.abs(v) <= 1_000_000)) return
    const edge = expanded && typeof action === 'string' && /^resize-(n|s|e|w|ne|nw|se|sw)$/.test(action) && action.slice(7)
    if (action === 'start' || edge) {
      drag = { x, y, edge, bounds: frame === undefined ? win.getBounds() : null, area: screen.getDisplayNearestPoint(anchor).workArea }
      return
    }
    if (!drag) return
    if (action === 'move' && !drag.bounds) {
      const gesture = drag
      position(expanded)
      drag = { ...gesture, bounds: win.getBounds() }
    }
    if (action === 'move' && drag.edge) {
      const next = placement.resize(drag.area, drag.bounds, drag.edge, x - drag.x, y - drag.y)
      drag.moved = true
      applyBounds(next, drag.area)
      size = { width: next.width, height: next.height }
      anchor = { x: next.x + Math.round((next.width - Math.min(232, next.width)) / 2), y: next.y }
      return
    }
    if (action === 'move') {
      const area = screen.getDisplayNearestPoint({ x, y }).workArea
      const b = drag.bounds
      const left = Math.max(area.x, Math.min(area.x + area.width - b.width, b.x + x - drag.x))
      const top = Math.max(area.y, Math.min(area.y + area.height - b.height, b.y + y - drag.y))
      const width = Math.min(b.width, area.width)
      const height = Math.min(b.height, area.height)
      drag.moved = true
      const sameDisplay = area.x === drag.area.x && area.y === drag.area.y
      const next = placement.snap(area, { x: left, y: top, width, height }, 20, sameDisplay ? dock : '')
      drag.area = area
      applyBounds(next.bounds, area)
      anchor = next.anchor
    }
    if (action === 'end' && drag.moved) {
      if (drag.edge) anchor = placement.snap(drag.area, win.getBounds(), 0).anchor
      savePosition()
    }
    if (action === 'end') drag = undefined
  })
  position(true)
  win.once('ready-to-show', () => {
    if (!tray || !process.argv.includes('--background')) win.show()
  })
  async function load() {
    try { await win.loadURL(origin + '/digital-employee') }
    catch { if (!win.isDestroyed()) setTimeout(load, 10000) }
  }
  load()
  void updater.check()
  setInterval(() => void updater.check(), 3600000)
})
app.on('window-all-closed', () => app.quit())
