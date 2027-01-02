# 超级助理个人目录离线备份与恢复

按平台运行目录和数据模式做一次整库备份，恢复到**新运行目录和新的独立工作空间根**。支持同机、同一平台运行身份操作。所有已建立绑定的普通成员一起恢复，包括已停用或待改密的成员。账号启用状态和登录权限仍由账号库决定。

## 准备

- 在维护窗口正常停止平台及其自动拉起机制，保持停服直到备份完成。用平台服务的运行身份执行，使用当前版本的依赖和构建产物。Windows 使用本地固定 NTFS 卷，脚本会检查或创建带受保护 ACL 的目录。版本密钥由原运行身份的 DPAPI 保护，换机或换身份的恢复不在此流程内。
- **另行备份**同一停服时间点的账号库、配置、加密会话和附件及配套密钥。脚本只复制一个数据模式的个人目录原件、回收站、目录索引、历史版本和版本密钥，包含操作回执。此流程适用于已完成索引绑定的实例。
- 备份包含原件和版本密钥。仅保存到受限、加密的存储位置，单独保管脚本返回的清单 SHA-256。不能从待验证的备份重新计算一个值当作可信依据。
- 使用规范的绝对路径。各个新目录的父目录须已存在，备份和新工作空间根本身必须尚未创建。运行目录、备份和恢复根互不嵌套。预留足够空间容纳整份副本及重建索引时的临时数据。

## 备份与验真

在含 `scripts/` 和 `dist/` 的对应版本目录执行。下面以 PowerShell 和 `isolated` 为例，实际使用 `shared` 的实例应将第一条命令中的模式改为 `shared`。

```powershell
$archive = 'D:\Backups\assistant-001'
$result = node scripts/assistant-workspace-backup.mjs backup 'D:\Platform' isolated $archive
if ($LASTEXITCODE -ne 0) { throw 'Backup failed' }
$receipt = $result | ConvertFrom-Json
$receipt
$sha256 = $receipt.sha256
node scripts/assistant-workspace-backup.mjs verify $archive $sha256
if ($LASTEXITCODE -ne 0) { throw 'Verification failed' }
```

备份成功前会核对源目录和账号归属，保留 SQLite 写锁并核验副本。验真会核对独立保存的清单摘要、索引和文件内容，逐条解密历史版本并检查内容摘要。输出的 `members` 是已绑定成员数，`originals` 统计文件和目录，`trash` 统计回收站条目，`snapshots` 统计历史快照。退出码为零才算成功。

## 在新位置演练恢复

1. 用另存的账号备份准备停服状态的新运行目录，确保 `eabot_config/smbot_admin_users.json` 已就位。不要先启动平台，也不要带入旧的工作空间绑定、试用配置或运行记录。每个已绑定成员必须匹配原账号 ID、登录名和创建时间，且具有普通成员角色。新建同名账号不能代替恢复原账号。
2. 从独立可信记录读入 `$sha256`，执行下列命令。即使之前执行过验真，恢复时仍会重复校验。

```powershell
$sha256 = Read-Host 'Saved SHA-256'
$root = 'D:\Volumes\assistant-restored-001'
node scripts/assistant-workspace-backup.mjs restore 'D:\Platform-Recovery' $archive $sha256 $root
if ($LASTEXITCODE -ne 0) { throw 'Restore failed' }
$env:SMBOT_ASSISTANT_WORKSPACE_ROOT = $root
```

3. 恢复会在新副本中重建物理绑定、历史文件对应关系和回收站校验记录，最终只新建对应模式的绑定文件。原卷、账号库和备份保持原样。按[运行手册](runbook.md)在**新运行目录**使用原数据模式和上述环境变量启动隔离实例。演练期间使用独立回环端口，关闭网关。环境变量只对当前 PowerShell 及其子进程生效，正式切换时需在实际服务配置中同步设置。
4. 用授权验收账号刷新个人目录，核对双方同名文件内容、历史下载、回收站还原和账号隔离。物理文件变更后当前版本标识会重新生成，编辑前先刷新。旧操作回执继续保留以防重复执行。演练完成后关闭临时实例。正式切换前保留原运行目录、原卷和原服务参数，要回滚时先停止新实例，再以原配置启动原实例。切换后新增的资料不会自动同步回原卷。

## 失败处理

脚本不会自动停止服务、删除旧绑定、清理暂存文件或覆盖已有目录。检测到运行记录、SQLite 写入或日志、待恢复操作、残留暂存、链接、账号不匹配、密钥失效或校验错误时会失败。先核实实例是否完全停止。若有异常中断，应让支持恢复的服务在原位置完成恢复，再正常停服重试。不要手工丢弃索引、密钥或未完成记录。失败产生的副本保持隔离，排查后换新路径重试，不用失败副本启动服务。
