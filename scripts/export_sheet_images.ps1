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
    [string]$UrlRegex = 'eda962f0'
)

$ErrorActionPreference = 'Stop'
$ct = [Threading.CancellationToken]::None

# -File 模式下数组参数会拼成字符串，统一按逗号解析
$Rows = @($Rows); $RowsVals = @(); if ($Rows -is [array] -and $Rows.Count -gt 0 -and "$($Rows[0])" -ne "") { $RowsVals = $Rows } elseif ($Rows -is [string]) { if ($Rows -match "[,\s]") { $RowsVals = [regex]::Split($Rows, "[,\s]+") } elseif ($Rows -ne "") { $RowsVals = @($Rows) } }; $Rows = @(); foreach ($v in $RowsVals) { if ("$v".Trim() -ne "") { $Rows += [int]("$v".Trim()) } }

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
$tabs = (Invoke-RestMethod 'http://127.0.0.1:9222/json/list') | Where-Object { $_.type -eq 'page' -and $_.url -match $UrlRegex }
if (-not $tabs) { throw "未找到表格页" }
$ws = New-Object System.Net.WebSockets.ClientWebSocket
$ws.ConnectAsync([Uri]"ws://127.0.0.1:9222/devtools/page/$(($tabs | Select-Object -First 1).id)", $ct).Wait()
$ctxs = Get-ExecutionContexts $ws 1
$ctxId = ($ctxs | Where-Object { $_.origin -match 'clouddrive-sia' -and $_.auxData.type -eq 'default' } | Select-Object -First 1).id
if (-not $ctxId) { throw "未找到 office-iframe 上下文" }

# ---------- 自动探测（未指定 Rows 时）：只扫 ImageCol 一列，Text 含 DISPIMG 即命中 ----------
$targetRows = @()
if (@($Rows | Where-Object { "$_" -ne "" }).Count -eq 0) {
    Write-Host "未指定行号，探测 $ImageCol 列全部 DISPIMG..."
    $jsProbe = "(async () => { const app = window.WPSOpenApi.EtApplication(); await window.WPSOpenApi.documentReadyPromise; const sh = await app.Sheets.Item($SheetIndex); const shName = String(await sh.Name); const ur = await sh.UsedRange; const rows = Number(await ur.Rows.Count); const found = []; for (let r = 2; r <= Math.min(rows, 300); r++) { const rng = await sh.Range('$ImageCol' + r); const t = String(await rng.Text); if (t.includes('DISPIMG')) { found.push(r) } } return JSON.stringify({sheet: shName, rows: rows, found: found}) })()"
    $info = Invoke-Js $ws $ctxId $jsProbe 10 | ConvertFrom-Json
    $targetRows = [int[]]$info.found
    Write-Host ("sheet: {0}  数据行: {1}  DISPIMG: {2} 张" -f $info.sheet, $info.rows, $targetRows.Count)
    if ($targetRows.Count -eq 0) { Write-Host "无截图"; $ws.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'done', $ct).Wait(); exit 0 }
} else {
    $targetRows = [int[]]$Rows
}
# ---------- 定点导出 ----------
# WPS 惰性渲染：可视区外的 DISPIMG 导出为空。必须先 Activate sheet + ScrollRow 滚动 + Select 单元格再导。
# 滚动窗口：每次把目标行滚到屏幕上部（ScrollRow = r-2），等渲染后再 ToImageDataURL。
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$manifest = @()
$i = 0
foreach ($r in $targetRows) {
    $i++
    $addr = "$ImageCol$r"
    $jsExport = "(async () => { const app = window.WPSOpenApi.EtApplication(); const sh = await app.Sheets.Item($SheetIndex); await sh.Activate(); const win = await app.ActiveWindow; win.ScrollRow = Math.max(1, $r - 2); await new Promise(x => setTimeout(x, 700)); const rng = await sh.Range('$addr'); await rng.Select(); await new Promise(x => setTimeout(x, 500)); const d = String(await rng.ToImageDataURL()); return d.split(',')[1] })()"
    try {
        $b64 = Invoke-Js $ws $ctxId $jsExport (100 + $i)
        $file = Join-Path $OutDir ("sheet{0}_r{1}.png" -f $SheetIndex, $r)
        [IO.File]::WriteAllBytes($file, [Convert]::FromBase64String($b64))
        $ok = (Get-Item $file).Length -gt 0
        if ($ok) {
            $manifest += [pscustomobject]@{ sheet = $SheetIndex; row = $r; cell = $addr; file = $file }
            Write-Host ("  [{0}/{1}] {2} -> {3}KB" -f $i, $targetRows.Count, $addr, [math]::Round((Get-Item $file).Length / 1KB))
        } else {
            Write-Host ("  [{0}/{1}] {2} 空图（渲染失败）" -f $i, $targetRows.Count, $addr)
        }
    } catch {
        Write-Host ("  [{0}/{1}] {2} 失败: {3}" -f $i, $targetRows.Count, $addr, $_.Exception.Message)
    }
    Start-Sleep -Milliseconds 300
}
$ws.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'done', $ct).Wait()

# 导出清单（auto_fix 主流程按 sheet+row 关联问题）
$manifestFile = Join-Path $OutDir ("manifest_sheet{0}.json" -f $SheetIndex)
$manifest | ConvertTo-Json | Out-File $manifestFile -Encoding utf8
Write-Host ("完成：{0}/{1} 张 -> {2}（清单: {3}）" -f ($manifest.Count), $targetRows.Count, $OutDir, $manifestFile)
