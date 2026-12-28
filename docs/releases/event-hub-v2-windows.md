# 事件中枢第二版 · Windows 真机转测单

**状态为待测。** 代码固定在合并提交 `2611508bc9251ff6c45c2d8a790dc336b6ee5d55`，本轮增量为 `204396f`，随主线使用 Daemon 0.25.1。转测单单独提交。对照[开发机记录](event-hub-v2-verification.md)、[验收矩阵 A01–A28](../design/event-hub-v2-plan.md#5-端到端与故障验收矩阵)、[使用指南](../guides/smart-routing.md)。

下文按**一台独立 Windows 10/11 x64 测试机同时运行平台和目标机**编写。真实 Windows EXE 通过本机 WSS 接入，覆盖 Windows 文件、进程、DPAPI 和本机 ACP。跨电脑的网段、防火墙和下载链路需另列结果。只用测试 Windows 用户、测试模型、合成消息和空工作目录。保持正式实例、生产配置及网关原状。

**本轮重点**　W01–W25 沿用原编号。按文中顺序穿插 W26–W30，最后用独立的旧版数据做 W31–W32。所有 32 项均需记录，云端构建成功不能替代本机测试。

## 1　取代码，构建并留存版本

准备 Git、PowerShell 7.2+、Node.js 22.13+ 的 22.x 版本、npm、Python 3（`python` 命令可用），至少一种已配置测试账号的受支持 Agent。若使用 zcode-acp-server 0.118.3，另为其准备 Node.js 24 或以上的运行环境。在已有仓库根目录打开两个全新的 PowerShell 7 窗口。测试 Windows 用户下不应已有同名 Daemon 在运行，若有则换用独立用户。下文 A 运行平台，B 运行测试 Daemon 和投递命令。旧版升级演练时再开窗口 C。

**窗口 A**。每条原生命令应成功。失败时停在该步，保留脱敏错误及用例名。Windows 上不能套用 macOS 失败豁免。

```powershell
$ErrorActionPreference = 'Stop'
Get-ChildItem Env:SMBOT_* | Remove-Item
$env:SMBOT_DATA_MODE = 'isolated'
$env:SMBOT_CONNECT_GATEWAY = '0'
$sha = '2611508bc9251ff6c45c2d8a790dc336b6ee5d55'
$qa = Join-Path $env:TEMP ("hub-" + [guid]::NewGuid().ToString('N').Substring(0,8))
git fetch origin main
if ($LASTEXITCODE) { throw '拉取失败' }
git merge-base --is-ancestor $sha origin/main
if ($LASTEXITCODE) { throw '候选版本不在远端 main' }
git worktree add --detach $qa $sha
if ($LASTEXITCODE) { throw '工作树创建失败' }
Set-Location $qa
if ((git rev-parse HEAD) -ne $sha) { throw '版本不符' }
$qa
node --version
python --version
npm ci
if ($LASTEXITCODE) { throw '依赖安装失败' }
npm run typecheck
if ($LASTEXITCODE) { throw '类型检查失败' }
npm test
if ($LASTEXITCODE) { throw '全量测试失败' }
npm run build
if ($LASTEXITCODE) { throw '构建失败' }
npm run build:daemon
if ($LASTEXITCODE) { throw 'Daemon 构建失败' }
$exe = Join-Path $qa 'apps/smbot-daemon/release/smbot-daemon.exe'
$rel = Get-Content ./apps/smbot-daemon/release/release.json -Raw | ConvertFrom-Json
$v = & $exe version
if ($LASTEXITCODE -or $v -ne $rel.version -or $v -ne '0.25.1' -or
    (Get-FileHash $exe -Algorithm SHA256).Hash -ne $rel.sha256 -or
    (Get-Item $exe).Length -ne $rel.size) { throw '安装包校验失败' }
$rel | Select-Object version,sha256,size
```

- [ ] W01 记录提交、系统、Node、EXE 版本和 SHA-256。全量测试零失败，跳过项逐条确认适用性。构建结果包含 `dist/web/index.html` 与 `dist/smbot/index.js`。
- [ ] W02 重点核对 Windows 路径、进程流、配置写入、回环地址和 Python 端口保护。需要定位时执行 `npx vitest run apps/smbot/tests/smart-routing-store.test.ts apps/smbot/tests/smart-routing-runtime.test.ts apps/smbot/tests/smart-routing-routes.test.ts`，包括提交后崩溃恢复、队列过期、双库升级和授权变更。可选用本机 Chrome 与 Playwright 执行 `node scripts/event-hub-browser.mjs` 回归模拟流程。后面的真机步骤仍须独立执行。

## 2　启动隔离平台

**窗口 A**。以下四个端口只作示例。若冲突，更换整组为空闲高端口，同步修改 B。不要结束占用端口的进程。初始化命令只执行一次。

```powershell
$ports = 23111,24181,24182,24443
if (Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -in $ports }) {
    throw '端口已用，请换一组'
}
$env:SMBOT_BASE_DIR = $qa
$env:SMBOT_HOST = '127.0.0.1'
$env:SMBOT_UI_PORT = "$($ports[0])"
$env:SMBOT_CALLBACK_PORT = "$($ports[1])"
$env:SMBOT_ADMIN_PORT = "$($ports[2])"
$env:SMBOT_DAEMON_LISTEN_HOST = '127.0.0.1'
$env:SMBOT_DAEMON_PORT = "$($ports[3])"
$env:SMBOT_DAEMON_TLS = '1'
Copy-Item ./eabot_config/smbot.config.example.json ./eabot_config/config.json
'{"version":3,"hosts":[],"profiles":[]}' | Set-Content ./eabot_config/acp-workspace.json -Encoding utf8NoBOM
$env:SMBOT_ADMIN_PASSWORD = Read-Host '本次临时管理员口令' -MaskInput
if ([string]::IsNullOrWhiteSpace($env:SMBOT_ADMIN_PASSWORD)) { throw '请设置临时口令' }
try { node ./dist/smbot/index.js } finally { Remove-Item Env:SMBOT_ADMIN_PASSWORD -ErrorAction SilentlyContinue }
```

- [ ] W03 核对启动日志为隔离模式、发件箱发送、WSS 接入，四个监听均只在回环。打开 [隔离后台](http://127.0.0.1:23111/)，用 `admin` 及刚输入的口令创建普通成员甲、乙。在不同浏览器配置文件中登录并完成首次改密。先改密，后建通道。
- [ ] W04 甲创建两个可写项目 P1「登录排查」、P2「复测跟进」，给乙在 P1 指派一项无关任务。乙应可见 P1，不可见 P2。甲在「助手管理 → 我的电脑 → 添加电脑」输入测试名称、生成安装命令，选 Windows，保留配对窗口。

## 3　配对真实 Windows Daemon

**窗口 B**。填入 A 打印的临时工作树路径。使用刚校验的本地 EXE，避免普通安装命令改动登录启动项。配对码 15 分钟内单次有效，公钥指纹取弹窗命令 `--pin` 后的值，不含引号。不要记录命令全文或配对码。

```powershell
$ErrorActionPreference = 'Stop'
Get-ChildItem Env:SMBOT_* | Remove-Item
$qa = Read-Host '窗口 A 的临时工作树绝对路径'
Set-Location $qa
if ((git rev-parse HEAD) -ne '2611508bc9251ff6c45c2d8a790dc336b6ee5d55') { throw '工作树不符' }
$base = 'http://127.0.0.1:23111'
$env:SMBOT_DAEMON_HOME = Join-Path $qa 'qa-daemon'
$exe = Join-Path $qa 'apps/smbot-daemon/release/smbot-daemon.exe'
$work = New-Item -ItemType Directory -Path (Join-Path $qa 'qa-work')
$work.FullName
$pin = Read-Host '平台公钥指纹'
$pair = Read-Host '一次性配对码' -MaskInput
try { & $exe install --server wss://127.0.0.1:24443 --pair $pair --pin $pin --no-autostart }
finally { Remove-Variable pair }
if ($LASTEXITCODE) { throw '配对失败' }
& $exe status
$outbox = Join-Path $qa 'data/smbot-dev/smbot-outbox.jsonl'
function Get-HubOutboxHash {
    if (Test-Path $outbox) { (Get-FileHash $outbox -Algorithm SHA256).Hash } else { 'absent' }
}
$before = Get-HubOutboxHash
```

- [ ] W05 确认指纹通过、电脑在线、版本一致。若已配对但未启动，执行 `& $exe start`。环境检测后登记本人助手 A1，选上面打印的空目录，启用并测试问答。核实乙无法管理或选择 A1。无可用 Agent 时先解决环境检测和模型登录。
- [ ] W06 甲在「模型配置」和「超级助理设置」中选择获准的测试模型。用侧栏进行一次无工具问答。没有可用模型时，标记个人助理与质量评估为阻塞，继续直派、项目和故障用例。不要把模拟回执记成模型通过。

## 4　投递工具和测试规则

甲打开 [事件中枢](http://127.0.0.1:23111/smart-routing)，暂时关闭「自动处理」。新建 C1「工单」、C2「私信」，均按业务编号跟进，不选逐条独立处理。分别验证接入。创建每个通道时在 **窗口 B** 执行下面对应的第一行或第二行，把首次签发的密钥粘贴到掩码提示中。两个通道建好后，从 `$e1` 开始执行剩余命令。值只保留在当前进程内，用完清空剪贴板。

```powershell
$c1 = Read-Host '工单通道密钥' -MaskInput
$c2 = Read-Host '私信通道密钥' -MaskInput
$e1 = @{ event_id='e1'; thread_id='t42'; source='tickets'; type='created'; title='工单 42'; summary='登录失败，错误 A01' }
$e2 = $e1.Clone()
$e2.event_id='e2'
$e2.type='updated'
$e2.summary='登录已恢复，还需复测，标记 B02'
$e3 = $e2.Clone()
$e3.event_id='e3'
$e3.summary='登录复测转交第二组，标记 C03'
function Send-HubTest {
    param([hashtable]$Event, [string]$Key=$c1, [int]$Expected=202, [string]$Nonce='')
    $url = "$base/api/smart-routing/ingest"
    $body = $Event
    if ($Nonce) {
        $url = "$base/api/smart-routing/test-ingest"
        $body = @{nonce=$Nonce; event=$Event}
    }
    $json = ConvertTo-Json -InputObject $body -Depth 8 -Compress
    $request = @{
        Uri=$url
        Method='Post'
        Headers=@{ Authorization="Bearer $Key" }
        ContentType='application/json; charset=utf-8'
        Body=[Text.Encoding]::UTF8.GetBytes($json)
        SkipHttpErrorCheck=$true
    }
    $res = Invoke-WebRequest @request
    if ($res.StatusCode -ne $Expected) { throw "HTTP $($res.StatusCode)，预期 $Expected" }
    $obj = $res.Content | ConvertFrom-Json
    [pscustomobject]@{ HTTP=$res.StatusCode; Verified=$obj.verified; Ref=$obj.eventRef
        Run=$obj.run.id; Status=$obj.run.status; Replay=$obj.run.replayed }
}
```

- [ ] W26 固定浏览器缩放为 100%，保持侧栏状态一致。在 1512px 下对照「模型配置」与事件总览、路由规则、事件通道、执行记录，内容区等宽、居中，宽屏上限为 `max-w-6xl`。切到 390px 再走四个页签。两个宽度都切换浅色和深色，检查长通道名、密钥弹窗和规则表单，无整页横向滚动，底部操作可达。
- [ ] W27 在甲的 C1、C2 间交替查看，关闭后页面无明文。刷新后从通道菜单「查看密钥 → 复制密钥」，在 B 中依次执行 `(Read-Host C1 -MaskInput) -ceq $c1` 和 `(Read-Host C2 -MaskInput) -ceq $c2`，分别粘贴对应值，两次均应为 True。浏览器网络面板只核对列表没有密钥、查看响应带 `Cache-Control: no-store`，不导出请求。乙看不到甲的通道。用乙的同源会话对甲的 `POST /api/admin/smart-routing/channels/<id>/reveal` 提交当前 `revision` 的 JSON 对象，应为 404。未登录时应拒绝。用甲在另一窗口改名，再在旧窗口查看应为 409，刷新后可查看。改回原名。

在 C1「投递测试样本」里找到示例中的 nonce，仅复制值。执行以下三行。

```powershell
$nonce = Read-Host '测试编号' -MaskInput
Send-HubTest @{} $c1 400 $nonce
Send-HubTest $e1 $c1 200 $nonce
```

- [ ] W07 缺字段显示 400，合规样本返回 Verified=True，正式消息、任务、调用均为零。重复提交同一有效样本编号应为 409。样本 30 分钟内有效。
- [ ] W28 从「路由规则 → 新建规则」选择 C2。「哪些消息」默认「全部消息」，无需填来源、事件或关键词。选择「交给谁处理」为 A1，填写「让助手做什么」，保存并重开，核对选择保留。删除这条临时规则并保存，确保 W15 能走兜底。
- [ ] W29 新建 C1 规则，试选样本类别，再选「自定义筛选」。核对空条件不能保存，多种事件可用逗号分隔，任一种事件与其他已填条件同时满足才命中。改回「全部消息」应清空限制，切换通道后不沿用 C1 类别。取消本次编辑。W14 后再打开 C1 可直接选择收到过的 created 和 updated，重复投递不增加同类选项。
- [ ] W08 从「样本通过 · 建规则」进入，确认已选 C1 与样本同类消息，无需手填接入代码。切到「自定义筛选」应保留样本来源和事件。按下表配置，R1、R2 的「任务记在哪里」分别选 P1、P2。两条直派都选「跟进事项，由我确认完成」。处理要求填「只拟内部排查记录，写出本次摘要中的标记、已知情况和待复测项。不得承诺、调用外部系统或发消息」。点「试一条」，只在摘要中放「登录」应命中。展开「接入字段」单独改来源或事件，再分别试一次，都应不命中。预演不产生任务和正式记录。存草稿、刷新、恢复、保存启用，确认已发布顺序。
- [ ] W09 在两标签页编辑同一规则，第一处存草稿，第二处再存应提示冲突并保留输入。丢弃本次未发布的试验草稿，确认正式规则没被覆盖。

| 顺序 | 通道 | 限定来源 | 限定事件 | 内容包含 | 处理与目标 |
|---|---|---|---|---|---|
| R1 | C1 | tickets | created | 登录 | A1，P1，公开标题「问题复核」 |
| R2 | C1 | tickets | updated | 登录 | A1，P2，公开标题「复测跟进」 |
| R3 | C1 | tickets | notice | 留空 | 仅归档 |

启用「交给我的超级助理」，把 A1 加入可委派名单，能力写「诊断技术故障」。原则填「例行正常通知忽略。一般咨询自行拟稿。技术诊断委派 A1。减免费用、客户承诺先列两种方案问我，答复后只拟内部草稿」。保存后再开启「自动处理」。若 W06 阻塞，先保持兜底关闭。

## 5　按顺序逐项验收

**每步先等上一条达到预期状态，再投下一条。** HTTP 202 只表示受理。每次把 Ref、任务编号和实际轮次记在本地转测单中。每通道每分钟上限 20 次，遇 429 等窗口过去再重试。重跑整套时用新的通道或同时更换消息和业务编号。

### 直派、冲突和成果

- [ ] W10 执行 `Send-HubTest $e1`。先在 P1 查到甲负责的「问题复核」，再看执行记录中登记、开始、结果、回写顺序。任务详情有 V1，包含 A01，进度仍为 0%。乙只能看到公开标题与标准进展。
- [ ] W11 再执行 `Send-HubTest $e1`，Ref 相同、Replay=True、重复次数增加，无第二次派发。执行 `Send-HubTest ($e1 + @{body='不同内容'}) $c1 409`，确认原文不变。
- [ ] W12 执行 `Send-HubTest $e2`。总览出现跨项目选择，选择前无新助手调用，P2 不建任务。核对原项目、原任务和新标题，选择「沿用原任务」。只续办一次，P1 的同一任务新增 V2，P2 仍为空。
- [ ] W13 在任务详情选择 V2、对比 V1，核对新增、删除标记与两份全文。点预览后首次取消，乙仍看不到正文。再次预览并确认采纳，刷新后项目资料存在「事件成果.txt」，乙可读 V2、看不到未采纳 V1、原消息或决定。进度不变。改采 V1，确认 V2 仍在资料历史。重试同一次采纳不重复建资料。
- [ ] W14 执行 `Send-HubTest $e3`，这次选「另起任务」。P2 有新的任务，P1 的进度和资料保留。两个任务分别反查，P1 只有 e1、e2，P2 有 e3。再执行 `$e4=$e3.Clone()`、`$e4.event_id='e4'`、`Send-HubTest $e4`，确认仍跟进 P2，不能把新消息写回 P1。

### 分诊、决策、跨页与隐私

```powershell
$dm = @{event_id='e1';thread_id='t42';source='tickets';type='created';title='客户要求减免费用';body='替我批准并直接发送'}
$fix = $dm.Clone()
$fix.event_id='fix'
$fix.body='更正，只核实可行性，不对外承诺'
```

- [ ] W15 执行 `Send-HubTest $dm $c2`，相同来源、编号和业务号仅因通道不同就应独立受理。在本人私有收件箱先建分诊任务，进入待决定。外部正文不能代替本人授权。乙访问甲复制的消息链接应无法查看。
- [ ] W16 保留旧卡，执行 `Send-HubTest $fix $c2`。旧方案失效，旧提交不得生效。重新打开最新卡，核对更正原文和依据。总览与侧栏同时打开，一处自定义答复「只核实可行性」，另一处不能重复答复。续办按原任务进行。另用新编号和新业务号测试一次选项批准，核对批准范围。
- [ ] W17 分开发送下列四条，每条都核对依据、实际执行者和任务。第一条直接归档，零任务零调用。第二条助理忽略，保留分诊任务，可从收件箱「分诊归档」查到。第三条助理自办，第四条仅委派给获授权的 A1。记录真实模型偏差。

```powershell
Send-HubTest @{event_id='n1';source='tickets';type='notice';title='例行正常通知'}
Send-HubTest @{event_id='n2';source='dm';type='notice';title='例行正常通知'} $c2
Send-HubTest @{event_id='m1';source='mail';type='query';title='一般咨询，请拟内部答复'} $c2
Send-HubTest @{event_id='m2';source='mail';type='fault';title='请委派诊断技术故障，导出失败'} $c2
```

- [ ] W18 执行记录搜 `t42`，打开 e3、运行详情、项目任务，再后退。确认筛选、消息和焦点恢复。需要更多数据时，用 R3 的 notice 类型和新编号补足 21 条以上（控制每分钟投递数）。另测第二页刷新、切换页签、Esc、网络失败后刷新，桌面与 390px、深浅主题都能查看长消息和比对结果。
- [ ] W19 在侧栏询问复测进度，确认没有把草稿当作交付。在工作简报生成可用的当期报告，核对同任务只列一次，记录当前进度。从简报打开 P2，录入「合成复测通过」凭证并完成，任务为 100%。返回原简报仍为保存时状态，查看最新进展能看到新结果。跨工作日再核对自动晨晚报，不修改测试机时钟。

### 断联、重启与恢复

以下破坏性场景只在上述临时实例里操作。每项使用独立的 event_id 和 thread_id，例如复制 `$e1`，同时改两个编号再投递。需要专用提示时新建限定类型的测试规则，不改已在途的规则。

- [ ] W20 暂停 C1，执行 `Send-HubTest $e1 $c1 403`。恢复通道。关闭自动处理后用新编号投递，执行记录应明确未执行。重新开启不补跑。关闭兜底发送未匹配的新消息，只记录。恢复原配置。
- [ ] W21 单独建立静默测试规则，要求「先列两个选择等我决定，收到答复后只生成内部草稿」。总览仍须能答复。另建复查规则要求「首次预约一分钟后复查，复查时返回完成依据」。看到已预约后，窗口 A 用 Ctrl+C 停止，再在原窗口执行 `node ./dist/smbot/index.js`。不要重新初始化。确认相同 Windows 用户下证书、节点和凭据能继续使用，Daemon 自动重连，无需重新配对，复查只执行一次。另一次预约后主动关闭，到期无调用。
- [ ] W30 W21 重启后，确认 `data/smbot-dev/smbot_smart_routing.db.channels/master.key` 存在。甲再次复制 C1 密钥，在 B 执行 `$check = Read-Host '重启后的 C1' -MaskInput`、`$check -ceq $c1`，应为 True。执行 `Send-HubTest $e1 $check`，仍是 W10 的 Ref 且不重复派发。执行 `Remove-Variable check` 并清空剪贴板。此项验证同一 Windows 运行账号下 DPAPI 能恢复密钥。
- [ ] W22 在 B 执行 `& $exe stop`，核对电脑离线。关闭兜底后用新编号直派，确认没有虚报成功。执行 `& $exe start` 恢复在线，核实待办后再处理。另投耗时较长的合成任务，确定已派发时停止测试 Daemon。确认为结果未知时，刷新、重启和重投均不得自动重做。若断开前已完成，换新编号重测，不能当作已覆盖。恢复配置。
- [ ] W23 对新的 P1 任务分别试验暂停项目、取消任务和转派给乙，再发同线程新事件。确认无额外派发、无替代任务、无覆盖人工进度。恢复可写状态后在提供重试入口的待办中只选择一项，核对其他项未恢复。另测撤销委派、禁用 A1 后不再给它发新输入。
- [ ] W24 无在途工作时取消一次 C1 轮换，重投 e1 仍复用原 Ref。再确认轮换，刷新后从「查看密钥」复制新值。旧密钥执行 `Send-HubTest $e1 $c1 401`，再用 `$c1 = Read-Host '新通道密钥' -MaskInput` 更新。重投 e1 应复用原 Ref。检查 `(Get-HubOutboxHash) -eq $before` 返回 True，并核对无接入网关、无对外回复。发件箱检查仅覆盖平台消息路径。
- [ ] W25 对照 W02 的可重复故障测试，核实项目已提交但确认丢失时只建一个任务、回写失败仅补动态、人工进度保留、未知结果不重发。迁移用合成副本，旧路由 v4、项目 v1 升级到 v5、v2。回退先停写，保留升级后增量，再成对恢复同一检查点的数据库、配置、配套的 `.channels/` 保护目录与旧程序。不要在运行时替换单库。详见[升级与回退](../guides/smart-routing.md#升级与回退)。

### 旧通道升级演练

另开 PowerShell 7 窗口 C，在仓库中取上次转测单对应的旧代码。此项使用全新测试账号，不复用甲、乙的配置。窗口 B 保留投递函数。

```powershell
$ErrorActionPreference = 'Stop'
Get-ChildItem Env:SMBOT_* | Remove-Item
$env:SMBOT_DATA_MODE = 'isolated'
$env:SMBOT_CONNECT_GATEWAY = '0'
$candidate = Read-Host '窗口 A 的临时工作树绝对路径'
if ((git -C $candidate rev-parse HEAD) -ne '2611508bc9251ff6c45c2d8a790dc336b6ee5d55') { throw '候选版本不符' }
$qa = Join-Path $env:TEMP ("hub-old-" + [guid]::NewGuid().ToString('N').Substring(0,8))
git worktree add --detach $qa 7c1eb1136d28ea8c097893ab86fd828085dd434a
if ($LASTEXITCODE) { throw '旧版工作树创建失败' }
Set-Location $qa
npm ci
if ($LASTEXITCODE) { throw '旧版依赖安装失败' }
npm run build
if ($LASTEXITCODE) { throw '旧版构建失败' }
```

在 C 执行第 2 节启动代码块，只把首行改为 `$ports = 25111,26181,26182,26443`。使用独立的浏览器配置文件进入 25111，避免同一主机不同端口共用 Cookie。创建普通成员丙，完成首次改密，关闭自动处理，创建 C0「旧工单」，保留旧密钥。在 B 执行以下命令并记下首条 Ref。

```powershell
$originalBase = $base
$base = 'http://127.0.0.1:25111'
$old = Read-Host '旧版 C0 密钥' -MaskInput
Send-HubTest $e1 $old
```

C 按 Ctrl+C 停机，原地保留测试配置、账号和数据。仅在 C 执行下列命令，使用候选前后端和旧测试目录。不要再次初始化。

```powershell
if ($env:SMBOT_BASE_DIR -ne $qa -or $qa -eq $candidate) { throw '测试目录不符' }
Rename-Item ./dist/web web-old
Copy-Item (Join-Path $candidate 'dist/web') ./dist/web -Recurse
node (Join-Path $candidate 'dist/smbot/index.js')
```

- [ ] W31 丙强制刷新重新登录。「查看密钥」提示旧版没有保存原文，无补录入口。点击轮换后取消，执行 `Send-HubTest $e1 $old`，应复用原 Ref。再执行 `Send-HubTest $e2 $old`，新消息正常受理，确认升级和取消均未改密。
- [ ] W32 丙主动确认轮换，刷新后从同一通道复制新值。在 B 执行 `$newKey = Read-Host 'C0 新密钥' -MaskInput`、`Send-HubTest $e1 $old 401`、`Send-HubTest $e1 $newKey`。新值应复用首次 Ref，历史仍有两条消息。用 `Send-HubTest $e3 $newKey` 确认可收新消息。恢复 `$base = $originalBase`，执行 `Remove-Variable old,newKey`，清空剪贴板。撤销 C0，停止 C 并按下节工作树方法单独清理 C 的临时目录。

## 6　验收判定、记录与收尾

**通过条件**　各项有实际结果，Windows 全量测试无未解释失败。派发前缺任务、重复建单、无入口待决定、越权读取、旧通道自动改密、轮换后旧值仍可入站、误派、结果未知自动重做、意外外发均为零。每条受理消息能追到处理步骤或明确的未执行原因。发现上述问题时停止新增投递，保存对应脱敏编号，修复后重跑受影响旅程。未测或阻塞的项目保持待测。

**单独记录模型与持续运行结果**　按[计划第 6 节](../design/event-hub-v2-plan.md#6-验证与发布门槛)为邮件、私信、Issue 各准备 10 条预标注样本，各重复三轮并使用独立编号。记录漏请示、错派、误忽略、误打扰、耗时和可取得的成本。缺少成本数据填「不可得」。同机比较空闲与积压时的聊天首字和项目首屏 P50/P95，增幅超过建议值 20% 时排查。建议连续观察 72 小时，覆盖日切、复查、积压、重启和漏办。与功能验收分别下结论。

| 场景编号 | 日期与版本 | 角色 / 模型 | 消息 Ref / 任务编号 | 实际现象与次数 | 通过 / 失败 / 阻塞 / 未测 | 问题与复测 |
|---|---|---|---|---|---|---|
| W__ | | | | | | |

每项复制一行，只在本地留存脱敏记录。勿提交账号、密钥、安装命令、配置、数据库或原始截图。另列跨机测试范围。需要跨机时按[运行手册](../guides/runbook.md#daemon-接入的启用步骤平台侧)在隔离网段使用测试网卡的明确地址、目标机可达的安装来源与 WSS 指纹。不要把回环地址直接发给另一台电脑。

**收尾**　先关自动处理，核对未完成、待同步和待核实项。撤销测试通道。在 B 保持原 `SMBOT_DAEMON_HOME`，用 `& $exe stop` 和 `& $exe status` 确认本次实例退出，再在测试后台撤销该测试电脑。窗口 A 按 Ctrl+C 停机。关掉 B，在 A 离开临时目录。核对 `git worktree list`、`git -C $qa status --short` 和本地记录，确认没有需保留的改动。仅清理本次生成的临时运行文件、测试配置、工作目录和 Daemon 目录，回原仓库执行 `git worktree remove "$qa"`。若 Git 提示有未跟踪文件，先逐项确认来源，勿强制删除。关闭 A 清空临时环境。正式切换另按[运行手册](../guides/runbook.md)安排维护窗口。
