# EA 版本问题反馈表 — 读写指南

> 记录 EA 用户群「版本问题反馈」OneBox 在线表格的访问方法，供 服务经理智能团队 / agent 复用。
> 验证日期：2026-10-20（当日全流程实测通过）。
> 注：TS 主线 `/autofix`（自动修复）已随 ACP-only 升级下线；本文口径当前服务于 Python 回退版与人工/Agent 复用。

## 表格信息

| 项 | 值 |
|------|------|
| 文件名 | `EA版本问题反馈.xlsx` |
| 分享链接 | https://onebox.huawei.com/v/eda962f0e44c9f3812d1347dd683f50b?type=1 |
| 托管 | 华为 OneBox（WeLink 云空间），WPS 在线表格引擎渲染 |
| 内部文件 ID | `22216554_1`（weboffice 会话 URL 中可见） |
| 权限 | 需要 W3 SSO 登录态；分享链接打开后 302 跳 IDaaS 登录 |

## 表结构（两个 sheet）

### sheet 1：`24版本之后-问题收集`（12 列）

```
列 A 模块 | B 分类 | C 问题描述 | D 问题截图 | E 版本 | F 提交时间
列 G 提交人（姓名+工号） | H 责任人 | I 进展 | J 状态 | K 过程进展
列 L 服务经理Bot分析结果   ← 服务经理智能团队 自动分析的目标写入列
```

- 数据行：约 17~58 行为有效反馈，第 12 列（L）当前全部为空

### sheet 2：`23版本之前-问题收集`（15 列，2026-07 以来的历史反馈）

```
列 A 序号 | B 模块 | C 分类 | D 问题描述 | E 问题截图 | F 版本 | G 提交时间
列 H 提交人 | I 责任人 | J 进展 | K 状态 | L 过程进展 | M~O 空
```

- 127 行有效数据，状态多为 `close`；注意与 sheet 1 **列偏移 +1**（A 列是序号）
- 后续新增行会追加在数据区之后，写前务必重新读 UsedRange

## 访问方法：Edge CDP + WPS OpenApi（已验证 ✅）

> onebox-cli 无法读写**在线协作表格**（只支持云空间文件上传下载），
> 在线表格的读写必须走浏览器内 WPS API。前提：Edge 已登录 OneBox SSO。

### 前置：后台无窗口浏览器（推荐，不打扰用户）

`auto_fix.ps1` 默认自动拉起 **headless Chrome**，用独立持久化 profile `D:\EAbot\.chrome-cdp`
保存 OneBox 登录态，全程无窗口、不弹窗：

```powershell
# 脚本自动执行（等价命令）：
chrome.exe --headless=new --remote-debugging-port=9222 `
  --user-data-dir=D:\EAbot\.chrome-cdp --no-first-run --no-default-browser-check `
  --disable-gpu --disable-renderer-backgrounding --disable-background-timer-throttling `
  "https://onebox.huawei.com/v/eda962f0e44c9f3812d1347dd683f50b?type=1"
```

**唯一需要人工的一步**：首次使用或登录态过期时执行一次 `/autofix --login`
（或 `.\auto_fix.ps1 -LoginOnly`），会开一个窗口让用户扫码；登录后关掉即可，
之后登录态复用，自动化全程后台无窗口运行。

> 实测（Chrome 145）：`--headless=new` 下 `Runtime.executionContextCreated` 能正常枚举跨域
> iframe 的 default context，`Runtime.evaluate` 在其中执行 WPS API 完全可用，读写均正常。

### ⚠️ 截图导出必须满足两个条件（实测踩坑）

`Range.ToImageDataURL()` 依赖页面真实绘制，条件不满足时会静默返回**近全白的空位图**
（约 43 种颜色、非白像素 <3%、体积 5-10KB），肉眼看起来像破图占位符：

1. **页面必须是 visible**
   浏览器把 tab 判为 hidden 时（窗口最小化 / 被完全遮挡 / 后台标签页）会停止绘制。
   脚本导出前先 `Page.bringToFront`，并轮询 `document.visibilityState` 直到 `visible`。
   验证方法：在该 tab 里执行 `document.visibilityState`，`hidden` 就一定会导空白。

2. **DPR 必须是 2**
   headless 默认 `devicePixelRatio=1`，导出分辨率只有有窗口模式的一半（239px vs 478px）。
   启动参数必须带 `--force-device-scale-factor=2`。

正常截图的特征（可作为导出成功的判据）：

| 指标 | 真实截图 | 空位图 |
|------|---------|--------|
| 尺寸 | 478×N | 478×N（尺寸正常，具有迷惑性）|
| 体积 | 70-180KB | 5-10KB |
| 颜色数 | 数千~上万 | ~43 |
| 非白像素 | >90% | <3% |

`export_sheet_images.ps1` 已内置 `Test-ImageHasContent` 采样校验，判定为空位图会重试 3 次，
仍失败则**不写入清单、不交给模型**，避免模型基于空白图得出错误结论。

### 手动方式：带调试端口重启 Edge（会关闭现有标签页）

```powershell
taskkill /IM msedge.exe            # 先优雅关闭（session 可恢复）
taskkill /F /IM msedge.exe         # 再清后台进程（--no-startup-window 的也会锁 cookie/配置）
Start-Process "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" `
  -ArgumentList "--restore-last-session","--remote-debugging-port=9222","--profile-directory=Default"
# 验证：
Invoke-WebRequest http://127.0.0.1:9222/json/version
```

### 第 1 步：找到表格页与执行上下文

```powershell
# 找到目标 tab id
(Invoke-WebRequest http://127.0.0.1:9222/json/list).Content | ConvertFrom-Json |
  Where-Object { $_.url -match 'eda962f0' }   # 取 .id
```

页面结构：onebox 外层页 → `iframe#doconline_index` → `iframe#office-iframe`（clouddrive-sia.huawei.com）。

office-iframe 是跨域 iframe，但与主页面**同进程**（无独立 OOPIF CDP target），
无法直接对它建 ws 连接，须用主 tab 连接 + 指定 contextId 执行 JS。定位方法：

1. `Page.getFrameTree` 遍历 frame 树，取 URL 匹配 `clouddrive-sia\.huawei\.com` 的 frame
2. `Runtime.enable`，从 `Runtime.executionContextCreated` 事件里收集 context
3. 取 `origin == "https://clouddrive-sia.huawei.com"` 且 `auxData.type == "default"` 的 contextId
4. 后续所有 JS 都通过 `Runtime.evaluate {contextId, awaitPromise:true, returnByValue:true}` 执行

> ⚠️ 坑 1：不能用 `Page.createIsolatedWorld` —— 隔离世界是空 JS 环境，
> 拿不到页面的 `window.WPSOpenApi`。
>
> ⚠️ 坑 2：脚本文件必须带 UTF-8 BOM，否则 PowerShell 5.1 按 ANSI 解析中文注释/字符串直接语法报错。

参考实现见 `scripts/read_feedback_sheet.ps1`（本仓库，实测可跑通）。

### 第 2 步：读表格（WPS EtApplication）

关键点：**WPS API 所有属性/方法调用都是异步代理，每一层都要 await**，
且返回的是代理对象，须用 `String()/Number()` 显式取值后再 JSON.stringify。

```js
// 在 clouddrive-sia contextId 里执行（awaitPromise: true）
(async () => {
  const app = window.WPSOpenApi.EtApplication();      // 工厂函数，调用后才返回 app 对象
  await window.WPSOpenApi.documentReadyPromise;       // 等文档就绪

  const sh  = await app.ActiveSheet;                  // 每个 await 拆一层
  const ur  = await sh.UsedRange;
  const rows = Number(await ur.Rows.Count);
  const cols = Number(await ur.Columns.Count);

  const out = [];
  for (let r = 1; r <= rows; r++) {
    const row = [];
    for (let c = 1; c <= cols; c++) {
      row.push(String(await (await ur.Cells.Item(r, c)).Text));  // Text 显示值；Formula 取公式
    }
    out.push(row);
  }
  return JSON.stringify(out);
})()
```

### 第 3 步：写表格

```js
(async () => {
  const app = window.WPSOpenApi.EtApplication();
  const sh  = await app.ActiveSheet;
  const rng = await sh.Range('L59');      // 单格或区域，如 'L59:L60'
  rng.Formula = '写入内容';                // ⚠️ 只有 Formula 可赋值（Value2/SetValue 均无效）
  await new Promise(r => setTimeout(r, 1200));        // 等协同同步
  const check = String(await (await sh.Range('L59')).Text);  // 读回校验
  return check;
})()
```

- 写入后协同引擎自动保存（页面显示保存状态），无需显式 save
- 清除误写：`await rng.ClearContents()`
- 撤销：WPS 协同无程序化 undo，**只能 ClearContents 恢复空白**；覆盖已有内容无法自动回滚

### 安全写入守则（防弄乱已有内容）

1. **只写空白格**：写前先 `String(await rng.Text)` 确认目标格为空；非空即跳过并报告
2. **限定列范围**：只写 L 列（服务经理Bot分析结果），行号 ≤ 当前 UsedRange 行数 + 少量余量
3. **写前快照**：把目标行整行原始值先读出来留存（日志/文件），便于人工核对
4. **写后读回校验**：`Text` 读回与预期一致才算成功
5. **禁止**：`Delete`/`Insert` 行列、合并单元格、改表头（第 1 行）、动已有数据列

## 排错

| 现象 | 处理 |
|------|------|
| 页面显示「与服务器连接断开/重连中」 | 等 5-10 秒重试；写操作在校验读回为空时不要重复写，防协同冲突产生重复内容 |
| `Sheets is not iterable` | Sheets 是集合不是数组，用 `app.Sheets.Count` + `app.Sheets.Item(i)` |
| 赋值后读回为空 | 用 `rng.Formula = value` 而不是 `Value2`；且赋值与读回之间留 ≥1s |
| 找不到 clouddrive-sia context | 表格页未加载完，先在 Edge 里确认该 tab 已完整打开编辑器（3 个 canvas） |
| 9222 端口连不上 | Edge 未带调试端口启动，按前置步骤重启（先征得用户同意） |
| 换了新表格 | 链接变了只需改 tab 匹配的正则；结构变了需重新核对列号 |
| 中文参数传 JS 后变 mojibake（如 `23çæ¬...`） | sheet 名等中文字符串入 JS 前必须转 `\uXXXX` 转义（脚本已内置 `ConvertTo-JsUnicode`） |

## 读指定 sheet

```powershell
.\scripts\read_feedback_sheet.ps1                                    # 读活动 sheet → CSV 输出
.\scripts\read_feedback_sheet.ps1 -SheetName 23版本之前-问题收集      # 指定 sheet（中文参数可直传）
.\scripts\read_feedback_sheet.ps1 -OutCsv result.csv                 # 结果存 CSV 文件
```

> 注意两 sheet 列结构不同（sheet 2 前面多一列序号），按 sheet 名区分处理逻辑。
