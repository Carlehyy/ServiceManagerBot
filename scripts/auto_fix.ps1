#requires -Version 5.1
<#
.SYNOPSIS
  EA 版本问题反馈表自动修复编排器（主流程·顺序批处理）。
  挨个处理"状态待处理+L列空"的问题：bug→修复链(改码→MR→回写)，consult/external/insufficient→跳过修复只回写结论。
  每条完成立即输出一行 JSON 进度（@@PROGRESS@@ 协议），供 EA_bot 实时转群消息。
  触发：EA_bot /autofix 命令（earobot.py 后台调用），也可手动跑。
.EXAMPLE
  .\auto_fix.ps1                     # 顺序处理全部待处理问题（逐条汇报）
  .\auto_fix.ps1 -MaxItems 5         # 单轮最多 5 条（默认 0=不限）
  .\auto_fix.ps1 -Row 26             # 只处理指定行（调试用）
  .\auto_fix.ps1 -WhatIf             # 只分诊不修复不回写（干跑）
#>
param(
    [int]$MaxItems = 0,                    # 单轮上限（0=不限，挨个跑到清空）
    [int]$Row = 0,                         # 指定 sheet1 行号（0=顺序自动，调试用）
    [switch]$WhatIf,                       # 只分诊不修复不回写
    [string]$SheetUrl = 'eda962f0',        # 表格链接关键字
    [string]$Model = 'maas-DeepSeek-V4-Flash-volcengine-codeagent',
    [string]$RepoDir = 'D:\CodeAgentCLI',  # CodeAgentCLI 源码仓
    [string]$LogDir = "$env:TEMP\ea_autofix"
)

$ErrorActionPreference = 'Continue'   # 单条失败不中断整轮
$script:ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$runId = Get-Date -Format 'yyyyMMdd_HHmmss'
$runLog = Join-Path $LogDir "run_$runId.log"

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

# ════════════ 环节 0：健康检查门 ════════════
Log "═══ EA 自动修复启动 run=$runId count=$Count whatif=$WhatIf ═══"

function Test-Health {
    # 1. CDP 端口
    try { $null = Invoke-RestMethod 'http://127.0.0.1:9222/json/version' -TimeoutSec 5 }
    catch { return "FAIL: 浏览器调试端口 9222 未开（需带 --remote-debugging-port=9222 启动 Edge/Chrome 并打开表格页）" }
    # 2. 表格 tab
    $tabs = (Invoke-RestMethod 'http://127.0.0.1:9222/json/list' -TimeoutSec 10) | Where-Object { $_.type -eq 'page' -and $_.url -match $SheetUrl }
    if (-not $tabs) { return "FAIL: 未找到表格页（请先在浏览器打开反馈表链接）" }
    # 3. git 工具
    $env:Path += ";D:\MinGit\cmd"
    try { git --version *> $null } catch { return "FAIL: git 不可用" }
    return "OK"
}
$health = Test-Health
if ($health -ne 'OK') { Log $health; Write-Output $health; exit 1 }
Log "健康检查通过"

# ════════════ 环节 1：读表 ════════════
Log "读表..."
$csvFile = Join-Path $LogDir "sheet1_$runId.csv"
$readOut = powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $script:ScriptRoot 'read_feedback_sheet.ps1') -OutCsv $csvFile 2>&1
if (-not (Test-Path $csvFile)) { Log "FAIL: 读表失败"; Write-Output "FAIL: 读表失败"; exit 1 }
Log "读表完成"

# ════════════ 环节 2：状态过滤（表格行级读取，状态待处理 + L 列空） ════════════
# 注意：CSV 跳过空行导致行号偏移，行级判定必须回表格里核对。
# 简化策略：用 CDP 读「状态J列 + 分析列L列 + 截图D列」三列构建任务清单（1 次连接全读）。
$ct = [Threading.CancellationToken]::None
$tabs = (Invoke-RestMethod 'http://127.0.0.1:9222/json/list') | Where-Object { $_.type -eq 'page' -and $_.url -match $SheetUrl }
$tabId = ($tabs | Select-Object -First 1).id
$ws = New-Object System.Net.WebSockets.ClientWebSocket
$ws.ConnectAsync([Uri]"ws://127.0.0.1:9222/devtools/page/$tabId", $ct).Wait()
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
$ctxs = Get-Ctxs $ws 1
$ctxId = ($ctxs | Where-Object { $_.origin -match 'clouddrive-sia' -and $_.auxData.type -eq 'default' } | Select-Object -First 1).id
if (-not $ctxId) { Log "FAIL: office-iframe 上下文未就绪（表格可能还在加载）"; exit 1 }

# 读全部数据行：模块A 分类B 问题描述C 截图D 版本E 提交时间F 提交人G 状态J 分析L
$jsScan = "(async () => { const app = window.WPSOpenApi.EtApplication(); await window.WPSOpenApi.documentReadyPromise; const sh = await app.Sheets.Item(1); const shName = String(await sh.Name); const ur = await sh.UsedRange; const rows = Number(await ur.Rows.Count); const out = []; for (let r = 2; r <= rows; r++) { const mod = String(await (await sh.Range('A'+r)).Text); const desc = String(await (await sh.Range('C'+r)).Text); const shot = String(await (await sh.Range('D'+r)).Text); const ver = String(await (await sh.Range('E'+r)).Text); const submitter = String(await (await sh.Range('G'+r)).Text); const status = String(await (await sh.Range('J'+r)).Text); const analysis = String(await (await sh.Range('L'+r)).Text); if (desc.length > 0) { out.push({row: r, module: mod.substring(0,40), desc: desc.substring(0,120), hasShot: shot.includes('DISPIMG'), version: ver.substring(0,30), submitter: submitter.substring(0,30), status: status.trim(), analysis: analysis.trim()}) } } return JSON.stringify({sheet: shName, total: out.length, rows: out}) })()"
$scan = Invoke-Js $ws $ctxId $jsScan 10 | ConvertFrom-Json
Log ("sheet: {0} 有效问题: {1} 条" -f $scan.sheet, $scan.total)

# 过滤：状态空（待处理）且 L 列空（未分析过），按行号顺序（从上到下挨个来）
$pending = @($scan.rows | Where-Object { $_.status -eq '' -and $_.analysis -eq '' } | Sort-Object row)
Log "待处理+未分析: $($pending.Count) 条"

# 指定行号模式（调试）
if ($Row -gt 0) {
    $pending = @($scan.rows | Where-Object { $_.row -eq $Row })
    if (-not $pending) { Log "FAIL: 行 $Row 不存在或无问题描述"; exit 1 }
}
if ($pending.Count -eq 0) { Log "本轮无可处理任务"; $ws.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'done', $ct).Wait(); Write-Output "OK: 无待处理任务"; exit 0 }

# 单轮上限（0=不限）
$tasks = $pending
if ($MaxItems -gt 0) { $tasks = @($pending | Select-Object -First $MaxItems) }
Log "本轮处理: $($tasks.Count) 条（行: $($tasks.row -join ',')）"
Emit-Progress @{ stage = 'start'; total = $tasks.Count; rows = ($tasks.row -join ','); msg = "开始自动修复：本轮 $($tasks.Count) 条（行 $($tasks.row -join '、')），逐条处理，每条完成即汇报" }

# ════════════ 环节 3+4+5：逐条处理（截图→分析→修复→回写→汇报，一条闭环再下一条） ════════════
$imgDir = Join-Path $LogDir "images_$runId"
$idx = 0
$stats = @{ fixed = 0; skipped = 0; failed = 0 }
foreach ($t in $tasks) {
    $idx++
    $descShort = $t.desc.Substring(0, [Math]::Min(30, $t.desc.Length))
    Log "─── [$idx/$($tasks.Count)] 行 $($t.row): $descShort ═══"

    # --- 3a. 本条截图导出（只导这一条的） ---
    $shotPath = ''
    if ($t.hasShot) {
        $null = powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $script:ScriptRoot 'export_sheet_images.ps1') -SheetIndex 1 -Rows "$($t.row)" -OutDir $imgDir 2>&1
        $f = Join-Path $imgDir ("sheet1_r{0}.png" -f $t.row)
        if ((Test-Path $f) -and ((Get-Item $f).Length -gt 0)) { $shotPath = $f }
    }
    Log ("  截图: {0}" -f ($(if ($shotPath) { $shotPath } else { '无' })))

    # --- 3b. 生成任务文件 ---
    $shotHint = if ($shotPath) { "用户截图: $shotPath （先必须用 Read 工具查看截图理解用户场景）" } else { "（无截图）" }
    $taskFile = Join-Path $LogDir ("task_r{0}_{1}.md" -f $t.row, $runId)
    if ($WhatIf) {
        $bugStep = "   - 只做定位分析，【不要修改任何代码】（WhatIf 模式）"
        $actionEnum = "diagnose-only"
    } else {
        $bugStep = "   - 在 $RepoDir 创建分支 fix/autofix-r$($t.row)，实施修复（遵守 AGENTS.md 全部门禁：影响分析→跑相关测试→个人信息清洁扫描）`n   - 修复完成后提交 commit（不得含个人信息/工单号），用 git mm 提 MR 到源分支（-y 非交互，--dest 为当前源分支名），记录 MR URL"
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

## 步骤

1. 查看截图（如有），结合描述判断类型：
   consult(使用咨询) / bug(本仓源码缺陷) / external(外部依赖问题) / insufficient(信息不足)
2. 若为 bug：
$bugStep
3. 记录结论

## 输出要求（最后单独一行，严格 JSON，不要包裹代码块）

{"type":"bug|consult|external|insufficient","action":"$actionEnum","mr_url":"MR链接或空","summary":"80字内中文结论（给表格用户看的分析结果）"}
"@
    [IO.File]::WriteAllText($taskFile, $taskBody, (New-Object Text.UTF8Encoding $true))

    # --- 3c. 分析/修复会话（DeepSeek V4 Flash） ---
    Push-Location $RepoDir
    try {
        $out = codeagent -p --skip-safe-check --model $Model "读取 $taskFile 并严格按其要求完成分析与修复任务，最后输出 JSON 行" 2>&1 | Out-String
    } finally { Pop-Location }
    Add-Content -Path (Join-Path $LogDir ("llm_r{0}_{1}.log" -f $t.row, $runId)) -Value $out -Encoding UTF8

    $jsonLine = ($out -split "`n" | Where-Object { $_ -match '^\s*\{"type"' } | Select-Object -Last 1)
    $verdict = $null
    if ($jsonLine) { try { $verdict = ($jsonLine.Trim() | ConvertFrom-Json) } catch {} }
    if (-not $verdict) {
        $verdict = [pscustomobject]@{ type = 'insufficient'; action = 'none'; mr_url = ''; summary = '分诊输出异常，需人工复查（详见 llm 日志）' }
    }
    Log ("  结果: type={0} action={1}" -f $verdict.type, $verdict.action)

    # --- 3d. 回写 L 列（WhatIf 不写） ---
    $writeState = 'NOWRITE'
    if (-not $WhatIf) {
        $cellText = $verdict.summary
        if ($verdict.mr_url) { $cellText = "$($verdict.summary) MR: $($verdict.mr_url)" }
        if ($cellText.Length -gt 250) { $cellText = $cellText.Substring(0, 250) }
        $b64text = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($cellText))
        $jsWrite = "(async () => { const app = window.WPSOpenApi.EtApplication(); const sh = await app.Sheets.Item(1); const rng = await sh.Range('L' + $($t.row)); const before = String(await rng.Text); if (before.trim() !== '') return 'SKIP_NONEMPTY'; await sh.Activate(); const win = await app.ActiveWindow; win.ScrollRow = Math.max(1, $($t.row) - 2); await new Promise(x => setTimeout(x, 500)); rng.Formula = atob('$b64text'); await new Promise(x => setTimeout(x, 1200)); const after = String(await (await sh.Range('L' + $($t.row))).Text); return after.includes(atob('$b64text').substring(0, 20)) ? 'WRITTEN' : 'VERIFY_FAIL: got ' + after.substring(0, 50) })()"
        try {
            $writeState = Invoke-Js $ws $ctxId $jsWrite (200 + $t.row)
        } catch { $writeState = "WRITE_ERR: $($_.Exception.Message)" }
        Log ("  L{0} <= {1} ({2})" -f $t.row, $verdict.type, $writeState)
    }

    # --- 3e. 逐条汇报（一条完成立即 @@PROGRESS@@，EA_bot 转群消息） ---
    $emoji = '🔧'; if ($verdict.type -ne 'bug') { $emoji = '⏭️' }
    if ($verdict.action -eq 'fixed') { $emoji = '✅'; $stats.fixed++ }
    elseif ($verdict.action -eq 'fix-failed') { $emoji = '⚠️'; $stats.failed++ }
    elseif ($verdict.type -ne 'bug') { $stats.skipped++ }
    else { $stats.failed++ }
    $msgText = "$emoji [$idx/$($tasks.count)] 行$($t.row) $descShort… => $($verdict.summary)"
    if ($verdict.mr_url) { $msgText += "`nMR: $($verdict.mr_url)" }
    $msgText += "`n表格回写: $writeState"
    Emit-Progress @{ stage = 'item'; row = $t.row; type = $verdict.type; action = $verdict.action; write = $writeState; msg = $msgText }
}

# ════════════ 收尾：关闭连接 + 汇总 ════════════
$ws.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'done', $ct).Wait()

$final = "本轮完成：修复 $($stats.fixed) 条 / 跳过(非bug) $($stats.skipped) 条 / 失败或需人工 $($stats.failed) 条"
Log "═══ 完成 ═══"
Log $final
Emit-Progress @{ stage = 'done'; fixed = $stats.fixed; skipped = $stats.skipped; failed = $stats.failed; msg = $final }
Write-Output $final
Log "═══ 完成 ═══"
Write-Output $final
