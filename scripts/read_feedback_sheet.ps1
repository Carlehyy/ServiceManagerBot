#requires -Version 5.1
<#
.SYNOPSIS
  读取 EA 版本问题反馈表（OneBox 在线表格）的内容。
  前提：Edge 已带 --remote-debugging-port=9222 启动，且表格页已打开并加载完成。
  详见 docs/feedback-sheet-access.md
.EXAMPLE
  .\read_feedback_sheet.ps1                          # 读活动 sheet 全部 UsedRange（CSV 输出到 stdout）
  .\read_feedback_sheet.ps1 -SheetName 23版本之前-问题收集
  .\read_feedback_sheet.ps1 -UrlRegex 'eda962f0'     # 指定表格链接关键字
#>
param(
    [string]$UrlRegex = 'eda962f0',        # 分享链接中的唯一关键字
    [string]$SheetName = '',               # 为空则用活动 sheet
    [string]$OutCsv = '',                  # 可选：结果另存 CSV 路径
    [int]$CdpPort = 9222                   # 浏览器调试端口（与 auto_fix.ps1 保持一致）
)
$baseUrl = "http://127.0.0.1:$CdpPort"

$ErrorActionPreference = 'Stop'
$ct = [Threading.CancellationToken]::None

# ---------- 最小 CDP 客户端 ----------
function Invoke-Cdp($ws, [int]$Id, [string]$Method, $Params) {
    $obj = @{ id = $Id; method = $Method }
    if ($null -ne $Params) { $obj.params = $Params }
    $json  = $obj | ConvertTo-Json -Depth 12 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, $ct).Wait()

    $ms  = New-Object IO.MemoryStream
    $buf = New-Object byte[] 4194304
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

# Runtime.enable 并捕获 executionContextCreated 事件（事件随 enable 响应一起推送）
function Get-ExecutionContexts($ws, [int]$Id) {
    $obj = @{ id = $Id; method = 'Runtime.enable' }
    $json  = $obj | ConvertTo-Json -Depth 12 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, $ct).Wait()

    $ctxs = New-Object System.Collections.Generic.List[object]
    $ms  = New-Object IO.MemoryStream
    $buf = New-Object byte[] 4194304
    while ($true) {
        $res = $ws.ReceiveAsync([ArraySegment[byte]]::new($buf), $ct).Result
        $ms.Write($buf, 0, $res.Count)
        if ($res.EndOfMessage) {
            $text = [Text.Encoding]::UTF8.GetString($ms.ToArray()); $ms.SetLength(0)
            $parsed = $text | ConvertFrom-Json
            if ($parsed.method -eq 'Runtime.executionContextCreated') {
                $ctxs.Add($parsed.params.context)
            }
            if ($parsed.id -eq $Id) { return $ctxs }
        }
    }
}

function Invoke-Js($ws, [int]$CtxId, [string]$Js, [int]$Id = 1) {
    $b64  = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Js))
    $expr = "eval(atob('$b64'))"
    $resp = Invoke-Cdp $ws $Id 'Runtime.evaluate' @{
        expression    = $expr
        contextId     = $CtxId
        returnByValue = $true
        awaitPromise  = $true
    }
    if ($resp.result.exceptionDetails) {
        throw "JS error: $($resp.result.exceptionDetails.exception.description)"
    }
    return $resp.result.result.value
}

# ---------- 1. 找表格 tab ----------
$tabs = (Invoke-RestMethod "$baseUrl/json/list") |
    Where-Object { $_.type -eq 'page' -and $_.url -match $UrlRegex }
if (-not $tabs) { throw "未找到匹配 '$UrlRegex' 的表格页，请确认浏览器($CdpPort) 已打开该链接" }
$tabId = ($tabs | Select-Object -First 1).id
Write-Host "[1/3] 找到表格页 tab: $tabId"

$ws = New-Object System.Net.WebSockets.ClientWebSocket
$ws.ConnectAsync([Uri]"ws://127.0.0.1:$CdpPort/devtools/page/$tabId", $ct).Wait()

# ---------- 2. 定位 clouddrive-sia 执行上下文 ----------
$ft = Invoke-Cdp $ws 1 'Page.getFrameTree' $null
$frames = New-Object System.Collections.Generic.List[object]
function Add-Frames($node) {
    if ($node.frame) { $frames.Add($node.frame) }
    if ($node.childFrames) { foreach ($c in $node.childFrames) { Add-Frames $c } }
}
Add-Frames $ft.result.frameTree
Write-Host "[2/3] frame 树共 $($frames.Count) 个，定位 office-iframe..."

$officeFrame = $frames | Where-Object { $_.url -match 'clouddrive-sia\.huawei\.com' } | Select-Object -First 1
if (-not $officeFrame) { throw "未找到 clouddrive-sia 的 office-iframe（表格可能未加载完成）" }

# 跨域 iframe 与主页面同进程但无独立 CDP target，须用其【默认】执行上下文。
# 注意不能用 Page.createIsolatedWorld —— 隔离世界拿不到页面 JS 对象（WPSOpenApi）。
# 用 Runtime.enable 推送的 executionContextCreated 事件找 origin 匹配的 default context。
$ctxs = Get-ExecutionContexts $ws 2
Write-Host "      共 $($ctxs.Count) 个执行上下文"
$targetCtx = $ctxs | Where-Object { $_.origin -match 'clouddrive-sia\.huawei\.com' -and $_.auxData.type -eq 'default' } | Select-Object -First 1
if (-not $targetCtx) { throw "未找到 clouddrive-sia 的默认执行上下文（表格可能未加载完成）" }
$ctxId = $targetCtx.id
Write-Host "      office-iframe contextId: $ctxId"

# ---------- 3. 读 UsedRange ----------
# 注意：WPS API 全异步代理，每层属性都要 await；Text 取显示值
$js = @'
(async () => {
  const app = window.WPSOpenApi.EtApplication();
  await window.WPSOpenApi.documentReadyPromise;

  let sh;
  const wantName = "__SHEETNAME__";
  if (wantName) {
    const cnt = Number(await app.Sheets.Count);
    for (let i = 1; i <= cnt; i++) {
      const s = await app.Sheets.Item(i);
      if (String(await s.Name) === wantName) { sh = s; break; }
    }
    if (!sh) throw new Error('sheet not found: ' + wantName);
  } else {
    sh = await app.ActiveSheet;
  }
  const shName = String(await sh.Name);

  const ur   = await sh.UsedRange;
  const rows = Number(await ur.Rows.Count);
  const cols = Number(await ur.Columns.Count);
  const data = [];
  for (let r = 1; r <= rows; r++) {
    const row = [];
    for (let c = 1; c <= cols; c++) {
      row.push(String(await (await ur.Cells.Item(r, c)).Text));
    }
    data.push(row);
  }
  return JSON.stringify({ sheet: shName, rows: rows, cols: cols, data: data });
})()
'@
# 命令行中文参数在 PS5.1 下可能被错误编码；统一转成 \uXXXX 转义嵌入 JS，绕开编码链路
function ConvertTo-JsUnicode([string]$s) {
    $sb = New-Object Text.StringBuilder
    foreach ($ch in $s.ToCharArray()) {
        if ([int]$ch -gt 127) { [void]$sb.Append('\u{0:x4}' -f [int]$ch) } else { [void]$sb.Append($ch) }
    }
    $sb.ToString()
}
$js = $js.Replace('__SHEETNAME__', (ConvertTo-JsUnicode $SheetName))
Write-Host "[3/3] 读取 UsedRange..."
$value = Invoke-Js $ws $ctxId $js 999
$ws.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'done', $ct).Wait()

$parsed = $value | ConvertFrom-Json
Write-Host ("sheet: {0}  rows: {1}  cols: {2}" -f $parsed.sheet, $parsed.rows, $parsed.cols)

function To-CsvLine($row) {
    ($row | ForEach-Object { '"' + ($_ -replace '"', '""') + '"' }) -join ','
}

$sb = New-Object Text.StringBuilder
[void]$sb.AppendLine((To-CsvLine $parsed.data[0]))
for ($i = 1; $i -lt $parsed.data.Count; $i++) {
    $isBlank = @($parsed.data[$i] | Where-Object { $_ -ne '' }).Count -eq 0
    if ($isBlank) { continue }   # 跳过整行空行
    [void]$sb.AppendLine((To-CsvLine $parsed.data[$i]))
}
$csv = $sb.ToString()
if ($OutCsv) { [IO.File]::WriteAllText($OutCsv, $csv, (New-Object Text.UTF8Encoding $true)); Write-Host "已保存: $OutCsv" }
$csv
