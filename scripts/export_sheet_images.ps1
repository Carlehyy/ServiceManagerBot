#requires -Version 5.1
<#
.SYNOPSIS
  导出反馈表 DISPIMG 单元格截图为本地 PNG。
  可靠模式：只用 Range 直寻址 + Text/ToImageDataURL，禁用 Formula 属性（跨 sheet 串值 bug）。
  前提：Edge(9222) 已打开表格页。详见 docs/feedback-sheet-access.md
.EXAMPLE
  .\export_sheet_images.ps1 -SheetIndex 1 -Rows "3,4,5" -OutDir D:\EAbot\temp\shots
  .\export_sheet_images.ps1 -SheetIndex 1                # 自动探测全部
#>
param(
    [int]$SheetIndex = 1,                 # 1=24版本之后, 2=23版本之前
    [string]$Rows = "",                   # 表格真实行号（逗号分隔）；空=自动探测全部含 DISPIMG 的行
    [string]$ImageCol = 'D',              # sheet1 截图在 D 列；sheet2 传 'E'
    [string]$OutDir = "$env:TEMP\ea_sheet_images",
    [string]$UrlRegex = 'eda962f0',
    [int]$CdpPort = 9222                  # 浏览器调试端口（与 auto_fix.ps1 保持一致）
)

$ErrorActionPreference = 'Stop'
$ct = [Threading.CancellationToken]::None

# -File 模式下数组参数会拼成字符串（"3,4,26" 或 "3 4 26"），必须拆分后逐个转 int。
# 注意两点：
#   1) 不能用 [int]"3,4,26" —— 会被当成千分位数字 3426；
#   2) 不能复用 $Rows 存结果 —— param([string]$Rows) 是类型约束变量，
#      赋数组进去会被强制转回字符串。所以另存 $rowIds。
$rowIds = New-Object System.Collections.Generic.List[int]
foreach ($part in ([string]$Rows).Split([char[]]@(',', ';', ' ', "`t", "`r", "`n"), [StringSplitOptions]::RemoveEmptyEntries)) {
    $t = $part.Trim()
    if ($t -match '^\d+$') { $rowIds.Add([int]$t) }
}

function Invoke-Cdp($ws, [int]$Id, [string]$Method, $Params) {
    $obj = @{ id = $Id; method = $Method }
    if ($null -ne $Params) { $obj.params = $Params }
    $json  = $obj | ConvertTo-Json -Depth 12 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, $ct).Wait()
    $ms  = New-Object IO.MemoryStream; $buf = New-Object byte[] 4194304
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
function Get-ExecutionContexts($ws, [int]$Id) {
    $obj = @{ id = $Id; method = 'Runtime.enable' }
    $json  = $obj | ConvertTo-Json -Depth 12 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, $ct).Wait()
    $ctxs = New-Object System.Collections.Generic.List[object]
    $ms  = New-Object IO.MemoryStream; $buf = New-Object byte[] 4194304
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
    $b64  = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Js))
    $resp = Invoke-Cdp $ws $Id 'Runtime.evaluate' @{
        expression = "eval(atob('$b64'))"; contextId = $CtxId
        returnByValue = $true; awaitPromise = $true
    }
    if ($resp.result.exceptionDetails) { throw "JS error: $($resp.result.exceptionDetails.exception.description)" }
    return $resp.result.result.value
}

# ---------- 连接 ----------
$tabs = (Invoke-RestMethod "http://127.0.0.1:$CdpPort/json/list") | Where-Object { $_.type -eq 'page' -and $_.url -match $UrlRegex }
if (-not $tabs) { throw "未找到表格页（端口 $CdpPort）" }
$ws = New-Object System.Net.WebSockets.ClientWebSocket
$ws.ConnectAsync([Uri]"ws://127.0.0.1:$CdpPort/devtools/page/$(($tabs | Select-Object -First 1).id)", $ct).Wait()
$ctxs = Get-ExecutionContexts $ws 1
$ctxId = ($ctxs | Where-Object { $_.origin -match 'clouddrive-sia' -and $_.auxData.type -eq 'default' } | Select-Object -First 1).id
if (-not $ctxId) { throw "未找到 office-iframe 上下文" }

# 浏览器若把页面判为 hidden（窗口被最小化/完全遮挡），会停止绘制，
# ToImageDataURL 只能拿到未渲染的空位图（表现为整张图近全白）。
# 先确保 tab 在前台可见，再等渲染恢复。
try { $null = Invoke-Cdp $ws 9001 'Page.bringToFront' $null } catch { }
$vis = ''
for ($v = 0; $v -lt 10; $v++) {
    try {
        $vis = Invoke-Js $ws $ctxId "String(document.visibilityState)" (9010 + $v) 2>$null
    } catch { }
    if ($vis -eq 'visible') { break }
    Start-Sleep -Milliseconds 500
}
Write-Host ("页面可见性: {0}" -f $(if ($vis) { $vis } else { '未知' }))

# ---------- 自动探测（未指定 Rows 时）：只扫 ImageCol 一列，Text 含 DISPIMG 即命中 ----------
$targetRows = @()
if ($rowIds.Count -eq 0) {
    Write-Host "未指定行号，探测 $ImageCol 列全部 DISPIMG..."
    $jsProbe = "(async () => { const app = window.WPSOpenApi.EtApplication(); await window.WPSOpenApi.documentReadyPromise; const sh = await app.Sheets.Item($SheetIndex); const shName = String(await sh.Name); const ur = await sh.UsedRange; const rows = Number(await ur.Rows.Count); const found = []; for (let r = 2; r <= Math.min(rows, 300); r++) { const rng = await sh.Range('$ImageCol' + r); const t = String(await rng.Text); if (t.includes('DISPIMG')) { found.push(r) } } return JSON.stringify({sheet: shName, rows: rows, found: found}) })()"
    $info = Invoke-Js $ws $ctxId $jsProbe 10 | ConvertFrom-Json
    $targetRows = [int[]]$info.found
    Write-Host ("sheet: {0}  数据行: {1}  DISPIMG: {2} 张" -f $info.sheet, $info.rows, $targetRows.Count)
    if ($targetRows.Count -eq 0) { Write-Host "无截图"; $ws.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'done', $ct).Wait(); exit 0 }
} else {
    $targetRows = $rowIds.ToArray()
}
# 校验导出图是否为"未渲染的空位图"：空白占位图颜色数极少、几乎全白；
# 真实截图颜色丰富。给模型一张空白图会误导诊断，所以宁可重试/报失败。
function Test-ImageHasContent([string]$file) {
    try {
        Add-Type -AssemblyName System.Drawing -ErrorAction Stop
        $bmp = [System.Drawing.Bitmap]::FromFile($file)
        try {
            $w = $bmp.Width; $h = $bmp.Height
            $stepX = [Math]::Max(1, [int]($w / 24))
            $stepY = [Math]::Max(1, [int]($h / 24))
            $colors = New-Object 'System.Collections.Generic.HashSet[int]'
            $nonWhite = 0; $total = 0
            for ($y = 0; $y -lt $h; $y += $stepY) {
                for ($x = 0; $x -lt $w; $x += $stepX) {
                    $c = $bmp.GetPixel($x, $y)
                    [void]$colors.Add($c.ToArgb())
                    $total++
                    if ($c.R -lt 245 -or $c.G -lt 245 -or $c.B -lt 245) { $nonWhite++ }
                }
            }
            $ratio = if ($total -gt 0) { $nonWhite / $total } else { 0 }
            return @{ ok = ($colors.Count -ge 20 -and $ratio -ge 0.05); colors = $colors.Count; ratio = [math]::Round($ratio, 3) }
        } finally { $bmp.Dispose() }
    } catch {
        # 没有 System.Drawing 时退化为按体积判断
        return @{ ok = ((Get-Item $file).Length -gt 3000); colors = -1; ratio = -1 }
    }
}

# ---------- 定点导出 ----------
# WPS 惰性渲染：可视区外的 DISPIMG 导出为空。必须先 Activate sheet + ScrollRow 滚动 + Select 单元格再导。
# 滚动窗口：每次把目标行滚到屏幕上部（ScrollRow = r-2），等渲染后再 ToImageDataURL。
# 每行最多重试 3 次（渲染可能需要更久），三次都拿到空位图就判失败、不写清单。
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$manifest = @()
$i = 0
foreach ($r in $targetRows) {
    $i++
    $addr = "$ImageCol$r"
    $file = Join-Path $OutDir ("sheet{0}_r{1}.png" -f $SheetIndex, $r)
    $saved = $false
    for ($attempt = 1; $attempt -le 3 -and -not $saved; $attempt++) {
        $jsExport = "(async () => { const app = window.WPSOpenApi.EtApplication(); const sh = await app.Sheets.Item($SheetIndex); await sh.Activate(); const win = await app.ActiveWindow; win.ScrollRow = Math.max(1, $r - 2); await new Promise(x => setTimeout(x, 900)); const rng = await sh.Range('$addr'); await rng.Select(); await new Promise(x => setTimeout(x, 1200)); const d = String(await rng.ToImageDataURL()); return d.split(',')[1] })()"
        try {
            $b64 = Invoke-Js $ws $ctxId $jsExport (100 + $i * 10 + $attempt)
            [IO.File]::WriteAllBytes($file, [Convert]::FromBase64String($b64))
            $q = Test-ImageHasContent $file
            if ($q.ok) {
                $saved = $true
                $manifest += [pscustomobject]@{ sheet = $SheetIndex; row = $r; cell = $addr; file = $file }
                Write-Host ("  [{0}/{1}] {2} -> {3}KB（颜色 {4}，非白 {5:P0}）" -f $i, $targetRows.Count, $addr, [math]::Round((Get-Item $file).Length / 1KB), $q.colors, $q.ratio)
            } else {
                Write-Host ("  [{0}/{1}] {2} 第{3}次拿到空位图（颜色 {4}，非白 {5:P0}），重试" -f $i, $targetRows.Count, $addr, $attempt, $q.colors, $q.ratio)
                Start-Sleep -Milliseconds 1500
            }
        } catch {
            Write-Host ("  [{0}/{1}] {2} 第{3}次失败: {4}" -f $i, $targetRows.Count, $addr, $attempt, $_.Exception.Message)
            Start-Sleep -Milliseconds 800
        }
    }
    if (-not $saved) {
        Remove-Item $file -Force -ErrorAction SilentlyContinue
        Write-Host ("  [{0}/{1}] {2} 导出失败：页面未渲染出图片（可加 -Visible 或检查页面是否被遮挡）" -f $i, $targetRows.Count, $addr)
    }
    Start-Sleep -Milliseconds 300
}
$ws.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'done', $ct).Wait()

# 导出清单（auto_fix 主流程按 sheet+row 关联问题）
$manifestFile = Join-Path $OutDir ("manifest_sheet{0}.json" -f $SheetIndex)
$manifest | ConvertTo-Json | Out-File $manifestFile -Encoding utf8
Write-Host ("完成：{0}/{1} 张 -> {2}（清单: {3}）" -f ($manifest.Count), $targetRows.Count, $OutDir, $manifestFile)
