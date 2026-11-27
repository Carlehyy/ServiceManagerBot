#requires -Version 5.1
<#
.SYNOPSIS
  EA 版本问题反馈表自动修复编排器（主流程·顺序批处理）。
  挨个处理"状态待处理+L列空"的问题：bug→修复链(改码→MR→回写)，consult/external/insufficient→跳过修复只回写结论。
  每条完成立即输出一行 JSON 进度（@@PROGRESS@@ 协议），供 服务经理Bot 实时转群消息。
  触发：服务经理Bot /autofix 命令（earobot.py 后台调用），也可手动跑。
.EXAMPLE
  .\auto_fix.ps1                     # 顺序处理全部待处理问题（逐条汇报）
  .\auto_fix.ps1 -MaxItems 5         # 单轮最多 5 条（默认 0=不限）
  .\auto_fix.ps1 -Row 26             # 只处理指定行（调试用）
  .\auto_fix.ps1 -WhatIf             # 只分诊不修复不回写（干跑）
.NOTES
  退出码：0=本轮完成（含部分条目失败）；1=前置失败或中途中止。
  浏览器：默认后台无窗口（headless，不弹窗），用持久化 profile 复用登录态；
          检测到登录态失效时直接回群提示人工登录一次。
  前置条件：源码仓干净且停在目标基线分支。
#>
param(
    [int]$MaxItems = 0,                    # 单轮上限（0=不限，挨个跑到清空）
    [int]$Row = 0,                         # 指定 sheet1 行号（0=顺序自动，调试用）
    [switch]$WhatIf,                       # 只分诊不修复不回写
    [string]$SheetUrl = 'eda962f0',        # 表格链接关键字
    [string]$SheetLink = 'https://onebox.huawei.com/v/eda962f0e44c9f3812d1347dd683f50b?type=1',
    [string]$Model = 'maas-DeepSeek-V4-Flash-volcengine-codeagent',
    [string]$RepoDir = 'D:\CodeAgentCLI',  # CodeAgentCLI 源码仓
    [string]$Codeagent = 'codeagent',      # codeagent 可执行文件（earobot 传绝对路径）
    [string]$CaCert = '',                  # NODE_EXTRA_CA_CERTS（可选）
    [string]$LogDir = "$env:TEMP\ea_autofix",
    [int]$CdpPort = 9222,                  # 浏览器调试端口
    [string]$BrowserProfile = '',          # 持久化 profile（默认 <脚本上级>\.chrome-cdp）
    [switch]$Visible,                      # 强制有窗口（调试用；默认无窗口后台运行）
    [switch]$NoBrowserLaunch,              # 不自动拉起浏览器（要求 9222 已就绪）
    [switch]$LoginOnly,                    # 只打开窗口做一次 OneBox 登录，不跑修复
    [switch]$NoMR,                         # 测试用：只本地提交到 fix 分支，不 push、不提 MR
    [switch]$NoWrite                       # 测试用：不回写 L 列
)

$ErrorActionPreference = 'Continue'   # 单条失败不中断整轮
$script:ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$runId = Get-Date -Format 'yyyyMMdd_HHmmss'
$runLog = Join-Path $LogDir "run_$runId.log"

# earobot 按 UTF-8 逐行读本脚本 stdout；PowerShell 5.1 默认按控制台代码页输出，
# cp936 环境下中文进度消息会变乱码，必须显式固定为无 BOM 的 UTF-8。
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$OutputEncoding = New-Object Text.UTF8Encoding $false

function Log([string]$msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $msg
    Write-Host $line
    Add-Content -Path $runLog -Value $line -Encoding UTF8
}

# 逐条进度协议：每条完成输出一行 @@PROGRESS@@{json}（stdout），
# earobot.py 按行读取、实时把 msg 转发到群。Write-Output 会进管道，Log 只进日志文件。
function Emit-Progress([hashtable]$p) {
    $p.run = $runId
    $p.ts = (Get-Date -Format 'HH:mm:ss')
    Write-Output ("@@PROGRESS@@{0}" -f ($p | ConvertTo-Json -Compress))
}

# 统一失败出口：必须走 Emit-Progress，否则群里收不到任何反馈（只有控制台日志）
function Fail-And-Exit([string]$msg) {
    Log "FAIL: $msg"
    Emit-Progress @{ stage = 'fail'; msg = "⚠️ 自动修复未执行：$msg" }
    exit 1
}

# ════════════ 环节 0：健康检查门 ════════════
Log "═══ EA 自动修复启动 run=$runId max=$MaxItems row=$Row whatif=$WhatIf repo=$RepoDir ═══"
$baseUrl = "http://127.0.0.1:$CdpPort"

if (-not $BrowserProfile) { $BrowserProfile = Join-Path (Split-Path -Parent $script:ScriptRoot) '.chrome-cdp' }

# 浏览器走后台无窗口模式：不弹窗，用户不受打扰。持久化 profile 复用 OneBox 登录态。
function Find-Browser {
    $cands = @(
        "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
        "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
        "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
        "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
        "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
    )
    foreach ($c in $cands) { if (Test-Path $c) { return $c } }
    return ''
}

function Test-CdpUp {
    try { $null = Invoke-RestMethod "$baseUrl/json/version" -TimeoutSec 3; return $true } catch { return $false }
}

# 拉起无窗口浏览器；已在该端口运行时直接复用
function Start-HeadlessBrowser {
    if (Test-CdpUp) { Log "浏览器已在 $CdpPort 端口运行，直接复用"; return 'OK' }
    if ($NoBrowserLaunch) { return "浏览器调试端口 $CdpPort 未开（已指定 -NoBrowserLaunch）" }
    $exe = Find-Browser
    if (-not $exe) { return "未找到 Chrome/Edge，无法后台拉起浏览器" }
    New-Item -ItemType Directory -Force -Path $BrowserProfile | Out-Null
    $args = @(
        "--remote-debugging-port=$CdpPort",
        "--user-data-dir=$BrowserProfile",
        '--no-first-run', '--no-default-browser-check',
        '--disable-gpu', '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
        # 无头下默认 DPR=1，ToImageDataURL 会导出半分辩率（239px vs 478px）；
        # 固定 2 倍才能拿到与有窗口一致的清晰截图。
        '--force-device-scale-factor=2',
        '--window-size=1600,1000', $SheetLink
    )
    if (-not $Visible) { $args = @('--headless=new') + $args }
    Log ("后台拉起浏览器: {0}（{1}）" -f $exe, $(if ($Visible) { '有窗口' } else { '无窗口' }))
    # 完全脱离父进程：不开新控制台、不随本轮脚本退出
    $proc = Start-Process -FilePath $exe -ArgumentList $args -WindowStyle Hidden -PassThru
    # 记录 PID：profile 同时只能被一个实例占用，需要登录时要先把它停掉
    if ($proc) { Set-Content -Path (Join-Path $LogDir 'browser.pid') -Value $proc.Id -Encoding ASCII }
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 1000
        if (Test-CdpUp) { Log "浏览器已就绪（$($i + 1)s）"; return 'OK' }
    }
    return "浏览器启动超时：$CdpPort 端口未就绪（可加 -Visible 看窗口排查）"
}

# 登录态检测：被踢到 login.huawei.com 即视为登录过期
function Test-Login {
    try { $tabs = (Invoke-RestMethod "$baseUrl/json/list" -TimeoutSec 10) | Where-Object { $_.type -eq 'page' } }
    catch { return "读取浏览器标签页失败（$($_.Exception.Message)）" }
    # 登录跳转地址的 redirect 参数里也带表格关键字（eda962f0），必须先排除登录域，
    # 否则会把登录页误判成"表格已打开"，一直等到读表阶段才含糊报错。
    $login = @($tabs | Where-Object { $_.url -match 'login\.huawei\.com|onebox\.huawei\.com/login' })
    $sheet = @($tabs | Where-Object {
        $_.url -match $SheetUrl -and $_.url -notmatch 'login\.huawei\.com|onebox\.huawei\.com/login'
    })
    if ($sheet.Count -gt 0) { return 'OK' }
    if ($login.Count -gt 0) { return 'NEED_LOGIN' }
    return 'NO_SHEET_TAB'
}

function Test-Health {
    # 1. 源码仓 / git / codeagent
    if (-not (Test-Path $RepoDir)) { return "源码仓不存在：$RepoDir" }
    $g = Get-Command git -CommandType Application -ErrorAction SilentlyContinue
    if (-not $g -and (Test-Path 'D:\MinGit\cmd\git.exe')) {
        $env:Path += ';D:\MinGit\cmd'
        $g = Get-Command git -CommandType Application -ErrorAction SilentlyContinue
    }
    if (-not $g) { return "git 不可用（请确认 git 在 PATH 中）" }
    $script:Git = $g.Source
    if (-not (Get-Command $Codeagent -ErrorAction SilentlyContinue)) { return "codeagent 不可用：$Codeagent" }
    # 4. 基线分支：整轮所有修复分支都基于它，避免第二条起在上一轮分支上叠加
    # 注意：不要接 Select-Object -First 1，它会提前终止管道并把 $LASTEXITCODE 变成 -1
    $head = @(& $script:Git -C $RepoDir rev-parse --abbrev-ref HEAD 2>$null)
    if ($LASTEXITCODE -ne 0 -or $head.Count -eq 0 -or -not $head[0]) { return "无法读取源码仓当前分支（$RepoDir）" }
    $script:BaseBranch = "$($head[0])".Trim()
    if ($script:BaseBranch -eq 'HEAD') { return "源码仓处于 detached HEAD，请先切到目标分支" }
    $dirty = @(& $script:Git -C $RepoDir status --porcelain 2>$null)
    if ($dirty.Count -gt 0) { return "源码仓有 $($dirty.Count) 个未提交改动（$RepoDir），请先处理" }
    if ($Codeagent -ne 'codeagent' -and (Test-Path $Codeagent)) {
        # 绝对路径调用 exe 时 CA 证书必须显式注入，否则模型请求会因证书链失败
        $cert = if ($CaCert -and (Test-Path $CaCert)) { $CaCert } else { 'C:\Program Files\CodeAgentCLI\custom-cac\cert.pem' }
        if (Test-Path $cert) { $env:NODE_EXTRA_CA_CERTS = $cert }
        Remove-Item Env:http_proxy, Env:https_proxy, Env:HTTP_PROXY, Env:HTTPS_PROXY -ErrorAction SilentlyContinue
    }
    return "OK"
}

# ── 0a. 一次性登录：只有登录态过期时才需要，会开一个窗口让你扫码 ──
if ($LoginOnly) {
    $exe = Find-Browser
    if (-not $exe) { Fail-And-Exit "未找到 Chrome/Edge，无法打开登录页" }
    New-Item -ItemType Directory -Force -Path $BrowserProfile | Out-Null
    # 后台无窗口实例会占住 profile，导致新窗口无法启动：先把它停掉
    $pidFile = Join-Path $LogDir 'browser.pid'
    if (Test-Path $pidFile) {
        $oldPid = (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
        if ($oldPid -match '^\d+$') {
            $p = Get-Process -Id ([int]$oldPid) -ErrorAction SilentlyContinue
            if ($p -and $p.ProcessName -match 'chrome|msedge') {
                Log "停止后台无窗口浏览器 (PID=$oldPid)"
                Stop-Process -Id ([int]$oldPid) -Force -Confirm:$false
                Start-Sleep -Seconds 2
            }
        }
        Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
    }
    Log "打开浏览器供一次性登录（登录后可直接关闭窗口）"
    Start-Process -FilePath $exe -ArgumentList @(
        "--remote-debugging-port=$CdpPort", "--user-data-dir=$BrowserProfile",
        '--no-first-run', '--no-default-browser-check', $SheetLink) | Out-Null
    Emit-Progress @{ stage = 'login'; msg = "需要一次性登录 OneBox：已在浏览器打开登录页，扫码登录后关闭窗口即可，之后自动修复全程后台无窗口运行" }
    exit 0
}

# ── 0b. 其余前置：仓库/git/codeagent/基线分支（先做，避免仓库问题还白起浏览器） ──
$health = Test-Health
if ($health -ne 'OK') { Fail-And-Exit $health }

# ── 0c. 浏览器（无窗口后台） + 登录态 ──
$browserState = Start-HeadlessBrowser
if ($browserState -ne 'OK') { Fail-And-Exit $browserState }

$loginHint = "OneBox 登录态已过期。请发送 /autofix --login 做一次扫码登录" +
             "（会开一个窗口，登录后关掉即可）；登录态保存在 $BrowserProfile，" +
             "之后自动修复全程后台无窗口运行"

$login = Test-Login
if ($login -eq 'NO_SHEET_TAB') {
    # 后台新开表格页（同一 profile，复用 cookie）
    try {
        $null = Invoke-RestMethod ("$baseUrl/json/new?" + [Uri]::EscapeDataString($SheetLink)) -Method Put -TimeoutSec 10
    } catch {
        try { $null = Invoke-RestMethod ("$baseUrl/json/new?" + [Uri]::EscapeDataString($SheetLink)) -TimeoutSec 10 } catch {}
    }
}
if ($login -ne 'OK') {
    # 登录跳转与表格引擎加载都是异步的，等最多 45s
    for ($i = 0; $i -lt 45 -and $login -ne 'OK'; $i++) {
        Start-Sleep -Milliseconds 1000
        $login = Test-Login
        if ($login -eq 'NEED_LOGIN') { break }
    }
}
if ($login -eq 'NEED_LOGIN') { Fail-And-Exit $loginHint }
if ($login -ne 'OK') { Fail-And-Exit "反馈表页面未能打开（$SheetUrl），无法读写表格" }
Log "健康检查通过（基线分支 $script:BaseBranch，浏览器无窗口后台运行）"

# ════════════ CDP 客户端 ════════════
$ct = [Threading.CancellationToken]::None

function Invoke-Cdp($ws, [int]$Id, [string]$Method, $Params) {
    $obj = @{ id = $Id; method = $Method }; if ($null -ne $Params) { $obj.params = $Params }
    $json = $obj | ConvertTo-Json -Depth 12 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, $ct).Wait()
    $ms = New-Object IO.MemoryStream; $buf = New-Object byte[] 8388608
    while ($true) {
        $res = $ws.ReceiveAsync([ArraySegment[byte]]::new($buf), $ct).Result
        $ms.Write($buf, 0, $res.Count)
        if ($res.EndOfMessage) {
            $text = [Text.Encoding]::UTF8.GetString($ms.ToArray()); $ms.SetLength(0)
            $parsed = $text | ConvertFrom-Json
            if ($parsed.id -eq $Id) { return $parsed }
        }
    }
}
function Get-Ctxs($ws, [int]$Id) {
    $obj = @{ id = $Id; method = 'Runtime.enable' }
    $bytes = [Text.Encoding]::UTF8.GetBytes(($obj | ConvertTo-Json -Compress))
    $ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, $ct).Wait()
    $ctxs = New-Object System.Collections.Generic.List[object]
    $ms = New-Object IO.MemoryStream; $buf = New-Object byte[] 1048576
    while ($true) {
        $res = $ws.ReceiveAsync([ArraySegment[byte]]::new($buf), $ct).Result
        $ms.Write($buf, 0, $res.Count)
        if ($res.EndOfMessage) {
            $text = [Text.Encoding]::UTF8.GetString($ms.ToArray()); $ms.SetLength(0)
            $parsed = $text | ConvertFrom-Json
            if ($parsed.method -eq 'Runtime.executionContextCreated') { $ctxs.Add($parsed.params.context) }
            if ($parsed.id -eq $Id) { return $ctxs }
        }
    }
}
function Invoke-Js($ws, [int]$CtxId, [string]$Js, [int]$Id) {
    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Js))
    $resp = Invoke-Cdp $ws $Id 'Runtime.evaluate' @{
        expression = "eval(atob('$b64'))"; contextId = $CtxId; returnByValue = $true; awaitPromise = $true
    }
    if ($resp.result.exceptionDetails) { throw "JS error: $($resp.result.exceptionDetails.exception.description)" }
    return $resp.result.result.value
}

# 每条都新建连接：一轮可能跑几十分钟，复用同一个 WS 会被浏览器空闲回收，
# 导致后续回写全部失败（表现为 WRITE_ERR: WebSocket 已关闭）。
function Connect-Sheet {
    $tabs = (Invoke-RestMethod "$baseUrl/json/list" -TimeoutSec 10) | Where-Object { $_.type -eq 'page' -and $_.url -match $SheetUrl }
    if (-not $tabs) { throw "未找到表格页（$SheetUrl）" }
    $ws = New-Object System.Net.WebSockets.ClientWebSocket
    $ws.ConnectAsync([Uri]"ws://127.0.0.1:$CdpPort/devtools/page/$(($tabs | Select-Object -First 1).id)", $ct).Wait()
    $ctxs = Get-Ctxs $ws 1
    $ctx = $ctxs | Where-Object { $_.origin -match 'clouddrive-sia' -and $_.auxData.type -eq 'default' } | Select-Object -First 1
    if (-not $ctx) { $ws.Dispose(); throw "office-iframe 上下文未就绪（表格可能还在加载）" }
    return @{ ws = $ws; ctxId = $ctx.id }
}
function Close-Sheet($h) {
    if (-not $h) { return }
    try { $h.ws.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'done', $ct).Wait() } catch {}
    try { $h.ws.Dispose() } catch {}
}

# 回写 L 列：断开就重连重试一次；重试时若单元格内容已等于目标值视为成功（幂等）
function Write-Analysis([int]$RowNo, [string]$Text) {
    if ($Text.Length -gt 250) { $Text = $Text.Substring(0, 250) }
    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Text))
    $js = "(async () => { const app = window.WPSOpenApi.EtApplication(); await window.WPSOpenApi.documentReadyPromise; const sh = await app.Sheets.Item(1); const rng = await sh.Range('L' + $RowNo); const before = String(await rng.Text); if (before.trim() !== '') return before.trim() === atob('$b64').trim() ? 'WRITTEN' : 'SKIP_NONEMPTY'; await sh.Activate(); const win = await app.ActiveWindow; win.ScrollRow = Math.max(1, $RowNo - 2); await new Promise(x => setTimeout(x, 500)); rng.Formula = atob('$b64'); await new Promise(x => setTimeout(x, 1200)); const after = String(await (await sh.Range('L' + $RowNo)).Text); return after.includes(atob('$b64').substring(0, 20)) ? 'WRITTEN' : 'VERIFY_FAIL: got ' + after.substring(0, 50) })()"
    for ($attempt = 1; $attempt -le 2; $attempt++) {
        $h = $null
        try {
            $h = Connect-Sheet
            $r = Invoke-Js $h.ws $h.ctxId $js (200 + $RowNo)
            Close-Sheet $h
            return $r
        } catch {
            Close-Sheet $h
            $err = $_.Exception.Message
            if ($attempt -ge 2) { return "WRITE_ERR: $err" }
            Log "  回写失败，重连重试: $err"
            Start-Sleep -Seconds 2
        }
    }
}

# ════════════ 环节 1：读表（CSV 仅作留档，行级判定一律回表格核对） ════════════
Log "读表..."
$csvFile = Join-Path $LogDir "sheet1_$runId.csv"
$null = powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $script:ScriptRoot 'read_feedback_sheet.ps1') -OutCsv $csvFile -CdpPort $CdpPort 2>&1
if (-not (Test-Path $csvFile)) { Fail-And-Exit "读表失败（详见 $LogDir）" }
Log "读表完成"

# ════════════ 环节 2：状态过滤（表格行级读取，状态 J 列空 + L 列空） ════════════
$scan = $null
try {
    $h = Connect-Sheet
    # 读全部数据行：模块A 分类B 问题描述C 截图D 版本E 提交时间F 提交人G 状态J 分析L
    $jsScan = "(async () => { const app = window.WPSOpenApi.EtApplication(); await window.WPSOpenApi.documentReadyPromise; const sh = await app.Sheets.Item(1); const shName = String(await sh.Name); const ur = await sh.UsedRange; const rows = Number(await ur.Rows.Count); const out = []; for (let r = 2; r <= rows; r++) { const mod = String(await (await sh.Range('A'+r)).Text); const desc = String(await (await sh.Range('C'+r)).Text); const shot = String(await (await sh.Range('D'+r)).Text); const ver = String(await (await sh.Range('E'+r)).Text); const submitter = String(await (await sh.Range('G'+r)).Text); const status = String(await (await sh.Range('J'+r)).Text); const analysis = String(await (await sh.Range('L'+r)).Text); if (desc.length > 0) { out.push({row: r, module: mod.substring(0,40), desc: desc.substring(0,120), hasShot: shot.includes('DISPIMG'), version: ver.substring(0,30), submitter: submitter.substring(0,30), status: status.trim(), analysis: analysis.trim()}) } } return JSON.stringify({sheet: shName, total: out.length, rows: out}) })()"
    $scan = Invoke-Js $h.ws $h.ctxId $jsScan 10 | ConvertFrom-Json
    Close-Sheet $h
} catch {
    Fail-And-Exit "读取反馈表失败：$($_.Exception.Message)"
}
if (-not $scan) { Fail-And-Exit "读取反馈表返回空" }
Log ("sheet: {0} 有效问题: {1} 条" -f $scan.sheet, $scan.total)

# 过滤：状态空（待处理）且 L 列空（未分析过），按行号顺序（从上到下挨个来）
$pending = @($scan.rows | Where-Object { $_.status -eq '' -and $_.analysis -eq '' } | Sort-Object row)
Log "待处理+未分析: $($pending.Count) 条"

# 指定行号模式（调试）
if ($Row -gt 0) {
    $pending = @($scan.rows | Where-Object { $_.row -eq $Row })
    if (-not $pending) { Fail-And-Exit "行 $Row 不存在或无问题描述" }
}
if ($pending.Count -eq 0) {
    Log "本轮无可处理任务"
    Emit-Progress @{ stage = 'done'; fixed = 0; skipped = 0; failed = 0; msg = "本轮无可处理任务（状态空 + L 列为空的问题已全部处理完）" }
    exit 0
}

# 单轮上限（0=不限）
$tasks = $pending
if ($MaxItems -gt 0) { $tasks = @($pending | Select-Object -First $MaxItems) }
Log "本轮处理: $($tasks.Count) 条（行: $($tasks.row -join ',')）"
Emit-Progress @{ stage = 'start'; total = $tasks.Count; rows = ($tasks.row -join ','); msg = "开始自动修复：本轮 $($tasks.Count) 条（行 $($tasks.row -join '、')），逐条处理，每条完成即汇报" }

# 从模型输出里提取 JSON 结论：模型经常加代码围栏或换行缩进，不能只认行首 {"type"
function Get-Verdict([string]$text) {
    if (-not $text) { return $null }
    $clean = ($text -replace '\x1b\[[0-9;]*m', '') -replace '```[a-zA-Z]*', ''
    $flat = (@($clean -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' }) -join ' ')
    $candidates = New-Object System.Collections.Generic.List[string]
    for ($i = 0; $i -lt $flat.Length; $i++) {
        if ($flat[$i] -ne '{') { continue }
        $depth = 0; $inStr = $false; $esc = $false
        for ($j = $i; $j -lt $flat.Length; $j++) {
            $c = $flat[$j]
            if ($inStr) {
                if ($esc) { $esc = $false }
                elseif ($c -eq '\') { $esc = $true }
                elseif ($c -eq '"') { $inStr = $false }
            } else {
                if ($c -eq '"') { $inStr = $true }
                elseif ($c -eq '{') { $depth++ }
                elseif ($c -eq '}') { $depth--; if ($depth -eq 0) { $candidates.Add($flat.Substring($i, $j - $i + 1)); break } }
            }
        }
    }
    foreach ($cand in $candidates) {
        if ($cand -notmatch '"type"\s*:') { continue }
        try { return ($cand | ConvertFrom-Json) } catch {}
    }
    return $null
}

# ════════════ 环节 3+4+5：逐条处理（截图→分析→修复→回写→汇报，一条闭环再下一条） ════════════
$imgDir = Join-Path $LogDir "images_$runId"
$idx = 0
$stats = @{ fixed = 0; skipped = 0; failed = 0; diagnosed = 0 }
$aborted = $false

foreach ($t in $tasks) {
    $idx++
    $descShort = $t.desc.Substring(0, [Math]::Min(30, $t.desc.Length))
    Log "─── [$idx/$($tasks.Count)] 行 $($t.row): $descShort ═══"

    # --- 3a. 分支：由编排器统一切出，模型只负责改码/提交，避免它自行切换导致分支叠加 ---
    $branch = "fix/autofix-r$($t.row)"
    if (-not $WhatIf) {
        $dirty = @(& $script:Git -C $RepoDir status --porcelain 2>$null)
        if ($dirty.Count -gt 0) {
            $msg = "源码仓存在 $($dirty.Count) 个未提交改动，已中止后续处理（需人工清理 $RepoDir）"
            Log "  $msg"
            Emit-Progress @{ stage = 'fail'; row = $t.row; msg = "⚠️ $msg（本轮已处理 $($idx - 1) 条后中止）" }
            $stats.failed++
            $aborted = $true
            break
        }
        # 同名分支已存在（上一轮跑过）时改用带 runId 的分支名，不覆盖已有提交
        & $script:Git -C $RepoDir rev-parse --verify --quiet $branch *> $null
        if ($LASTEXITCODE -eq 0) { $branch = "$branch-$runId" }
        $co = & $script:Git -C $RepoDir checkout -B $branch $script:BaseBranch 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) {
            $msg = "创建分支 $branch 失败：$($co.Trim())"
            Log "  $msg"
            Emit-Progress @{ stage = 'fail'; row = $t.row; msg = "⚠️ $msg" }
            $stats.failed++
            continue
        }
        Log ("  分支: {0}（基于 {1}）" -f $branch, $script:BaseBranch)
    }

    # --- 3b. 本条截图导出（只导这一条的） ---
    $shotPath = ''
    if ($t.hasShot) {
        $null = powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $script:ScriptRoot 'export_sheet_images.ps1') -SheetIndex 1 -Rows "$($t.row)" -OutDir $imgDir -CdpPort $CdpPort 2>&1
        $f = Join-Path $imgDir ("sheet1_r{0}.png" -f $t.row)
        if ((Test-Path $f) -and ((Get-Item $f).Length -gt 0)) { $shotPath = $f }
    }
    Log ("  截图: {0}" -f $(if ($shotPath) { $shotPath } else { '无' }))

    # --- 3c. 生成任务文件 ---
    $shotHint = if ($shotPath) { "用户截图: $shotPath （先必须用 Read 工具查看截图理解用户场景）" } else { "（无截图）" }
    $taskFile = Join-Path $LogDir ("task_r{0}_{1}.md" -f $t.row, $runId)
    if ($WhatIf) {
        $envSection = "源码仓: $RepoDir（只读诊断，不要修改任何文件、不要切分支、不要提交）"
        $bugStep = "   - 只做定位分析，【不要修改任何代码】（WhatIf 模式）"
        $actionEnum = "diagnose-only"
    } elseif ($NoMR) {
        $envSection = @"
- 源码仓: $RepoDir，当前已处于分支 $branch（基于 $script:BaseBranch 新建，不要切换/重命名/删除分支）
- 【测试模式】禁止 push、禁止提 MR、禁止 git mm；只在本地当前分支提交
- 禁止 rebase、git reset、force push
- 提交完就结束，不要自行切回 $script:BaseBranch（编排器负责）
"@
        $bugStep = "   - 实施修复并本地提交 commit（遵守 AGENTS.md：影响分析→跑相关测试→个人信息清洁扫描），不要 push、不要提 MR"
        $actionEnum = "none|fixed|fix-failed"
    } else {
        $envSection = @"
- 源码仓: $RepoDir，当前已处于分支 $branch（基于 $script:BaseBranch 新建，不要切换/重命名/删除分支，不要改动其他分支）
- 禁止 rebase、git reset、force push
- 所有修改必须在当前分支提交；未提交的改动会被判为失败
- 提交后用当前分支提 MR（源分支=当前分支），取输出里的 MR URL：
    git mm review -y --dest $script:BaseBranch
- 提交并提完 MR 就结束，不要自行切回 $script:BaseBranch（编排器负责）
"@
        $bugStep = "   - 实施修复（遵守 AGENTS.md 全部门禁：影响分析→跑相关测试→个人信息清洁扫描）`n   - 修复完成后提交 commit（不得含个人信息/工单号），然后按上面的 git mm 命令提 MR，记录 MR URL"
        $actionEnum = "none|fixed|fix-failed"
    }
    $taskBody = @"
# 任务：分析与修复 CodeAgentCLI 用户反馈

## 用户反馈（EA 版本问题反馈表 第 $($t.row) 行）

- 模块: $($t.module)
- 问题描述: $($t.desc)
- 版本: $($t.version)
- 提交人: $($t.submitter)
- $shotHint

## 产品背景

CodeAgentCLI：Bun+TypeScript monorepo 终端 AI 编码助手，源码在 $RepoDir。
修改前必读 $RepoDir\AGENTS.md（codegraph 检索白名单、接口影响验证门禁、个人信息清洁规则）。

## 环境（已由编排器就绪）

$envSection

## 步骤

1. 查看截图（如有），结合描述判断类型：
   consult(使用咨询) / bug(本仓源码缺陷) / external(外部依赖问题) / insufficient(信息不足)
2. 若为 bug：
$bugStep
3. 记录结论

## 输出要求（最后单独一行，单行 JSON，不要包裹代码块，不要换行缩进）

{"type":"bug|consult|external|insufficient","action":"$actionEnum","mr_url":"MR链接或空","summary":"80字内中文结论（给表格用户看的分析结果）"}
"@
    [IO.File]::WriteAllText($taskFile, $taskBody, (New-Object Text.UTF8Encoding $true))

    # --- 3d. 分析/修复会话（DeepSeek V4 Flash） ---
    Push-Location $RepoDir
    try {
        $out = & $Codeagent -p --skip-safe-check --model $Model "读取 $taskFile 并严格按其要求完成分析与修复任务，最后输出 JSON 行" 2>&1 | Out-String
    } finally { Pop-Location }
    Add-Content -Path (Join-Path $LogDir ("llm_r{0}_{1}.log" -f $t.row, $runId)) -Value $out -Encoding UTF8

    $verdict = Get-Verdict $out
    if (-not $verdict) {
        $verdict = [pscustomobject]@{ type = 'insufficient'; action = 'none'; mr_url = ''; summary = '分诊输出异常，需人工复查（详见 llm 日志）' }
        Log "  警告: 未能从模型输出解析出 JSON 结论"
    }
    $unexpected = @(& $script:Git -C $RepoDir status --porcelain 2>$null)
    if ($WhatIf -and $unexpected.Count -gt 0) {
        # 干跑要求模型只读，但提示词约束不是强制的。这里是可丢弃的临时改动（仓库起始干净），
        # 直接还原，避免干跑把用户仓库弄脏；如果不还原，后面的行会看到脏仓库而中止。
        Log "  警告: 干跑产生了 $($unexpected.Count) 个改动，已还原：$($unexpected -join '; ')"
        $null = & $script:Git -C $RepoDir checkout -- . 2>&1
        $null = & $script:Git -C $RepoDir clean -fd 2>&1
        if ($verdict.action -eq 'fixed') { $verdict.action = 'diagnose-only' }
    }
    # 模型声称改完但连提交都没有 → 视为失败，且不能让它带着半成品改动去污染下一条
    if (-not $WhatIf -and $unexpected.Count -gt 0) {
        # 起始仓库干净，这些只能是本条模型改完却没提交的改动。
        # 不能丢弃（可能是唯一的修复成果），也不能切回基线分支（会把改动带过去污染后续行），
        # 因此保留在 fix 分支上中止整轮，等人工确认。
        Log "  警告: 分支 $branch 上仍有 $($unexpected.Count) 个未提交改动，中止本轮"
        $msg = "行$($t.row) 的改动未提交，已保留在分支 $branch 上；为避免污染后续处理，本轮中止。" +
               "请人工检查后提交或丢弃，再重新触发。"
        Emit-Progress @{ stage = 'fail'; row = $t.row; msg = "⚠️ $msg"; write = 'NOWRITE' }
        $stats.failed++
        $aborted = $true
        break
    }
    Log ("  结果: type={0} action={1}" -f $verdict.type, $verdict.action)

    # --- 3e. 回到基线分支，为下一条准备干净工作区 ---
    if (-not $WhatIf) {
        $null = & $script:Git -C $RepoDir checkout $script:BaseBranch 2>&1
        if ($LASTEXITCODE -ne 0) {
            Log "  警告: 切回基线分支 $script:BaseBranch 失败"
            $msg = "切回基线分支 $script:BaseBranch 失败，已中止后续处理（需人工检查 $RepoDir）"
            Emit-Progress @{ stage = 'fail'; row = $t.row; msg = "⚠️ $msg" }
            $stats.failed++
            $aborted = $true
            break
        }
    }

    # --- 3f. 回写 L 列（WhatIf / NoWrite 不写） ---
    $writeState = 'NOWRITE'
    if ($NoWrite) { $writeState = 'NOWRITE(NoWrite)' }
    if (-not $WhatIf -and -not $NoWrite) {
        $cellText = "$($verdict.summary)"
        if ($verdict.mr_url) { $cellText = "$($verdict.summary) MR: $($verdict.mr_url)" }
        $writeState = Write-Analysis $t.row $cellText
        Log ("  L{0} <= {1} ({2})" -f $t.row, $verdict.type, $writeState)
    }

    # --- 3g. 逐条汇报（一条完成立即 @@PROGRESS@@，服务经理Bot 转群消息） ---
    # WhatIf 下模型只能给 diagnose-only，不能算"修复成功"，单独计为分诊
    $emoji = '🔧'; if ($verdict.type -ne 'bug') { $emoji = '⏭️' }
    if ($WhatIf) { $emoji = '🔍'; $stats.diagnosed++ }
    elseif ($verdict.action -eq 'fixed') { $emoji = '✅'; $stats.fixed++ }
    elseif ($verdict.action -eq 'fix-failed') { $emoji = '⚠️'; $stats.failed++ }
    elseif ($verdict.type -ne 'bug') { $stats.skipped++ }
    else { $stats.failed++ }
    $msgText = "$emoji [$idx/$($tasks.Count)] 行$($t.row) $descShort… => $($verdict.summary)"
    if ($verdict.mr_url) { $msgText += "`nMR: $($verdict.mr_url)" }
    if ($writeState -notlike 'NOWRITE*') { $msgText += "`n表格回写: $writeState" }
    Emit-Progress @{ stage = 'item'; row = $t.row; type = $verdict.type; action = $verdict.action; write = $writeState; msg = $msgText }
}

# ════════════ 收尾：汇总 ════════════
$final = "本轮完成：修复 $($stats.fixed) 条 / 跳过(非bug) $($stats.skipped) 条 / 失败或需人工 $($stats.failed) 条"
if ($WhatIf) { $final = "本轮分诊 $($stats.diagnosed) 条（WhatIf 干跑，未改码未回写）" }
if ($NoMR -and -not $WhatIf) { $final += "（测试模式：未 push、未提 MR）" }
if ($NoWrite -and -not $WhatIf) { $final += "（未回写 L 列）" }
if ($aborted) { $final += "（中途中止，剩余未处理）" }
Log $final
Emit-Progress @{ stage = 'done'; fixed = $stats.fixed; skipped = $stats.skipped; failed = $stats.failed; diagnosed = $stats.diagnosed; aborted = [bool]$aborted; msg = $final }