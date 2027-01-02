# 团队助手配置指南

> 配置化改造（`docs/config-driven-design.md`）落地后的运维手册。
> 目标读者：部署/运维人员。TS 与 Python 共用 `eabot_config/`：`config.schema.json` 的 `access_policy` 已同步现行瘦结构，历史 Python 能力键仍登记在 schema 内供回退；共享 `config.example.json` 保留作旧模板。TS 部署模板用 `eabot_config/smbot.config.example.json`（复制后落盘仍叫 `config.json`），TS 主线现行口径以本文与代码为准。

## 一、配置文件总览

| 文件 | 作用 | gitignore | 变更方式 |
|---|---|---|---|
| `eabot_config/config.json` | 主配置（L0 部署 + L1 策略） | ✅ 是 | 直接编辑 |
| `eabot_config/secrets.json` | 凭据（L0） | ✅ 是 | 直接编辑 |
| `eabot_config/local.json` | 本机覆盖（可选，浅合并） | ✅ 是 | 直接编辑 |
| `eabot_config/config.example.json` | 旧模板（保留，偏 Python 口径） | ❌ 否 | 提交 git |
| `eabot_config/smbot.config.example.json` | TS 主线部署模板（现行字段；复制为 `config.json`） | ❌ 否 | 提交 git |
| `eabot_config/config.schema.json` | 字段定义/类型/默认值（共享；`access_policy` 为现行结构，历史 Python 键保留） | ❌ 否 | 提交 git |
| `eabot_config/acp-agents.json` | 旧机主 ACP 私有登记（已淘汰，仅供迁移输入与回滚备份；运行时不再读取） | ✅ 是 | 不新建；由本期迁移 CLI 先 dry-run 核对 |
| `eabot_config/acp-workspace.json` | 现行 version 3 助手工作区（账号归属 + Daemon 电脑 + ZCode / CodeAgent 3.x / DeepSeek / Codex；不含明文凭据） | ✅ 是 | 后台「助手管理」保存（立即生效），或直接编辑（同一份校验，整文件替换） |
| `eabot_config/acp-nodes.json` | Daemon 节点登记（每台已配对电脑一条：令牌 SHA-256、配对代次、最近在线时间）与升级包签名私钥 | ✅ 是 | 由服务端在配对/撤销/升级时写入，不手工编辑；文件损坏时平台照常启动但 Daemon 功能不可用（页面 `disabledReason` 说明），从备份恢复或删除后让各电脑重新配对 |
| `eabot_config/acp-daemon-tls.json` | 接入监听的平台长期密钥与自签证书（私钥以 PKCS#8 形态经 DPAPI 保护）、证书 PEM、公钥指纹与到期时间 | ✅ 是 | 首次启动自动生成，不手工编辑；请与工作区一起备份，丢失或换 Windows 系统账号后需要全员重新配对 |
| `eabot_config/acp-workspace.example.json` | 预设助手工作区模板（只含占位值） | ❌ 否 | 提交 git |

加载顺序（TS）：`config.json` → `local.json` **浅合并**（同名顶层键整键覆盖，不递归）→ `secrets.json`（凭据按需读取）。
`local.json` 只覆盖开发参数：`access_policy` 与旧群名单键（`group_whitelist`/`group_blacklist`/`group_ids`/`group_member_whitelist`/`group_member_blacklist`）**只认 `config.json`，不受 `local.json` 覆盖**（权限只有一个事实来源）。

> ACP 登记独立于 `config.json`：现行工作区（`acp-workspace.json` version 3）只登记账号归属、Daemon 电脑、白名单预设、工作目录、可选模型和默认电脑标记，写不进启动参数或明文凭据。电脑只能经配对添加，后台不接受手工录入的主机地址或密码。旧 `acp-agents.json` 机主私有登记与 SSH 方式遗留的 `acp-ssh/` 材料已淘汰，只供迁移和回滚。节点令牌、接入证书及企业消息密文分别保存在受保护的独立运行态中，通用配置接口不回显。共享角色只在 `access_policy` 里引用启用管理员账号名下的助手 ID；普通成员个人助手不能进入共享角色。登记格式、配对与绑定规则见 `docs/architecture/local-acp.md`。

### 团队配置

管理员在「团队配置 → 登录页面」保存团队名称，在「团队配置 → 作战地图」发布地图。运行数据保存在 `data/smbot_team.json`，隔离模式使用 `data/smbot-dev/smbot_team.json`。文件不存在时沿用默认名称与内置地图，无需迁移。此项随运行数据备份。读取失败或校验不通过时接口返回 503，拒绝覆盖，登录仍可用。恢复时使用最近一份可用备份。

### 消息通道

成员在后台「助手管理 → 我的通道」配置通道。专用凭据和助手绑定保存在运行数据目录的 `channels/` 中，使用独立密钥。隔离模式与共享模式分开。收发格式和备份步骤见[消息通道指南](message-channels.md)。

电脑和通道历史保存在运行数据目录的 `smbot_operations_history.db`，隔离模式使用 `data/smbot-dev/`。首次启动自动建库，升级自动增建最近处理表。停服后连同同名 WAL 文件一起备份，回退旧版本可保留。每日汇总按北京时间保留含当天在内的 90 天，启动及跨日时清理。每个通道另外保存最近一条处理结果、受理或拒绝时间和用于并发排序的序号，删除通道时清理。历史库不存消息正文、发送人或凭据。统计库不可用时历史接口返回 503，接入及收发继续。恢复可用备份后重启，缺失时段不补算。

| 环境变量 | 缺省 | 说明 |
|---|---|---|
| `SMBOT_MQTT_HOSTS` | 空 | MQTT 默认只允许公网 IPv4 与解析到公网的域名。允许内网 Broker 时，填写逗号分隔的精确 `主机:端口`，例如 `broker.internal:8883`。该设置对所有成员生效，变更后重启平台。 |

### 手机访问

成员账户菜单「远程控制」生成手机账号密码登录链接。电脑已通过平台公网 HTTPS 域名访问时，默认沿用当前域名和端口。电脑使用本机或内网入口时，在平台服务进程设置 `SMBOT_MOBILE_ORIGIN`，例如 `https://team.example.com`，重启服务后重新打开页面。地址必须指向**同一实例**，只允许 HTTPS 域名和可选端口，不填 IP、路径、账号密码、查询串或片段。显式配置无效时停止生成二维码。

该变量只指定二维码目标，不开通网络。使用手机流量需要手机网络能解析并访问该域名，且证书受信任。参见[云端独立 HTTPS 入口](cloud-docker.md#独立-https-入口)。移除该变量并重启可恢复默认行为。

### Daemon 接入（环境变量）

Daemon 0.36.1 使用已有接入地址和凭据，无需另配消息服务。登录「助手管理 → 我的电脑」，点击助手数量查看运行数据与最近指令。执行中和排队数只统计原生任务，并发上限是配置的最高值，本机负载可能使可用名额更少。内存为 Daemon 进程的常驻内存，不含助手子进程。计数从本次进程启动累计，重启后归零。

读数超过一分钟会标为过期，点击「立即采样」请求新读数，每台电脑至少间隔 3 秒。新版为采样预留名额，安装或读写文件时也能采样。离线时无法下发。双方未协商 `controlV2` 时按旧版串行处理，缺少遥测支持时需先升级。

「已接收」表示目标机已登记指令，「已完成」表示 RPC 处理成功。「待核对」表示平台尚未取得最终回执，重连后会自动查询。核对时间是平台收到查询结果的时间。平台不会重发原操作，也不会恢复丢失的返回内容。若核对后仍显示「结果未知」，先到目标电脑确认，再决定是否重新操作。

最近指令最多显示 8 条，包含近半小时内发出、仍待核对或最近半小时核对过的记录。自动 OpenBot 查询只显示最近一次成功和各次失败。记录最长可查 24 小时，重启保留，撤销或重新配对后不再显示旧记录。平台使用配置目录下的 `acp-commands.sqlite` 和 SQLite 辅助文件。请保持该目录持久化、可写且仅供服务访问。记录库故障时平台暂停新 RPC，修复存储后重启服务。

平台经**独立接入监听**与目标机上的 Daemon 通信，默认关闭。以下参数全部是进程环境变量，改完必须重启；与 `config.json` 无关。

| 环境变量 | 缺省 | 说明 |
|---|---|---|
| `SMBOT_DAEMON_LISTEN_HOST` | 不设 | 不设就不启动接入监听，Daemon 功能不可用（其余功能不受影响）。必须是明确的网卡 IP 或主机名，**不允许** `0.0.0.0` / `::` |
| `SMBOT_DAEMON_PORT` | `443` | 接入监听端口；不得与回调 / 管理 / 后台端口冲突 |
| `SMBOT_DAEMON_PUBLIC_HOST` | 等于监听地址 | 写进安装命令的服务器地址：平台 IP 或目标机能解析的计算机名均可（Daemon 认平台靠安装命令里的公钥指纹，不看名字解析） |
| `SMBOT_DAEMON_TLS` | 回环为明文 | 设 `1` / `true` 在回环地址上开 TLS；非回环地址恒为 `wss://` |
| `SMBOT_DAEMON_RELEASE_DIR` | `<运行目录>/apps/smbot-daemon/release` | 安装包目录，须含 `smbot-daemon.exe` 与 `release.json`；运行目录取 `SMBOT_BASE_DIR`，未设时为仓库根 |
| `SMBOT_DAEMON_HTTPS_PROXY_IP`、`SMBOT_DAEMON_HTTPS_PROXY_ORIGIN` | 复用同名后缀的 `SMBOT_WEKNORA_*` 代理配置 | 可信直连代理 IP 与固定 HTTPS 来源。启用后同域下载并用 WSS 连接 UI 入口。任一专用项存在时不混用两组变量，两项均留空关闭公网接入。详见 [云端部署](cloud-docker.md) |
| `SMBOT_DAEMON_DOWNLOAD_ORIGIN` | `http://<后台主机>:<后台端口>` | 安装命令里下载安装包的来源，不含路径 |

- 安装包用 `npm run build:daemon` 构建；平台每次读取都复核 `release.json` 里的 SHA-256 与大小，不一致视为没有安装包。
- 非回环地址首次启动会生成一对平台长期密钥（RSA 2048）并自签一张证书：签发全由 Node 原生 DER 编码完成，不调用 PowerShell / .NET、不写 Windows 证书存储、不需要管理员权限；私钥经 DPAPI CurrentUser 保护后与证书一起存 `eabot_config/acp-daemon-tls.json`。证书有效期 365 天，剩余不足 30 天时用同一把密钥自动重签，公钥指纹不变，续期不需要任何电脑重新配对；只有这个文件丢失、换 Windows 系统账号运行或迁移时没有带走它，才需要全员重新配对。
- 接入监听启动失败（端口被占用、证书生成失败、绑定地址非法）只让 Daemon 功能不可用，页面显示 `disabledReason`，平台其余部分照常服务。
- 目标机侧相关的 `SMBOT_DAEMON_HOME` 只用于把 Daemon 数据目录重定向到临时目录，**仅供测试**，不要在生产目标机上设置。

### 优秀实践帖子与媒体（环境变量）

以下都是进程环境变量，改完必须重启；不设时用缺省。取值单位为 MB，必须是 1 到 1,000,000 之间的整数；写错时忽略该项、沿用缺省，并在启动日志里记下被忽略的变量名。

| 环境变量 | 缺省 | 说明 |
|---|---|---|
| `SMBOT_COMMUNITY_MAX_IMAGE_MB` | `10` | 单张图片上限 |
| `SMBOT_COMMUNITY_MAX_AUDIO_MB` | `50` | 单个音频上限 |
| `SMBOT_COMMUNITY_MAX_VIDEO_MB` | `200` | 单个视频上限 |
| `SMBOT_COMMUNITY_USER_QUOTA_MB` | `2048` | 每个账号的媒体总量上限 |
| `SMBOT_COMMUNITY_TOTAL_QUOTA_MB` | `20480` | 全部帖子的媒体总量上限 |

- 配套附件固定每篇最多 5 份、每份最多 20 MB。附件和上传的封面与正文媒体共用账号及平台配额。封面按图片限制处理。
- 案例、草稿、附件记录、点赞、收藏和评论存放在运行数据目录的 `smbot_community.db`，媒体文件在 `community-media/` 下按编号前两位分目录；都不进配置文件，随运行数据一起备份。
- 帖子删除一小时后回收只有它引用的媒体；上传后一直没有被任何帖子引用的媒体保留 7 天后清理。

### 企业消息主密钥投产限制

- 来源优先级：`SMBOT_ACP_MASTER_KEY`（64 位 hex，或 base64 编码的 32 字节）> `eabot_config/acp-secrets.key`。来源和密钥在投产时确定后不能更换；换钥会使已登记 AK/SK 无法解密，需要成员重新填写。
- Windows 默认密钥文件由 DPAPI CurrentUser 保护，只能由**同一 Windows 账号在同一台机器**解密。更换服务运行账号或迁移机器后，需要成员重新填写 AK/SK；仅复制密文和密钥文件不能绕过这一边界。
- DPAPI 依赖系统自带 PowerShell。服务运行账号无法调用时，必须在**首次登记 AK/SK 之前**配置 `SMBOT_ACP_MASTER_KEY`，不能等已有密文后再换来源。主密钥不得写入页面、命令历史、工单或截图；本期企业消息仍仅登记，不接新的收发。

### 超级助理访问范围

共享模式和隔离模式都向已启用、完成首次改密的普通账号开放超级助理。新增成员正常登录即可使用，无需登记名单或重启服务。旧变量 `SMBOT_PERSONAL_ASSISTANT_MEMBER_IDS` 不再控制访问。停用账号后原会话失效，重新启用同一账号可继续使用原目录。重建账号不能凭相同工号或数字 ID 接管历史数据。

助理使用当前成员的模型、工作空间和获准项目。共享模式不启用开发预览插件。无需更改既有委派、电脑或推送权限。是否改用个人助理处理[事件中枢](smart-routing.md)事项仍由本人选择。

### 超级助理个人目录

无需设置开关。默认根目录为运行目录下的 `data/assistant-workspaces/`，两个数据模式分别使用 `shared/` 和 `isolated/`。如已设置 `SMBOT_ASSISTANT_WORKSPACE_ROOT`，保留原来的独立本地绝对路径。自定义目录必须位于运行目录外，不能是磁盘根、网络共享或运行目录的上级。不要将文件目录放到网站、程序搜索路径或成员可直接访问的共享盘。

旧的 `eabot_config/assistant-workspace-pilot.json` 在升级时用于定位并校验原存储，保留文件和原卷即可。原名单不再限制使用人数。只有 `.disabled` 封存副本时，首次升级使用独立的默认根，不恢复封存数据。两份配置并存、旧配置与自定义根冲突、数据模式或实体不符时，服务拒绝开放目录，不会切到另一个空目录。

Windows 10 和 11 需要本机固定 NTFS、Node 22、Windows PowerShell 5.1、随版本提供的 `scripts/assistant-pilot-volume.ps1` 和锁文件指定的 Koffi。启动时用服务身份为新根创建受保护的 ACL，只允许服务账号、SYSTEM 和本机管理员继承完全控制权。已有根只做校验，失败时不放宽权限。成员在自己电脑的浏览器里访问平台，无需 Windows 子账号。网页管理员不能代查个人目录。能直接访问服务器磁盘的维护者仍拥有其操作系统权限。

服务在 `eabot_config/assistant-workspace.<模式>.json` 保存根、模式子目录和首次使用后的索引实体标识。不要手动改写、移除绑定文件或在不同环境间复用。启动记录 `assistant-workspace-pilot.json.runtime` 仅供[本机验证](runbook.md#一键验证工作空间隔离)，无需备份。遇到身份不明、目录被替换或索引异常时先核对备份与服务日志，避免手工补建。

每个模式的 `index.sqlite` 保存账号归属、随机目录编号、回执、版本索引及加密快照。`versions/master.key` 是快照主密钥。首次访问时按账号分配独立的 `originals/<slot>/`、`trash/<slot>/`、`staging/<slot>/`。全员开放只提供受控文件工具，不接受终端命令，不运行文件、脚本或宏。成员在对话里选用文件时，相关内容可能进入本轮模型和问答记录，仍适用已有的模型与[平台运行](operations.md)约定。

每人原件最多 256 项、64 MiB，历史快照最多 16384 项、256 MiB，回收站最多 512 项、128 MiB，暂存最多 256 项、64 MiB。平台只约束自身发起的写入，外部导入需另行控制容量。相对路径最多 12 层、480 个 UTF-16 单元，单段最多 120。原件仅放普通文件与目录，链接、联接、多硬链接及不支持的格式不参与处理。操作与恢复见[运行手册](runbook.md#个人目录启用与回退)。

### 平台运行

在「平台运行 → 分析设置」选择云端生成服务或热点话题已保存的平台模型即可，无需增加环境变量或重启。公网模型默认仅发送本地提取的固定分类与状态，管理员可为选定模型启用「脱敏语义」分析脱敏问答及必要上下文。向公网模型发送多案例摘要需要单独选择「跨案例分析 → 启用脱敏组分析」，按当前模型保存。启用后自动分配单案与跨案例额度，只需设置每日总上限。默认仅做本地分组，详见[管理员操作与验证](operations.md)。以下可选变量用于整体停用或另接私有推理服务，仅在服务端设置，变更后重启进程。

| 变量 | 约定 |
|---|---|
| `SMBOT_OPERATIONS` | 默认 `1`。设置 `0` 停用采集、后台分析与管理员案例访问。分析设置中的暂停保留单案例试分析 |
| `SMBOT_OPERATIONS_URL` | 完整 OpenAI Chat Completions 地址，含接口路径。只允许 HTTP 或 HTTPS 的回环或 RFC 1918 私有 IPv4 字面地址，拒绝重定向和地址内凭据。容器中的回环指向容器自身 |
| `SMBOT_OPERATIONS_MODEL` | 上述私有服务中的模型标识，须支持非流式文本和 JSON 指令 |
| `SMBOT_OPERATIONS_KEY` | 可选，专用于运行分析。平台用 Bearer 方式传给该端点，不下发浏览器 |

未选择模型或所选模型不可用时保留本地规则与人工复核。请确认私有服务在内部完成推理，模型路由和日志也在允许的处理范围内。运行分析只保存所选模型的引用，不借用个人凭据。不得向仓库、构建日志或成员页面写入部署值。

### 团队热点话题

管理员从「团队配置 → 热点话题」进入。新实例提供预置信源库，初始未选中任何信源，自动采集关闭。普通成员只读发布结果，个人模型配置不参与处理。

日常主要维护信源和查看采集失败的原因。首次启用时，管理员还要提供平台模型密钥、确认团队关注范围和每日调用上限。建议先保留 70 分的精选门槛，检查试跑结果后再调整。关注范围可以写成「优先开发工具升级、智能体可靠性和交付经验，排除营销活动」。平台负责约束摘要长度、核对数字和判断报道关联，管理员无需编写返回格式。复核只评价当前材料，只有匹配到已有报道的 ID 才能归并。

1. 从「信源 → 预置信源库」按名称、方向或域名搜索，可跨组勾选后点「添加所选」。建议先选稀土掘金、博客园、开源中国、美团技术团队。已添加的地址会标记并保留原设置。总开关关闭时，新选的来源默认参与后续自动采集。总开关已打开时，预置来源默认暂停，避免未经试抓就发布。单个信源的参与开关在列表中直接保存。最多配置 40 个来源。
2. 在「采集设置」填写平台模型密钥，确认团队关注范围后保存，再点「测试模型」。展开「高级设置」可切换服务、模型、精选门槛、每日调用上限或旧版入口。默认地址为 `https://open.bigmodel.cn/api/coding/paas/v4`。可选标准 API，系统不会自动更换地址。更换地址需重新填写或清除原凭据。两种服务的用途和额度见[智谱说明](https://docs.bigmodel.cn/cn/coding-plan/faq)。日常模型默认 `glm-5.3-flash`，复核默认 `glm-5.4`。测试、试跑和正式处理共用每日调用上限，默认 100 次，按服务器本地日重置。
3. 保存后点「试抓」检查解析结果，点「试跑」分析第一条有效样本，均不会发布。「立即采集」允许对暂停的信源执行一次正式采集。预置信源每次默认最多处理 3 条，自定义信源默认 10 条，可调至 100 条。订阅响应最多 2 MB，每次检查前 500 条。缺失可信日期或缺少可用内容的记录计入跳过。试抓和试跑只对第一条未撤回样本尝试补采，成功时显示「已补采原文」和媒体数量。
4. 在需要定期更新的信源上打开「参与自动采集」，再到「采集设置」启用自动采集并保存。停用最后一个参与的信源会关闭总开关。后台每分钟检查到期来源，更新间隔为 5 至 1440 分钟。暂停仅停止自动采集，已发布的报道仍可阅读。需要移除时在「内容管理」撤回。修改发布主体或信源用途会影响已有报道的展示和热度。
5. 在「内容管理」按标题、来源或状态查找报道。点「管理」可调整标题、摘要和团队价值后发布、切换精选、撤回、拆分、并入本页其他已发布事件或重新分析。重新分析会发起新请求。预算耗尽的条目在次日再次采集到时可以续办。模型失败、归组不确定或需要核实的内容请检查待处理记录。在「采集设置 → 高级设置」开启「社区回退到旧版 AI Hot」并保存可恢复旧入口，保留本地数据。

**自动校验与恢复**

- 初评输出截断、格式不合要求或连接短暂中断时，平台缩短材料并重试一次，优先交给已配置的复核模型。复核遇到同类故障也最多重试一次。首次由另一模型接手时，临界分数和关联候选由日常模型独立复核。认证失败和限流不会触发连续重试。每次请求均受每日额度约束。
- 平台逐项对照本篇标题与正文中的数字，兼容全角字符、千位分隔符和百分号空格，完整版本号与百分比单独核对。英文「95.6 percent」与「95.6%」等价，不能写成「95.6 倍」。数字检查只能确认原文出现过该数值。发现缺乏依据的数字时，只请求一次文案修订，保持分数和事件归属。仍不通过时，主题回退到「团队动态」，团队价值留空。已通过的字段保留。
- 如果标题或摘要仍是英文，或数字校验失败后需要引用英文原文，平台在额度内额外请求一次中文翻译。只提交原题与正文开头，要求省略数字和版本。译文不能改动评分或事件归属。翻译不可用或未通过校验时保留原题或标明「原文摘录」。
- 信源最近一次的采集结果会列出自动修复条数。旧版因数字、格式或截断搁置的未人工处理条目，下次采集到时自动重新处理一次。材料不足、无法可靠摘录、关联不明或重试后仍无有效判定的内容保留在「待处理」。已撤回的内容不会因此重新发布。

**转载和推广处理**

- 采集时先比较链接和正文。链接忽略常见跟踪参数，保留业务查询和前端路由。足够长的跨站报道还会比较去掉排版差异后的正文片段。仅标题相同不能判定转载。标题中的数字有冲突时不使用近似匹配。
- 对已发布报道的转载，后台保留「重复」记录，跳过模型分析，不重复计热。只有一篇正式报道的事件可以通过同文的任一公开来源筛选。人工拆分的报道保留独立归属。
- 在无认证的公开订阅和补采网页中，平台先排除可识别的广告、订阅套餐、推广按钮和站内推荐，再提取文字和媒体。技术文章中的订阅接口、代码、出处与公开预览保留。无法可靠区分的内容可能仍会出现。
- 原有已发布报道的订阅内容未变时，下一次采集遇到它会补建正文指纹。旧版已补采的公开报道会尝试重新读取一次，失败保留已有正文。这个更新沿用已有摘要和分数，不额外调用模型。已离开订阅列表的旧稿仍可在内容管理中补采。

**热榜与封面**

- 热榜先应用主题和来源筛选，最多展示 10 条最近 48 小时内的内容。多方独立报道的事件优先。余位按单篇评分乘以时间权重排序，权重每 24 小时减半。同一事件只取一条，重复转载和仅计热度的信号不单独上榜。管理员无需设置新参数。
- 对允许补采的公开报道，每篇检查至多 4 张候选图。单张最多读取 4 MiB，限制 2400 万像素，在本机缩图识别二维码，按尺寸、比例和原文顺序挑选封面。不能通过检查的候选图不作封面。未通过检查的图片仍可能作为正文素材保留，独立的公众号推广尾注会被移除。原有已发布的公开稿件再次进入采集范围时，自动复查一次旧封面，不调用模型。

- 无凭据的公网图片会沿用服务进程已有的 HTTP 或 HTTPS 代理（`HTTPS_PROXY` 或 `ALL_PROXY`，遵循 `NO_PROXY`）。未设置时直连。代理须允许对校验后的公网 IP 建立 HTTPS 隧道。内网、带认证的信源、音视频、分段请求和模型调用不使用此图片代理。
- 公开图站独立于订阅、正文和模型管理，无需管理员开启。成员请求公网图片时，单次解析地址和等待响应头共用 2.5 秒预算，下载在 8 秒内完成。封面候选检测单次最多 4.5 秒。掘金临时链接更新时，单次最多等 2 秒，更新任务可继续完成，后续读取共享结果。时间限制均按单次请求计算。
- 同一图站在 1 分钟内连续发生两次连接或临时服务故障，或一次临时故障已耗时至少 2 秒且近一分钟没有成功读取记录，平台就暂时跳过该站。近期有成功读取记录时，单张慢图仅跳过 1 分钟，其他图片仍可加载。探测仍失败时，等待间隔从 5 分钟延长到 15 分钟、60 分钟。遇到限流时考虑原站指定的等待时间，最长 24 小时。单张图片的 403 或 404 不会导致整站暂停。状态在服务重启后保留。
- 期间优先显示有效缓存、同篇其他可用配图、流程图或代码。正文保留图片说明和原文入口。自动采集开启时，后台每分钟可以从最近 100 条记录中选择一张符合条件的已发布图片，探测已到期的图站。只使用已启用的无凭据公网来源。读取旧文章也能按需触发探测。同一图站只放行一个恢复探测，成功后解除限制，不消耗模型额度。无法访问且没有缓存的图片只能等待原站恢复。
- 公开图片按完整地址的摘要作为缓存键。原站明确允许公开缓存且有有效期时，通过检测的候选图及有明确长度的正文图片可在热点数据库中复用。仅提供有效期的公网图，在成员首次加载后只允许同篇报道同一版本复用。单图最多 4 MiB，最多 512 张、合计 128 MiB 图片数据。服务重启后仍可读取，复用期不超过原站剩余有效期和 24 小时。查看时仍检查发布状态、信源和报道版本。内网、带认证、禁止缓存、分段请求不参与复用。

**无代理环境的自动恢复**

- 无需额外配置。直连时，公网订阅、原文和图片在每次请求的总时限内依次尝试最多 4 个通过校验的同域名公网 IPv4 地址。连接失败或迟迟收不到响应头才会切换。一次请求结束后仍遇到临时故障时，允许再试一次。每次重定向均重新校验。公开订阅和原文支持 gzip、deflate 和 Brotli，压缩前后均限 2 MiB。认证错误、限流、指定稍后重试时间的 HTTP 错误不会触发立即重试。
- 平台记录每个无凭据公网来源最近 8 次正式采集的订阅获取和解析结果，重启后保留。到期来源中，上次可用的优先，同组内按最近成功率排序，同等条件下优先国内预置站点和 .cn 域名。内网和带凭据的来源保持原顺序与周期。一次试抓、试跑、补图失败或模型报错均不导致降频。
- 临时网络故障先在本次请求内重试一次，仍然失败时，按 5、15、60 分钟安排下次采集，每次等待不超过设定周期。遇到原站限流或服务不可用并指定等待时间时，按较长的间隔等待，最长 24 小时。
- 连续 4 次失败，或最近 8 次中至少 4 次失败且本次也失败时，系统改为低频探测。首次间隔为设定周期的两倍，最短 2 小时，持续故障逐步延长至 24 小时。管理员可在信源的采集结果中查看等待时间。已发布内容仍可阅读，探测成功当轮即处理内容并恢复设定周期，无需手动重启。暂停来源会停止探测，不再触发成员页的未更新提示。修改订阅地址、格式或字段映射后重新评估。
- 已发布报道因短暂故障未能补采正文或选出封面时，后续采集再次遇到相同内容会尝试补齐，沿用已有摘要和评分。若网络长期无法访问某个站点，平台只能保留已取得的内容和有效期内的缓存。没有可用出口时无法取得该站首次发布的新内容。

**补采公开原文**

公开 RSS 和 Atom 正式报道默认开启「自动补采公开原文」，公开 JSON 可从信源的「高级设置」开启。仅跟随无凭据的公开 HTTPS 报道链接，内网、带令牌、启用同源媒体认证或仅计热度的信源仍使用供稿内容。自动采集遇到新内容时，正文不足 1,200 字符或缺少媒体才尝试补采。仅含标题、时间和链接的公开订阅也可尝试补采。单页上限 2 MB，每次请求限时 8 秒，短暂连接故障最多重试一次。超时、需要登录、只有脚本外壳或正文不足时保留订阅内容。

旧报道可在「内容管理 → 管理 → 操作」选「补采原文（不调用模型）」后保存，保留标题、摘要、团队价值、评分和发布状态。需要按新正文重新评分时另选「重新分析」。关闭补采不会移除原有正文。

「自定义信源」可添加 RSS、Atom 或 JSON 接口，内网只接入全员可读的内容。可在信源的「高级设置」中修改发布主体、用途、更新间隔、每次处理上限和访问令牌。同一机构的多个来源填写相同的发布主体。正式报道可进入成员页面，仅计热度的信号用于归组和计算关注度。公网要求 HTTPS，内网可用无凭据 HTTP。只支持 IPv4。Bearer 令牌默认仅用于订阅请求，勾选「同源媒体使用信源令牌」后同协议、域名、端口的媒体也会携带该令牌。跨站媒体不携带信源凭据。

JSON 可直接返回数组或使用 `items` 数组。列表中每项包含稳定的 `id` 或 `url`、`title`、`publishedAt`（ISO 时间或秒、毫秒时间戳）、`content`（纯文本或 HTML），可选 `image`、`audio`、`video`（链接或链接数组）。更新时沿用原 ID，撤稿时发送相同 ID 和 `withdrawn: true`。默认保留历史，不依据某次列表缺项撤稿。字段映射采用 JSON 对象，值为点分隔路径。例如：

```json
{"items":"data.rows","id":"noticeId","title":"subject","url":"link","publishedAt":"time","content":"body.html","video":"attachments.video"}
```

成员端仅展示受支持的文本、标题、列表、链接、引用、表格、代码、强调与图片、音视频。公网订阅连接短暂中断时可自动重试一次。允许补采的报道会在采集时按顺序探测最多 4 个候选封面，每次检测限时 4.5 秒，校验格式、尺寸和图像内容。优先使用原文图片及同篇备用封面，失败的候选从本次报道中移除。未找到可用图片时，列表可展示最多 6 行原文代码。公网媒体的默认端口 HTTP 链接仅尝试同址 HTTPS。每条至多 20 项媒体，浏览器须支持对应编码，拖动依赖来源的 Range 响应。脚本、第三方播放器和嵌入网页不执行。可识别的哔哩哔哩和 YouTube 嵌入视频提供原站观看链接。掘金图片临时地址过期时可重读原文，按相同域名与路径更新地址，不触发模型。后台只向模型传递选题说明、标题、文本和候选报道摘要。运行库为独立的 `smbot_topics.db`，配置保存在同级受保护的 `smbot_topics.db.settings/`，隔离数据模式与共享模式分开。

### 个人模型配置

普通成员从「配置 → 模型配置」进入。在内容区顶部选择模型类型，窄屏可左右滑动标签。选定类型后，在预设服务商上点「配置」，也可点「自定义服务」。预设地址和模型 ID 是可编辑的示例，请按服务商账号实际可用的模型填写。保存后可编辑、停用或删除服务。停用服务或模型会取消对应首选，重新启用后可重新选择。每种能力最多一个首选，也可以取消。

| 页签 | 可配置内容 |
|---|---|
| 对话模型 | 云端或本地服务、协议、多个模型 ID、上下文窗口、最大输出、思考深度、显示名称、图片输入。OpenAI 兼容接口可选 Chat Completions 或 Responses |
| 向量模型 | 多个向量模型及各自的维度，留空使用默认值 |
| 生成模型 | 图片、视频、3D 可分别开关并填写模型 ID |
| 语音模型 | 语音识别、合成、音色和应用 ID |
| 决策模型 | 技能、工具和团队的决策范围，阈值 0.05 至 0.95，最少工具数 1 至 100 |
| 搜索引擎 | 服务地址、密钥，Google 的搜索引擎 ID 或 Kimi 的区域 |

在「对话模型」点「配置」或「编辑」，每个模型 ID 下可直接调整三项参数，保存后在模型池核对。显示名称、请求接口和图片输入仍在「高级设置」中。编辑其他服务、修改显示名称或首选项、原样保存，均保留已选主备模型。更换服务地址、协议、密钥、模型 ID、列表位置或推理参数，以及停用后重新启用时，请在「超级助理设置」核对并重新选择受影响的模型。相同域名下的同名模型会同时显示服务名称。

- 上下文窗口留空按 32768 Token 估算，最大输出留空按 4096 Token 预留。最大输出须小于窗口，Responses 至少为 16 Token。为系统提示、历史和工具留足输入空间。例如窗口 131072、最大输出 32768。容量不足时可扩大窗口或减少输出。实际生成长度还受模型能力、剩余上下文和超时限制。
- [事件中枢](smart-routing.md)后台处理的回复被截断时，若最大输出留空且上下文足够，单次补试可预留 8192 Token。填写最大输出后，补试也遵守该上限。
- 思考深度可选自动、关闭、低、中、高。自动沿用服务默认值，关闭显式请求禁用。OpenAI 兼容协议按 Chat Completions 或 Responses 传递档位。Anthropic 按模型使用自适应档位或在最大输出内分配思考预算。服务商可能不支持个别档位，遇到参数不兼容可改回自动。
- 智谱官方 Chat Completions 接口使用 `max_tokens` 限制输出。[GLM-5.4、GLM-5.3 和 GLM-5.3-Flash](https://docs.z.ai/api-reference/llm/chat-completion) 强制开启思考，测试和保存时仅接受自动、低或高。DeepSeek 和 Kimi 官方 Chat Completions 地址按各自协议发送输出和思考参数。
- 超级助理按当前调用的模型应用设置，切换到备用模型时重新计算预算。数字员工的 ACP 模型和思考深度由聊天顶栏单独选择。

预设卡片与已保存服务都会显示厂商标识和状态。「未配置」可直接添加，「已配置」表示已登记，不代表连接成功。停用服务或关闭其中全部模型会分别显示「已停用」或「模型均已停用」。云端预设未保存密钥时提示「未填密钥」，Google 搜索还会检查引擎 ID。本地预设允许免密。新保存的预设会记录来源，修改名称和地址后仍能识别。早期配置按名称、地址或模型信息识别，无法识别的自定义服务显示分类图标。

密钥和搜索引擎 ID 留空或只填空格时保留，点「清除」后保存才删除。更换地址或协议需重填或明确清除原凭据。多窗口同时修改时，后保存者需要关闭编辑窗口，在模型池或已配置服务区点「刷新」后重新编辑。

对话和向量服务可在编辑窗口主动「测试」，会发送一条简短请求，可能计费。OpenAI 兼容及 Ollama 接口可获取模型列表，Anthropic 只支持对话测试。对话测试沿用实际对话的接口、思考档位和流式解析，限制测试输出，不带会话记录和工具。仅返回普通 JSON 或流式回复中断的对话服务无法通过测试。向量测试检查返回的数值向量。两项操作只访问公网 IPv4 的 HTTPS 默认端口，超时 15 秒，不跟随跳转。内网和本地地址可以保存，不支持主动探测或云端对话。能从地址直接识别的本地对话服务标为「仅登记」，不能选为首选、主模型或备用模型。使用域名时，连接前仍检查所有解析出的 IPv4 地址。其余四类仅提供配置。

接口要求完成首次改密的普通成员会话，拒绝管理员和 Bearer。每个账号最多 100 个服务，单个服务最多 32 个模型。共享模式保存到 `data/model-config/`，隔离模式保存到 `data/smbot-dev/model-config/`。每个账号一份加密文档，独立主密钥在同目录的 `master.key`，请整体备份。Windows 使用 DPAPI CurrentUser 保护主密钥，非 Windows 为权限 0600 的密钥文件。Windows 验证时在隔离目录用合成密钥保存一条配置，以同一系统账号重启，确认仍能编辑、密钥不回显，再清除并删除。回退旧程序无需迁移数据，保留目录供恢复。

### 个人插件

云端镜像开启清单安装，策略文件由部署方挂载，未登记时不能使用外部目标。可用 `SMBOT_PLUGIN_DEBUG=0`、`SMBOT_PLUGIN_HISTORY=0`、`SMBOT_PLUGIN_CARDS=0` 分别关闭调试、记录查看和助理调用卡片与点选。见 [GitHub 与个人记录](personal-plugin-activity.md)。

隔离模式下设置 `SMBOT_PLUGIN_HTTP_ENABLED=1` 开放 v2 新装与调用，`SMBOT_PLUGIN_HTTP_TARGETS_FILE` 指向服务进程可读的部署方 JSON 策略文件。默认关闭。启动开关变化需重启，策略文件内容在下一次操作时重新校验。文件不含个人令牌。见 [HTTP 个人插件](personal-http-plugins.md)。

隔离开发模式下，`SMBOT_PLUGIN_NOTES_URL` 指定已登记的个人笔记 MCP 服务 HTTPS 端点。未设置时可以安装包，不能启用其笔记工具。凭据由成员单独填写，服务端绑定目标地址。模拟预览会使用独立的离线服务。加密数据存放于 `data/smbot-dev/personal-plugins/`，备份时保留配套密钥。见[个人插件指南](personal-plugins.md)。

### 数字员工文件预览

#### 按需启用在线编辑

单独运行受信任的自托管 ONLYOFFICE Docs，保持 JWT 校验开启。平台和浏览器均需能访问文档服务，文档服务需能访问平台的 `/office-files/`。使用 HTTPS 和独立域名，代理转发 WebSocket、原始 Host、协议和 Authorization。不要把密钥写进仓库。部署前按使用场景确认 [ONLYOFFICE 版本和授权](https://helpcenter.onlyoffice.com/docs/installation/developer/faq)。

| 平台环境变量 | 配置 |
| --- | --- |
| `SMBOT_ONLYOFFICE_URL` | 文档服务器的源地址，含协议和可选端口，不带路径。保存回调提供的下载地址必须同源 |
| `SMBOT_ONLYOFFICE_CALLBACK_ORIGIN` | 文档服务器可访问的平台源地址，不带路径。使用内网地址时，在文档服务器上仅放行所需目标 |
| `SMBOT_ONLYOFFICE_SECRET` | 至少 32 字节的独立随机密钥，与文档服务 JWT_SECRET 一致。回调使用 Authorization Bearer 和 HS256 |

云端 Compose 将以上变量传给平台容器。更新配置后重建平台容器，目标电脑升级 Daemon 至 0.4.4。服务启动后，用助手所有者账号打开合成 DOCX，编辑、保存并重新打开，再模拟另一端改动，确认出现冲突副本。平台只在内存中持有会话，最长 8 小时，原文件读取链接最多有效 2 分钟。保存需要原登录会话和对应助手仍有效，退出账号或重启服务前先等待保存确认。清空上述变量并重启即可恢复只读模式，无需迁移数据库。

#### 只读预览

Office 和 OpenDocument 文件由平台主机上的 LibreOffice 转为 PDF，PDF.js 在浏览器本地显示。Windows 默认查找 `%ProgramFiles%\LibreOffice\program\soffice.com`，macOS 和 Linux 从服务进程的 PATH 查找 `soffice`。非默认安装可将 `SMBOT_SOFFICE` 设为可执行文件绝对路径，重启平台后生效。Docker 运行镜像包含 Writer、Calc、Impress 和中文字体。目标电脑无需为预览安装 Office。

Linux Docker 镜像默认设置 `SMBOT_OFFICE_WARMUP=1`。助手所有者打开数字员工名册或浏览目录时，平台可提前启动一个无文档的 LibreOffice 进程。待机超过两分钟自动清理，使用一次后销毁配置并准备下一次。预启动不读取目标文件，不监听网络端口。设为 `0` 可恢复按需启动。Windows 与 macOS 保持按需启动。

工作空间出现可预览的 Office 或 PDF 文件时，浏览器并行加载 PDF.js 和渲染脚本。构建产物中的 `.gz` 文件应随原文件一起部署。仅带内容哈希的静态资源长期缓存，文档点击后才读取，响应保持 `private, no-store`。在浏览器网络面板查看 Office 预览的 `Server-Timing`，其中 `read` 是分块读取耗时，`convert` 是本地转换耗时，单位均为毫秒。

目录、预览和 ZIP 请求遇到 502、503、504 或建立连接失败时，等待 400 毫秒后自动重试一次。切换目录或关闭预览会取消对应的等待。上传与发送消息不会因此重发。

平台账号需要可写临时目录。每次转换使用独立目录与用户配置，45 秒超时，结束后清理。单个服务进程允许同时处理三个预览或打包请求，其中 Office 转换一次一个。未安装转换器时，PDF、图片和文本仍可预览，原文件仍可下载。

### 数字员工会话上下文（环境变量）

数字员工每段会话的 Agent 连接以「租约」留在服务进程内：成员隔一会儿回来接着聊，命中租约时助手自己还记得上下文；租约丢掉（空闲回收、超出上限或服务重启）后，平台会把这个会话此前的记录随下一条消息一起带给新开的 Agent 会话（见 `docs/architecture/local-acp.md` 7.9 节）。

| 环境变量 | 缺省 | 说明 |
|---|---|---|
| `SMBOT_DIGITAL_EMPLOYEE_LEASE_IDLE_SEC` | `1800` | 租约空闲保留秒数，取值 1 到 86400；不是合法秒数时按 1800 处理并在日志里提示（不回显原值）。改完必须重启 |

- 全平台同时保留的租约上限固定为 16 个，不提供环境变量；超出时回收最久没用的一段。
- 现网建议保持默认 30 分钟：调大只是多占 Agent 进程，调小会让每次回来都走「接续上下文」，回复更慢、token 消耗更高。

### Windows Agent 检测与启动

- **安装位置分两层检测**：先按 PATH、`CLI_INSTALL_DIR`、`NVM_SYMLINK`、默认目录和 npm 全局根快速定位，未命中再依次查 HKCU / HKLM / WOW6432Node 卸载登记、开始菜单快捷方式目标和运行中进程。候选必须通过文件校验，所以自选目录且未加入 PATH 的安装也可识别；快路径命中时不执行第二层。`C:\nvm4w\nodejs` 仅作为 nvm4w 默认符号链接目录保留，不代表要求安装到该目录。
- **Mac 桌面端**：Daemon 0.17.0 起随包提供 ZCode 和 DeepSeek Harness 适配器。按显式路径（`SMBOT_ACP_ZCODE`、`SMBOT_ACP_DEEPSEEK`）、PATH、桌面端的顺序选择入口。0.26.0 起，如果 PATH 命中仅转发到同一 `node_modules/.bin` 下 Node 和 ZCode 适配器的旧 shell 脚本，且桌面端可用，默认改用随包适配器以兼容 Mac 沙箱。显式覆盖仍优先。桌面端依次查找 `/Applications` 和 `~/Applications`。使用自定义 `ZCODE_BIN`、`DSH_PATH` 或 `DSH_ACP_HOST` 时请同时提供对应外部适配器。
- **Windows 安装前提**：ZCode 需要可用的 CLI 或桌面内置程序、适配器 `npm install -g zcode-acp-server` 和符合适配器要求的 Node.js（0.118.3 需要 Node.js 24+）；CodeAgent 3.x 需使用安装程序；DeepSeek 需要桌面端和 `@openma/deepseek-harness-acp`，适配包可单独全局安装或随 `zcode-acp-server` 的依赖提供。Codex 需要 Daemon 0.6.0+、Node.js 22+、全局安装的 `@agentclientprotocol/codex-acp` 与同账号的 `codex-acp cli login`。macOS 和 Linux 上可用 `SMBOT_ACP_CODEX` 指定 `codex-acp` 的绝对路径。HKCU、用户开始菜单和进程可见性以**运行 Daemon 的那个 Windows 账号**为准；没有卸载登记、快捷方式且未运行的解压版本无法可靠定位，应改用安装程序。
- **缺失原因与复检**：电脑列表和安装说明弹窗优先显示未找到 Node.js、适配包、程序本体或 DeepSeek Harness 桌面端等具体原因。安装后复检仍失败时返回具体原因，没有原因才给通用建议。
- **实际 ACP 启动**：Daemon 先以 `powershell.exe -EncodedCommand` 定位运行时（脚本与平台原格式一致，过长时走 gzip 载荷 + 短引导脚本），随后 `shell:false` 直接拉起原生可执行文件——不写临时 `.cmd`，PowerShell 也不驻留 stdio。DeepSeek 使用常驻的 `run\electron-console-shim.cjs` 只把 `console.*` 重定向到 stderr，不是每次启动都生成临时文件。
- **部署形态**：Daemon 是目标机上的**用户级**进程，后台启动与「登录后自启动」都指向 GUI 子系统副本 `smbot-daemon-run.exe`，不弹控制台窗口；`smbot-daemon.exe run` 在前台常驻时会占用一个控制台窗口，属正常。目标机不需要 OpenSSH Server，也不需要开放入站端口。

### Hindsight

仅用于隔离开发版超级助理。环境变量由服务端启动时读取，通用配置页不管理这些项。未配置时，成员仍可使用本地记忆和技能。

| 环境变量 | 用法 |
|---|---|
| `SMBOT_HINDSIGHT_URL` | 自托管 API 的源地址，只含协议、主机和可选端口。仅 `127.0.0.1` 和 `[::1]` 可用 HTTP，其余地址要求 HTTPS 和密钥 |
| `SMBOT_HINDSIGHT_API_KEY` | 由启动环境提供，服务端以 Bearer 方式使用。不要放进 URL、前端或通用配置文件 |
| `SMBOT_HINDSIGHT_MODE` | 默认 `shadow`，只记录候选数和检索方式。`recall` 在相同范围内优先排列召回项。配置无效时只用本地 |

成员在「超级助理设置」主动开启后才会同步。服务须支持 Hindsight v1 的 bank、documents、retain、recall 接口及 chunks 模式。每个个人空间使用单独的随机 bank，索引内容包括已启用偏好的正文。服务端先用完整请求和所选跟进事项核对适用范围。没有适用条目或本轮明确忽略个人偏好时不发起检索。符合条件的普通请求会发送本轮首个冒号或换行之前、最多 256 字符的查询片段，短问题可能完整发送。附件、指定插件、限流演练和部分含凭据提示词的请求跳过召回。查询片段没有通用脱敏保证。

暂停、删除或关闭后，本地立即停止引用失效内容，远端文档异步清理。断线时约 30 秒后重试，重启后打开个人空间再对账。下线或更换服务前先关闭成员检索，保持原服务可达并核对旧库清理结果。移除环境变量、删除本地空间或换地址不会清空原服务。回退旧版程序需恢复配套的空间和历史快照。

### 知识治理（WeKnora 接入，环境变量）

平台后端用 HTTP REST 二次封装 WeKnora。以下参数全部是服务进程的环境变量，改完必须重启。通用配置接口不回显 `config.json` 或 `local.json` 中误填的顶层 `SMBOT_WEKNORA_*` 项，也不接受写入。若曾误填真实密钥，应从配置文件移除并撤销、轮换该密钥；隐藏不等于清除。产品口径、权限与隐私边界见 [知识治理指南](knowledge.md)，启用、回退与待核对处置见[运行手册](runbook.md)。

新部署使用单个专属工作区。上游管理员在 WeKnora 登记向量模型和生成模型。可复用本地 bge-small-zh-v1.5，生成端候选为 MiniMax-M4，OpenAI 兼容地址为 `https://api.minimaxi.com/v1`。直连时由上游保管供应商密钥。使用[生成服务](knowledge.md#生成服务与备用模型)时，WeKnora 只保存服务内部凭据，平台主进程只需要下表的工作区凭据和模型 ID。


| 环境变量 | 缺省 | 说明 |
|---|---|---|
| `SMBOT_WEKNORA_BASE_URL` | 不设 | 上游 origin（协议、主机、可选端口），不带路径、查询串、片段或用户信息。`SMBOT_DATA_MODE=shared`（现网）只接受 `https`，校验证书与主机名；`isolated` 另外接受回环地址（`127.0.0.0/8`、`[::1]`）上的 `http`，只用于本机自测 |
| `SMBOT_WEKNORA_API_KEY` | 不设 | 专属工作区密钥。设置后启用统一模式，不回退到旧密钥 |
| `SMBOT_WEKNORA_EMBEDDING_MODEL_ID` | 不设 | 统一工作区内的向量模型 ID |
| `SMBOT_WEKNORA_SUMMARY_MODEL_ID` | 不设 | 统一工作区新建库所需的生成模型 ID。双工作区部署填个人工作区内的 ID。缺失时仍可读取旧库 |
| `SMBOT_WEKNORA_SHARED_SUMMARY_MODEL_ID` | 不设 | 仅双工作区新建平台共享库需要，填写在共享工作区单独登记的生成模型 ID。缺失或与个人模型 ID 相同时停止新建共享库，已有库仍可读取。存量库需在上游单独绑定 |
| `SMBOT_WEKNORA_WIKI_GRANULARITY` | `standard` | 新建并启用自动 Wiki 的库使用的提取粒度。可选 `focused`、`standard`、`exhaustive`。较低粒度可能减少生成耗时和页面数量，不保证时限。无效值使用缺省值 |
| `SMBOT_WEKNORA_GENERATE_QUESTIONS` | 不设 | 仅 `1` 为绑定生成模型的新库开启每块生成一个问题。增加推理和索引量，可绕开 v0.9.1 的特定 BM25 查询问题。不会修改旧库。见[排查步骤](knowledge.md#bm25-与-wiki-收尾) |
| `SMBOT_WEKNORA_VLM_MODEL_ID` | 不设 | 统一工作区内可选的视觉模型 ID。填入后新库开启图片解析，新上传的文件继承所在库设置。未填时上传固定关闭图片解析。旧库和旧文件不会自动重解析。手动选择「图片描述与 OCR」时优先用此模型，未配置则尝试同工作区生成模型。旧双工作区的共享库不复用个人模型。模型需能接受图片输入 |
| `SMBOT_WEKNORA_CONSOLE_URL` | 不设 | 管理员配置入口，填写无凭据、无片段的 HTTPS 地址，可使用 `/platform/settings?section=models` 直达模型设置。仅隔离模式允许 HTTP 回环地址 |
| `SMBOT_WEKNORA_PRIVATE_API_KEY` | 不设 | 仅旧双工作区。个人库工作区密钥，最长 512 字符，不含空白与控制字符 |
| `SMBOT_WEKNORA_SHARED_API_KEY` | 不设 | 共享库工作区的工作区密钥，要求同上。两把必须不同，而且要分属两个不同的上游工作区，运行时会探测核对 |
| `SMBOT_WEKNORA_PRIVATE_EMBEDDING_MODEL_ID` | 不设 | 私人库工作区的向量模型 ID，可见 ASCII，最长 128 字符。只在建库时使用，修改后只影响之后新建的库 |
| `SMBOT_WEKNORA_SHARED_EMBEDDING_MODEL_ID` | 不设 | 共享库工作区的向量模型 ID，要求同上 |
| `SMBOT_WEKNORA_HTTPS_PROXY_IP`、`SMBOT_WEKNORA_HTTPS_PROXY_ORIGIN` | 不设 | Docker 宿主机独立 TLS 代理的直连 IP 和完整 HTTPS 来源。两项同时匹配才信任该代理发来的 HTTPS 转发头，仍校验浏览器来源和会话。 |
| `SMBOT_WEKNORA_UI_ORIGIN` | 不设 | 可选的固定 HTTP 或 HTTPS 来源，含非默认端口、不带路径。未设置时按请求协议及 Host 校验同源；配置畸形时拒绝访问，隔离回环直连除外 |

- 统一模式需要地址、工作区密钥和向量模型 ID。未设置统一密钥时使用原双工作区配置。原有登记必须保留绑定，禁止直接切换模式复用原登记。回退旧程序时同时还原升级前备份的登记，先单独保存新数据。
- 工作区密钥和上游地址只进服务进程。不写进 `config.json`、`local.json`、`secrets.json` 或入库的启动配置文件，不进网页、日志和 Daemon；放在不入库的受保护位置注入进程环境。
- 关闭知识治理：从启动环境中移除 `SMBOT_WEKNORA_BASE_URL` 并重启，确认进程不再继承旧值；本地登记和上游数据原样保留，重新配置后可以接着用。
- 平台到上游：只连配置的那一个 origin，不跟随跳转，不重试，不读取代理环境变量；`https` 显式校验证书与主机名，不受 `NODE_TLS_REJECT_UNAUTHORIZED=0` 影响，最低 TLS 1.2。单次请求 20 秒、下载 60 秒；正文上限 JSON 4 MiB、上传与下载 10 MiB，超限整次失败，不返回半截数据。
- 密钥应当是非完全访问的工作区密钥，能力只有 `retrieve`、`ingest`、`manage_kbs`，不限定知识库；上游侧的其余核对项见 `docs/guides/knowledge.md` 6.2 节。

本地登记由服务端维护，不手工编辑：

| 文件 | 作用 | 位置 | gitignore | 变更方式 |
|---|---|---|---|---|
| `smbot_knowledge.json` | 知识治理登记（`version: 1`）：工作区绑定摘要，以及库列表（成员建库的归属账号、各库的名称、描述、授权与版本号，各自对应的上游库编号）。不含原文、检索词和片段 | `data/`（shared）或 `data/smbot-dev/`（isolated） | ✅ 是 | 只由服务端原子写入。损坏、被手工改坏或版本不认识时，知识治理整体不可用，其余功能照常，平台启动不受影响；处置见运行手册 |

登记里的工作区绑定在第一次成功探测时写入。之后换上游地址，或密钥指向的工作区变了，即使工作区编号碰巧相同，平台也拒绝沿用旧映射，知识治理整体不可用。它属于运行态：随 `data/` 整体备份，不外发，不进工单。

知识接口的错误码（界面只显示固定文案，这里是给维护人员对照的）：

| 错误码 | HTTP | 含义 |
|---|---|---|
| `login_required` | 401 | 未登录，或登录已失效 |
| `session_required` | 403 | 请求带了 `Authorization` 头。知识接口只认登录会话，全局管理 Bearer 一律拒绝 |
| `password_change_required` | 403 | 账号还没有完成首次改密 |
| `role_required` | 403 | 当前账号的角色不能访问这个入口（成员接口要普通成员，管理接口要管理员） |
| `secure_transport_required` | 403 | 入口地址与配置不一致，或代理转发信息无效 |
| `origin_rejected` | 403 | 跨站请求 |
| `invalid_request` | 400 | 请求参数有误 |
| `invalid_file` | 400 | 文件内容或名称不符合要求 |
| `not_found` | 404 | 库或资料不存在，或当前无权访问（例如授权已撤销） |
| `file_too_large` | 413 | 单个文件超过 10 MiB |
| `rate_limited` | 429 | 操作过于频繁 |
| `busy` | 429 | 达到并发上限 |
| `library_exists` | 409 | 库已存在 |
| `library_pending` | 409 | 建库结果待核对，不要重复创建 |
| `library_limit` | 409 | 库数量达到上限 |
| `document_limit` | 409 | 这个库已有 50 份资料 |
| `duplicate_file` | 409 | 内容字节与扩展名都相同的文件已在该库中 |
| `revision_conflict` | 409 | 授权在编辑期间被改过，请刷新 |
| `knowledge_unavailable` | 503 | 上游不可用、没有配置、登记损坏或工作区不一致 |

> ⚠️ **为什么叫 `eabot_config/` 而不是 `config/`**（十三章）：WeLinkBot.exe 以
> 自身所在目录为工作目录创建 `config/config.json`（含 robot_api_key/ws_port）。
> 若有人把 WeLinkBot.exe 拷进团队助手项目目录启动，它会把自己的配置写进
> `config/`——与团队助手同名目录结构性冲突。目录名带进程身份后两边永不再相遇；
> 此时消息网关写入的 `config/` 文件会**显式出现在 git status**（不再被忽略），
> 看到即知道它被拷错位置了。旧部署升级后首次启动会**自动迁移** `config/*` →
> `eabot_config/`（幂等；若旧配置已含消息网关字段则拒迁并提示人工恢复）。

## 二、分层模型（L0~L3）

| 层 | 内容 | 热加载 |
|---|---|---|
| **L0 基础设施** | 凭据（secrets.json）+ 部署路径/端口/数据文件路径 | ❌ 需重启 |
| **L1 策略** | 白名单、权限、阈值、超时、@ 名单、账号正则 | ✅ 5 秒内 |
| **L2 内容** | `prompts/*.md` + `templates/*.json` | ✅ 5 秒内 |
| **L3 运行态** | 会话、轻量应用、项目与任务、个人笔记、反馈等运行数据（`state.json`、`smbot_shared_apps.db`、`smbot_projects.db`、`smbot_team_chat.db`（站内私聊、附件原件与未读状态）、`smbot_notes.db` 等）；旧定时任务/监听数据文件 TS 不再读写，保留供 Python 回退 | 由代码管理 |

改 L1/L2 文件保存后，bot 后台线程（5 秒轮询）自动重载并打日志
`[配置] ✅ 热重载生效`；改 L0 会打 WARN 提示需重启（进程内仍是旧值）。
手动触发：管理员私聊发 `/config`（立即重载）或 `/config show`（查看当前生效值）。

## 三、L0 基础设施字段（改完必须重启）

### 3.1 部署（`eabot_config/config.json`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `ws_url` | `ws://127.0.0.1:4080` | WeLinkBot.exe WS 桥接地址。**TS 侧网关地址来自 `SMBOT_WS_URL` 环境变量**（不设置用开发提示口 4180），本键仅 Python 回退版读取 |
| `callback_port` | `4081` | HTTP 回调端口。**TS 侧监听端口全部来自 `SMBOT_*` 环境变量**（`SMBOT_CALLBACK_PORT`/`SMBOT_ADMIN_PORT`/`SMBOT_UI_PORT`，开发默认 4181/4182/3111），本键仅 Python 回退版读取 |
| `source_repo` | （Python 必填） | WeITSM 源码工作区根目录。**TS 侧可选**：未配置或不存在只跳过模块扫描，照常启动；Python 回退版启动时校验存在，缺了直接退出 |
| `codeagent` | （Python 必填，仅回退链） | codeagentcli 可执行文件路径；同上校验。仅 Python 回退版使用；TS 主线 ACP-only，`SMBOT_AGENT_BACKEND=codeagent` 不再启用任何后端，不依赖 |
| `codeagent_cwd` | `""` | codeagent 工作目录（仅回退链使用） |
| `codeagent_ca_cert` | `""` | CA 证书路径（仅回退链使用） |
| `welinkbot_exe` | `""` | WeLinkBot.exe 路径；留空按 `path_search_hints` 探测（支持 `*` 通配） |
| `welinkbot_config` | `""` | 消息网关配置路径 |
| `records_dir` / `state_file` | `records` / `state.json` | 运行记录/会话状态 |
| `data_files` | （9 项默认表） | L3 数据文件路径表：faq/faq_pending/faq_review/watchers/tasks_system/tasks_user/scheduler_state/state/duty |
| `path_search_hints` | （2 项默认） | 空路径探测候选；占位符 `{base}`=项目根、`{home}`=用户目录 |

### 3.2 凭据（`eabot_config/secrets.json`）

| 字段 | 说明 |
|---|---|
| `agent_app_id` / `agent_api_key` | SDK 常驻 serve 后端凭据（仅 Python 回退版；缺了自动回落 `-p` 模式） |
| `ws_secret` | 消息网关 WS 认证口令。TS 读取顺序：`SMBOT_WS_SECRET` 环境变量 → `secrets.json` → `config.json`（空=不校验） |
| `codehub_token` | 预留：CodeHub MR 查询 |

## 四、L1 策略字段（改完 5 秒自动生效）

### 4.1 身份与 @ 识别

> 「必填」沿用 Python 校验口径；TS 侧缺省时按默认值降级运行（如 `self_sender` 为空则关闭防自激比对），现网仍应配齐。

| 字段 | 默认 | 说明 |
|---|---|---|
| `group_id` | （必填） | 默认群（chat_key 兜底，不限制响应范围） |
| `self_sender` | （必填） | 机器人企业消息公共账号（防自激用） |
| `admin_acct` | （必填） | 管理员：/config、跨人操作（治理模式下角色认定走 `access_policy`，本键仅旧轨与迁移预览用） |
| `bot_display_name` | 自动推导 | 回复前缀/防自激/值班提醒共用；留空从 self_sender 去 `p_` 推导 |
| `bot_mention_names` | 兼容名单 | @ 识别名列表；留空用内置历史名单（含 EA 旧名兼容） |

### 4.2 白名单

| 字段 | 默认 | 说明 |
|---|---|---|
| `group_whitelist` / `group_blacklist` / `group_member_whitelist` / `group_member_blacklist` | `[]` | **已退役**：严格轨不再按群名单门禁（群聊与私聊共用 `access_policy` 工号名单，黑名单静默、白名单可对话、名单外固定提示）。`PUT /api/admin/config` 写入返回 400，磁盘旧值只读兼容（旧轨道、Python 回退与迁移预览仍读；其中群内黑名单并入预览的黑名单建议，是否全局拉黑由管理员在消息网关确认） |
| `group_ids` | `[]` | 原系统配置页已下线，不再有界面编辑入口：直接编辑 `eabot_config/config.json` 或经通用配置接口维护 MR 进度摘要的目标群（私聊聚合时按各群成员权限筛选），入站管控不消费；改完 5 秒生效 |
| `internal_group_ids` | `[]` | WeITSM 内部群——信息红线（MR/CR 等）在这些群豁免 |
| `schedule_allowed` / `watcher_allowed` | `[]` | 旧名单（兼容保留，仅供 Python 回退）：TS 主线定时/监听已整体下线（`/定时`、`/监听` 回固定下线文案），两键不再参与任何授权 |

### 4.3 并发/后端

| 字段 | 默认 | 说明 |
|---|---|---|
| `agent_backend` | `auto` | TS 主线：**ACP 是唯一 Agent 后端，助手只在目标机 Daemon 上运行**（第一版仅 Windows 10/11），由访问策略的角色显式绑定（`agentId`）决定；共享角色只能使用启用管理员账号名下的 ZCode、CodeAgent 3.x、DeepSeek、Codex 助手，本机、WSL、SSH 主机和其他预设已退役。旧取值（`auto`/`pi`/`sdk`/`print`/`http`/`codeagent`）不再启用任何后端，仅 `none`（或 `SMBOT_AGENT_ENABLED=0`）为全局停用开关。见 `docs/architecture/local-acp.md` |
| `agent_global_slots` | `3`（TS） | Agent 并发槽：每会话键串行 + 全局 slot 上限；Python 回退版 SDK 检视与答疑共享（`-p` 后端强制串行=1，防 EBADF） |
| `agent_fallback_to_print` | `true` | 仅 Python 回退版：SDK 不可用自动回落（TS 主线无回落，未绑定 ACP 的角色回固定提示） |
| `agent_permission_mode` | `default` | 仅 Python 回退版：SDK 权限模式 |

**serve 死亡自愈（2026-11-13 起；仅 Python 回退版常驻 serve 后端的语义，TS 主线 ACP-only、不涉及）**：常驻 serve 死亡/僵死时，答疑与路由自动降级 `-p` 并**复用同一会话**继续服务（日志特征：`SDK 未受理即失败(stream_down/connect_failed)，降级 -p`），延迟约 +5~10s 但不再整批回兜底文案。排查看 `logs/bot-stdout.log` 的 `SSE 订阅断开` 与 `[agent] 失败(...)|detail` 行；恢复手段：重启 bot 重新拉起 serve。详见 `docs/design_agent-fallback-fix.md`。

### 4.4 超时/阈值（节选，schema 有完整清单）

| 字段 | 默认 | 说明 |
|---|---|---|
| `answer_timeout_sec` | `600` | 答疑超时 |
| `max_reply_len` | `6000` | 单条回复上限（超长截断） |
| `send_chunk_chars` | `1200` | WS 分片长度（企业消息超长截断保护） |
| `context_window` | `8` | 群答疑携带的上下文轮数 |
| `public_sender_max_rounds` | `5` | 防 bot↔bot 死循环：公共账号连续应答上限 |
| `module_scan_interval_sec` | `300` | 模块子仓自动扫描周期 |
| `pending_ttl_sec` | `300` | TS 主线：`/推送` 预览后的待确认有效期（超时未确认自动作废）；Python 回退版旧语义为 /定时 /监听 待确认有效期 |
| `enable_intent_router` | `true` | LLM 意图路由开关 |
| `account_patterns` | （内置正则） | 账号校验正则（person/group）单一来源 |

### 4.5 热加载/值班提醒

| 字段 | 默认 | 说明 |
|---|---|---|
| `enable_config_hot_reload` | `true` | 热加载总开关；false=改配置须重启 |
| `duty_reminder_group_id` | `""` | 值班提醒目标群（duty_reminder.py 用） |
| `duty_reminder_enabled` | `false` | 值班提醒开关（触发时间由 Windows 计划任务控制） |

### 4.6 行为模式（十六章，设计 `docs/design_behavior-module.md`；TS 治理轨下 MR 自动检视/续跑/进度整体关闭，本组键现行仅 Python 回退版使用）

| 字段 | 默认 | 说明 |
|---|---|---|
| `group_behaviors` | `{}` | 群→行为模式映射：`{"群ID": "mr_review"}`；未配置群= `default`（现状行为）。`default`=@bot→收到表情→答疑；`mr_review`=在 default 之上**免 @** 识别 MR 链接自动检视 |
| `mr_review_depth` | `full` | 检视深度：`full`=完整 mr-reviewer 流程（clone+AI 分析+MR 评论+通知作者，~5min）；`quick`=轻量快速分级（不写 MR 评论/通知，~30s） |
| `mr_review_timeout_sec` | `1800` | 单次检视超时（300~7200） |
| `mr_review_max_concurrent` | `5` | 检视并发上限（1~5）；满时入队等待（见 `mr_queue_*`） |
| `mr_review_dedup_window_sec` | `86400` | 同一 MR 完成后免检窗口（0~604800；0=不去重） |
| `mr_review_trigger_accounts` | `[]` | 触发白名单（工号）；空=群内全员可触发 |
| `mr_review_emoji_map` | `{"high":"叉","medium":"勾","low":"勾","none":"勾","fail":"叉"}` | 结论→企业消息表情名（实测勾/叉有效；符号本体 `[√]` 渲染异常已废弃） |
| `mr_review_summary_reply` | `true` | 检视完成后是否发概要文本 |
| `mr_review_context_max_lines` | `500` | 预置上下文中单文件全文上限（超出截断；速度优化 P1） |
| `mr_review_tool_budget` | `40` | 检视工具调用预算（软提醒写入 prompt；quick 固定 3） |
| `mr_progress_allowed` | `["h00914276"]` | 进度查询权限全局默认（未在 by_group 配置的群回退此值） |
| `mr_progress_allowed_by_group` | `{}` | 按群配置的进度查询权限（`群号 → [账号]`，优先于全局）；非白名单用户问进度类问题回拒绝提示，不落答疑 |
| `mr_progress_intent_mode` | `llm_prefilter` | 进度查询意图判定：`llm_prefilter`=宽口径预筛后调 LLM；`llm`=每条 @ 消息都调；`keyword`=旧关键词逻辑（回滚用） |
| `mr_progress_intent_timeout_sec` | `60` | 进度意图判定 LLM 调用超时（秒） |
| `mr_progress_intent_max_chars` | `500` | 送入判定的用户消息截断长度 |
| `mr_progress_intent_audit` | `true` | 判定结果写入 `logs/mr-progress-intent.jsonl` |
| `mr_auto_resolve_issues` | `true` | 重检时自动 resolve 判定为「已解决/不成立」的行级意见（仅 bot 自己创建的；部分解决/未解决保持 open）；**MR 作者**在意见下的回复由 LLM 判定语义，`NON_ISSUE` 直接关闭，实质理由自动写入团队助手 MR 知识库 |
| `mr_reply_judge_enabled` | `true` | 复检时用独立 LLM 判定 MR 作者回复语义（NON_ISSUE/FIXED_CLAIM/QUESTION/DISCUSSION/UNRELATED/NO_REPLY）；关闭后回退旧的关键词兜底 |
| `mr_reply_judge_timeout_sec` | `120` | 回复语义判定单次 LLM 调用超时（秒） |
| `mr_reply_judge_max_replies` | `5` | 每条意见最多送入判定的回复条数（取最新 N 条） |
| `mr_reply_judge_max_chars` | `500` | 单条回复送入判定前的截断长度 |
| `mr_reply_judge_audit` | `true` | 判定结果写入 `logs/mr-reply-judge.jsonl`（便于复核误关闭） |
| `mr_reply_judge_auto_close_levels` | `["medium","low","none"]` | 允许「作者回复 NON_ISSUE」自动关闭的风险级别；`high`/`medium_func`/`fail`/`unknown` 默认保护，必须代码证据或 committer/管理员手动 resolve |
| `mr_note_detail_mode` | `auto` | 汇总 Note 详略：`auto`=行级风险只留一行索引、非行级（低风险/无位置）保留完整详情；`full`=旧行为（全部完整详情）；`summary`=仅结论+计数 |
| `mr_note_max_items` | `20` | 汇总 Note 中索引/详情各自最多列出的条数（超出省略并提示） |
| `mr_recheck_note_overwrite` | `true` | 重检时删除旧复检 Note（保留首检 Note），只保留最新一次复检结果；删除失败时退化为并存 |
| `mr_replay_on_startup` | `true` | 重启后补检扫描开关（三十五章）：每次启动回溯窗口内 3 个 MR 群的链接消息，按 state 判定未处理/中断/产出未完成/失败并自动补检 |
| `mr_replay_scan_minutes` | `10` | 启动补检回溯窗口（分钟） |
| `mr_replay_max_per_scan` | `3` | 单轮启动补检上限（防重启风暴，超出记日志待下次/人工） |
| `mr_resume_scan_history` | `false` | 叠加网关历史消息作为补检数据源（覆盖"未到达"的消息；WeLink-CLI 就绪后可开，不可用时静默降级为本地 chat.jsonl） |
| `mr_resume_scan_groups` | `[]` | 补检扫描群范围；空=全部 `mr_review` 群 |
| `mr_queue_enabled` | `true` | 同 repo 忙 / 并发满时改为**排队等待**（false=直接拒绝，旧行为） |
| `mr_queue_max` | `10` | 检视排队上限（满则拒绝） |
| `mr_queue_ttl_sec` | `1800` | 排队超时（超时丢弃并群内提示重贴） |
| `mr_review_resume_mode` | `auto` | 重启中断检视恢复模式（三十四章）：`auto`=按进度续跑/重排队+通知；`notify_only`=仅通知 |
| `mr_review_resume_max` | `3` | 单次重启最大自动恢复数（超出仅通知请重发） |
| `mr_review_inject_max_per_min` | `5` | `/review` 注入入口频控（次/分钟） |

**MR 负责人待合入提醒（二十五章）**：`tasks.json` 内置 6 个任务（`mr_digest_*`），每天 10:30 / 15:00 / 17:30 私发：
- 赵博涵 z00804913 ← 812115498060886761 群
- 邱昌华 q00807353 ← 1009370256319407149、995260277618623347 群

口径：**持续提醒**——state 中分管群内所有「已闭环、未合入/未关闭」的 MR（近 30 天、最多 50 个），每次提醒都列，直到合入/关闭；无数据不发送。调整收件人/群改任务 `params.groups` 与 `receiver.id`；停用改 `enabled:false`。

**队列状态查询（二十三章）**：MR 群内管理员 @bot 问「待检队列 / 检视队列 / 有哪些在排队 / 哪些在检视中」→ 列出检视中（已耗时、触发人）与排队中（位置、已等待、触发人）全部 MR 清单。

**补检命令（二十章）**：MR 群内管理员（按群白名单）可发 `补检 <msgId>` / `补检 <工号>` / `补检`（引用一条消息）——从 chat.jsonl/state 定位历史消息并触发首检或重检，不要求用户重发。

**同 repo 互斥**：同一仓库同时只跑 1 个检视（clone 工作目录共享）；不同仓库可并行至 `mr_review_max_concurrent`（当前 5）。

**mr_review 模式行为**：群内出现 codehub MR 链接（免 @）→ 回「收到」表情 → 后台检视（异步不阻塞消息泵）→ 完成后按结论回表情（high→叉；medium/low/none→勾；失败→叉+说明文本）+ 概要消息。同 MR 24h 内不重复检视；@bot 提问照常答疑。

### 4.5 定时任务 v1（已下线，历史口径见设计文档）

定时任务与后台原「定时任务」管理页已随 ACP-only 升级整体下线：TS 侧没有调度器与环境开关，`/定时` 命令回固定下线文案，存量任务不再执行、不再推送；数字员工聊天页不恢复该能力，原「定时任务」占位分区与二级菜单已移除。`data/tasks.json`、`data/tasks_user.json` 与调度状态/执行记录文件原样保留，供 Python 回退按旧语义继续使用。历史接口与数据格式见 `docs/design/scheduled-tasks-v2.md`（历史设计，不删）。

## 五、L2 内容文件

| 文件 | 被谁用 |
|---|---|
| `prompts/qa.md` 等 12 个主文件 | 各 handler 的 prompt（`{{var}}` / `{{#if}}` / `{{#each}}` 语法） |
| `prompts/_shared/` 6 个片段 | 红线 ×3、解析器 base-rules ×2、监听触发上下文；主文件经 `{{> 名字}}` 引用 |
| `prompts/_shared/mr-knowledge.md` | **团队助手 MR 知识库**：MR 检视的项目知识积累（历史误报反馈等）；三个 mr-review prompt 经 `{{> mr-knowledge}}` 引用，作者驳回意见时新增条目即全生效 |
| `templates/reply-formats.json` | 回复格式（按 intent 选择） |
| `templates/command-rules.json` | 命令正则 → 意图 |
| `templates/skill-names.json` | 意图 → skill 名 |
| `templates/watcher-formats.json` | 监听交互文案（列表/详情/预览/通知/用法） |
| `templates/session-formats.json` | /会话 命令族文案（多群 memory） |
| `templates/behavior-formats.json` | 行为模式文案（检视完成/失败/排队） |
| `templates/help-text.md` | /help 能力清单 |
| `prompts/mr-review.md` | MR 检视完整流程 prompt（depth=full） |
| `prompts/mr-review-quick.md` | MR 快速分级 prompt（depth=quick） |

改这些文件即改 bot 的“说话方式/红线口径”，保存后 5 秒生效。
**注意**：`prompts/_shared/info-redline.md` 是安全红线，误改会导致泄密口径漂移——修改前确认与 `docs/config-driven-design.md` 的红线原文一致。

## 六、新机器部署（一次性；本节为 Python 回退版部署）

> TS 主线部署见 `docs/guides/runbook.md`（`npm install` / `npm run build` / `npm run build:daemon`；ACP 唯一后端，先配好 Daemon 接入监听、完成工作区 v2 → v3 迁移和团队账号准备，再由平台用户在后台「助手管理」逐台添加电脑并配对、检测环境、登记 ZCode / CodeAgent 3.x / DeepSeek / Codex 助手；共享角色只能由机主经 `PUT /api/admin/access-policy` 或修改配置绑定启用管理员账号名下的助手。TS 模板用 `eabot_config/smbot.config.example.json`，复制为 `config.json`）。

```powershell
git clone <repo>; cd 团队助手
pip install -r requirements.txt

# 1. 生成配置（从模板复制或跑迁移脚本）
Copy-Item eabot_config/config.example.json eabot_config/config.json
#    已有旧根目录 config.json/secrets.json 的话：
python scripts\migrate_config.py     # 自动迁移+备份 *.bak.<ts>

# 2. 按本机改 eabot_config/config.json（source_repo/codeagent/群号）+ secrets.json

# 3. 部署 Skill（见 README）
Copy-Item -Recurse .cac\skills\chitchat     $env:USERPROFILE\.cac\skills\ -Force
Copy-Item -Recurse .cac\skills\group-answer $env:USERPROFILE\.cac\skills\ -Force

# 4. 启动
python earobot.py
```

启动校验（fail-fast）：`source_repo`/`codeagent` 不存在、必需字段缺失、JSON 损坏——
都会在启动时明确报错并退出（退出码 2），附修复指引。

## 七、常见运维场景

| 场景 | 做法 |
|---|---|
| 调整 MR 进度摘要的目标群 | 原系统配置页已下线，直接编辑 `eabot_config/config.json` 的 `group_ids`（或经通用配置接口）→ 5 秒生效（或私聊发 `/config` 立即生效）。入站管控不按群名单：群白 / 黑名单键已退役（写入 400、磁盘旧值只读兼容） |
| 机器人改名 | 改 `bot_display_name` + `bot_mention_names`（都热生效，含防自激） |
| 群里被问到 MR 想放行 | 把群号加进 `internal_group_ids` → 红线豁免即时生效 |
| 公共账号 bot 对刷 | 调低/调高 `public_sender_max_rounds` |
| 换机器 | 改 L0 路径字段 → **重启**（热加载对 L0 无效，日志会提示） |
| 暂时关闭知识治理 | 去掉 `SMBOT_WEKNORA_BASE_URL` 后重启：管理员诊断显示未配置，其余知识接口回 `knowledge_unavailable`，其余功能照常。不要删除 `data/smbot_knowledge.json` 和上游工作区，重新配置后可以接着用；回退与核对步骤见 `docs/guides/runbook.md` |
| 知识治理全部提示暂不可用 | 核对配置模式、工作区和模型 ID、网络、登记文件与工作区绑定。管理员在「知识治理」查看诊断 |
| 共享库显示「待核对」或成员的私人库「暂不可用」 | 自动建库或新建共享库时建库结果不明，平台保留记录且不重试。由受信的运维人员按 `docs/guides/runbook.md` 的「待核对」处置，不要删登记文件 |
| 更换上游密钥 | 同一工作区内换密钥：在上游撤销旧密钥、签发新密钥，更新对应的环境变量后重启，已有映射不受影响 |
| 更换上游地址或工作区 | 登记里的工作区绑定会不一致，知识治理整体不可用，旧映射不能沿用。平台没有迁移工具：只能把旧登记移出 `data/` 留作回滚材料，再以空的登记重建库、授权和资料。步骤见 `docs/guides/runbook.md`「更换上游地址或工作区」 |
| 修改红线/回复文案 | 编辑 `prompts/`、`templates/` 下对应文件 → 5 秒生效 |
| 看当前生效值 | 管理员私聊 `/config show` |
| 让某个共享角色使用 ACP 助手 | 确认处于启用状态的管理员账号名下已有已配对的电脑和已登记的白名单助手；再由机主经 `PUT /api/admin/access-policy` 或修改配置绑定该管理员助手并保存权限策略（一助手一角色，游客不可）。普通成员个人助手只能由本人管理、连接测试和使用，不能进入共享角色。见 `docs/architecture/local-acp.md` |
| 用目标机上的助手答疑 | 后台「助手管理」→「我的电脑」→「添加电脑」填名称，平台给出配对码与整条安装命令 → 在目标电脑上粘贴执行（下载安装包、核对 SHA-256、配对并注册登录后自启动），Daemon 主动连上平台后电脑变为在线 → 环境检测并选择 ZCode、CodeAgent 3.x、DeepSeek 或 Codex，填写这台电脑上的绝对工作目录（也可点输入框旁的「浏览」逐级选择；网络共享路径仍需手输）。共享角色另须选择启用管理员账号名下的助手。平台不传文件、不采集 Cookie；CLI 安装和登录由使用者在目标电脑准备 |
| Daemon 凭据与证书 | 节点令牌用 DPAPI CurrentUser 保护后存在目标机 `%LOCALAPPDATA%\ServiceManagerBot\daemon\config.json`，平台只存 SHA-256；平台长期密钥、自签证书与公钥指纹存在 `eabot_config/acp-daemon-tls.json`。撤销或重新配对会轮换令牌并使助手指纹变化；证书到期前会用同一把密钥自动续期，公钥指纹不变，不需要重新配对 |
| 关闭热加载 | `enable_config_hot_reload: false` → 改任何配置都需重启 |
| 值班提醒 | `duty_reminder_enabled: true` + 配 `duty_reminder_group_id`；计划任务注册见 `duty_reminder.py` 文档字符串（Python 回退版） |
| 监听解析太严格/太松 | （Python 回退）调 `watcher_min_confidence`（默认 0.6）→ 热生效；TS 侧监听已下线 |
| 新建监听规则想改默认冷却/超时 | （Python 回退）`watcher_default_cooldown_sec` / `watcher_default_timeout_sec`（只影响**新建**；存量规则是落盘快照，经 `/监听 修改` 更新） |
| 换监听用法里的业务示例 | （Python 回退）改 `watcher_usage_example` → 裸 `/监听`、空列表、README 展示的示例同步换 |
| 改监听交互文案（确认卡片/通知） | （Python 回退）编辑 `templates/watcher-formats.json` → 5 秒生效 |
| 在私聊或群聊里换话题 | 单独发 `/新话题`，再发新问题。`/会话 切 main` 回到主话题，`/会话 切 t1` 回到第一个分支。问答、群聊闲聊、日志追问一起切换，其他成员不受影响。关闭 `enable_intent_router` 后话题命令仍然有效。群聊仅受理网关可验证的单独 @ 机器人消息 |
| 查看本会话点（场景×话题） | `/会话` 显示活跃时间与当前话题。原 ACP 进程退出、空闲回收或授权失效后，切回同名话题也无法续用旧上下文 |
| 群移出内部白名单后旧记忆 | `internal` 与 `public` 会话分开。重新加入后，只有仍有效的 `internal` 会话可以继续使用。`/会话重置` 清理本人在当前来源的会话 |
| 群聊闲聊和问答的会话 | 默认分别保留上下文，`session_chitchat_split: false` 可让两者共用会话。私聊始终共用当前话题的问答会话 |
| 话题开关与分支数 | 关闭 `session_topic_enabled` 时固定使用 `main`。`session_topic_max` 取 2–20 的整数，默认 5，主话题另计。分支全满时再次开话题会清空并复用下一个分支 |
| 会话命令文案 | 编辑 `templates/session-formats.json` → 5 秒生效 |
| 回复里「📌 问题」回显太长 | `reply_question_max_chars`（默认 100 截断加 `…`；0=不截断）→ 热生效 |
| 让某个群自动检视 MR 链接 | （Python 回退）`group_behaviors` 加 `"群ID": "mr_review"`；TS 治理轨下 MR 自动触发整体关闭 |
| MR 群想临时只做快速分级 | （Python 回退）`mr_review_depth: quick`（不写 MR 评论/通知，~30s） |
| MR 检视结论表情不对 | （Python 回退）`mr_review_emoji_map`（high/medium/low/none/fail → 表情名；实测勾/叉有效） |
| 有人贴链接刷屏 | （Python 回退）`mr_review_trigger_accounts` 白名单收紧，或 `mr_review_dedup_window_sec` 调大 |
| 查检视历史/去重状态 | （Python 回退）`state.json` 的 `mr_reviews` 表（mr_url/status/risk_level/emoji_sent/finished_ts） |

## 八、配置出错时的行为

以下启动 fail-fast 行为是 **Python 回退版**的口径（TS 侧 `source_repo` 等路径缺失只跳过对应能力并打日志，端口/网关参数走 `SMBOT_*` 环境变量）：

| 错误 | 表现 |
|---|---|
| 必需字段缺失 | 启动退出码 2，报字段名 + 修复指引 |
| 必需路径不存在 | 启动退出码 2，报字段与解析后路径 |
| 类型不对（如字符串给了数组） | 启动失败，报字段名 + 期望类型 + 当前值 |
| 热重载时 JSON 损坏 | 保留旧快照继续跑，打 `❌ 热重载失败` 日志（服务不中断） |
| prompt 文件缺失 | 对应 handler 的 prompt 抛错；红线类缺失有回退，不会静默失效 |
| 模板渲染失败 | 回复退化为纯文本，不吞答案 |

## 九、审计与回溯

配置变更写入 `logs/config-audit.jsonl`（gitignore），记录变更前后值：

```json
{"ts": "2026-11-10 11:51:42", "event": "config_reload",
 "changes": {"context_window": {"old": 8, "new": 12}}}
```

查"什么时候谁改了配置"：看这个文件 + 文件 mtime。

## Mac 后台读取模型

Daemon 0.22.0 起提供独立后台 ACP。Mac 上本人 Codex 数字员工从 0.45.0 起优先自动发现本机共享服务。请先用运行 Daemon 的系统账号完成登录或提供商配置。助手管理 → 我的电脑 → 环境检测显示选中的入口和桌面联动设置。桌面内置程序可以供后台使用，检测结果不代表窗口已打开或账号已登录。外部适配器若自行寻找后端，页面只标出能确认的入口。

**数字员工自主执行**。Daemon 0.31.0 起，配套平台核实本人或共享对话的归属后，Codex、ZCode、DeepSeek Harness 分别使用 `agent-full-access`、`yolo`、`danger-full-access`。每轮发送前核对权限、计划状态及模型和思考深度。三种引擎都要求节点支持 `employeeChecks`。不改动个人默认速度、模型或档位。工作目录是起点，工具能以目标机登录用户权限跨目录读写、执行命令和联网。Mac 不附加后台系统沙箱。ZCode 仍有私有 HOME，建议使用绝对路径。共享成员使用独立会话，不获得个人设置、文件交付或桌面联动权限。CodeAgent 3.x 保留 0.28.0 的本人授权选择。

**其他调用和旧版本**。下文的系统沙箱、受限终端和插件限制继续适用于未启用本人模式或自主执行的运行路径。从 0.23.0 起，Mac 独立后台和连接探测由系统工具 `taskpolicy` 和 `sandbox-exec` 启动。每个子进程使用私有用户目录和临时目录，禁止打开图形应用、发送 Apple 事件和使用系统剪贴板命令。正式任务可在选定工作目录写入，模型探测只读项目。请选项目子目录，不要选整个个人目录、Daemon 目录或个人客户端配置目录。多个会话指向同一个项目时，项目文件仍然共享。依赖窗口操作、跨目录写入或个人钥匙串的工具不保证可用。保护无法建立时任务会停止，不会自动切换桌面。机主显式开启的桌面联动继续使用原有授权规则。

代理按子进程读取。Daemon 启动环境中的 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 优先，兼容小写（同名时小写优先），显式空值也保留。没有这些变量时，启动助手会查询当前 macOS 静态 HTTP/HTTPS 代理，只有 SOCKS 时使用 SOCKS。优先保留 `NO_PROXY`，否则转换系统中的域名和地址例外，始终排除回环地址。不执行 PAC 或自动发现，不向登录启动项写入代理凭据，也不调整平台连接的证书校验。

Mac 版按电脑配置允许同时运行 1 到 3 条 ACP 流。电脑负载较高时限制为 1 条，严重时暂停启动新进程，已经开始的任务继续运行。仅因模型探测占满名额时，正式任务会等待探测自然结束，最多约 10 秒。超时只回收多余探测，确认退出、复查负载后再启动。旧平台未标记的 Codex 流不会被强制回收，也不适用探测专用的只读权限。从 0.24.0 起，数字员工的 Codex、ZCode、DeepSeek Harness 原生任务在执行名额用完或负载过高时，按到达顺序等待。等候不创建 Agent 进程，电脑恢复后按可用名额启动。每个 Daemon 最多等候 32 条，仍受回复存储预算限制。平台与 Daemon 0.36.0 共同支持活动续期后，原生数字员工任务排队和启动共用 10 分钟，提交后按 1 小时无进展检查空闲。双方支持静默命令核对（Daemon 0.37.0 起）时，确认仍在执行的命令继续等待并在会话内提醒。无法确认时按空闲中断。未支持活动续期的版本仍按整轮 10 分钟执行。这些时限与企业消息的 `answer_timeout_sec` 无关。超过容量、同一原生会话冲突和旧式连接仍可能提示忙。重启 Daemon 会尝试回收异常退出遗留的临时环境和配置副本。

Daemon 0.40.0 自动启用健康治理。macOS 延续原有硬件上限和系统内存压力信号，Windows 与 Linux 按每两核、每 2 GiB 内存一个名额取较小值，范围 1 至 32。CPU 达 65% 或任务库数据盘可用空间低于 1 GiB 时最多接纳 1 路，达 85% 或低于 256 MiB 时暂停新开任务。Windows 和 Linux 的可用内存采用相同的容量阈值。采样缺失时最多 1 路。空闲时每 10 秒检查，接单时共用 1 秒内的结果，连续两次好转后才提高并发。运行中的任务保留，取消和同步不等待名额。

在「我的电脑」的「运行数据」查看实际限制。助手连续异常后暂时冷却，期满后由下一次新任务验证恢复。存储异常时先检查磁盘空间和写入权限。看到停止未确认时先核对原会话及工作目录。升级为增量建表和加列，旧端不接收扩展字段，回退前先让后台任务结束并保留原任务库和锁目录。

Daemon 0.39.0 在两端协商任务恢复后自动托管独立后台任务，无需新增配置。执行进程和守护进程会占用额外内存，重连后仍计入原并发名额。请勿手工删除活动中的任务锁目录或跨设备复制运行库。请保留原配对、平台对话库、目标机任务库及隔离会话目录。桌面端关闭时不会为恢复操作强制启动。若原任务无法核实，请先检查文件和原生记录，确认是否需要新建会话。回退前应排空在途任务与待交接队列，详见[任务崩溃恢复](../architecture/daemon-connectors.md#执行中任务接管0390)。

Daemon 0.37.1 与平台协商启用任务控制后，平台每次续签的执行授权有效期为 5 分钟。已提交任务在断线时额外宽限 15 分钟。授权到期时 Daemon 开始停止任务。没有新增环境变量。停止确认、回读和回退见[连接器架构](../architecture/daemon-connectors.md#原生任务的执行和停止0371)。

数字员工的模型目录由平台自动更新。Daemon 0.25.0 和配套平台协商后，Daemon 随心跳检查标准配置文件的元数据。变化通知只含 Agent 类型。Codex 探测可额外回传经过校验的当前服务商标识。自定义启动位置或旧 Daemon 未发通知时，平台仍每 10 分钟复查。电脑忙时暂缓新探测。首次读取或手动刷新可自动等待最多 10 分钟，切换助手或离开页面会取消当前页面的等待。后台同步不依赖页面或桌面联动。

- Codex 使用独立的配置和 SQLite 目录。后台按需复制文件形式的登录信息、模型、提供商和沙箱设置，过滤个人通知、钩子及用户级 MCP。只在桌面钥匙串或自定义配置中可用的能力需要另行验证。
- Mac 上的 Codex 独立后台通过本轮私有 MCP 运行命令。只读、要求逐项确认的 untrusted 策略、自定义权限配置和模型探测不启用。命令仅能写项目和私有临时目录，不能写入项目中的 `.git`、`.codex` 和 `.agents`。命令不继承模型凭据或代理，不能联网或打开应用。模型联网、文件编辑、原生续聊和显式桌面联动沿用原有机制。
- Daemon 0.23.2 提供 `workspace_shell`、`workspace_continue` 和 `workspace_install`。普通命令默认等 35 秒，交互命令默认等 1.5 秒，单次等待最多 45 秒。命令未结束时返回终端编号，模型用它继续等待、向伪终端发送输入或停止程序。每次读取保留最近 64 KiB 输出。没有输入或输出达 10 分钟、失去授权、任务结束或达到平台截止时间会终止运行。终端编号只对当前客户端有效。
- 临时安装依赖要求 Daemon 的 PATH 能找到 npm 或带 pip 的 Python 3。一次最多 16 个包，支持 npm 包名和 `包名@版本`、Python 包名和 `包名==版本`。只允许 npm 公共仓库和 PyPI 已发布的 wheel。安装器不执行 npm 生命周期脚本，不编译 Python 源码，不接受任意 URL、私有仓库、Git、命令行选项或项目配置。单次下载合计最多 128 MiB，含索引。临时下载入口只在安装期间监听随机回环端口。
- 依赖通过 `NODE_PATH`、`PYTHONPATH` 和临时 npm 可执行目录提供给本轮后续命令。Node 可用 `require()`，纯 ESM 项目需按实际模块入口解析。个人配置、全局环境和项目锁文件不因安装而改变。下一轮如需使用可重新安装。
- ZCode 后台子进程使用独立用户目录，读取提供商配置的副本。Mac 后台可以单独加载 ZCode 安装包内的 Excel、PPT、Word 和 PDF 技能。普通问答只向模型提供可用技能的说明，模型调用时才加载相应的处理指令，所需的脚本运行环境、依赖和文件权限仍需在目标机上具备。后台默认不启动相应的侧栏预览服务，也不启用电脑和浏览器操作、Node REPL 宿主、移动模拟器和站点插件。找不到某项独立文件技能时，该插件沿用原生默认行为，资源消耗可能较高。只替换与上一版 Daemon 生成内容完全相同的后台配置，保留显式私有设置、个人客户端和项目 MCP 配置。
- ZCode 进程退出后，Daemon 只为最近结束的一个会话保留可识别的内置插件缓存，重启时也会回收遗留缓存。再次打开较早的会话时，CLI 会从安装包重建插件，首次回复可能稍慢。历史、日志、插件数据与第三方插件仍按会话保留。Windows 需要可用的 CLI 或桌面内置运行程序。
- DeepSeek 使用进程专用配置和独立会话存储。有桌面默认模型和配套 CLI 时可使用原生 ACP，后台只从 Cordis 配置导入模型目录和选择。连接测试与模型探测不复用正式会话。Mac 上的后台命令使用独立沙箱，支持只读或工作目录内写入，不支持额外挂载目录、交互式输入或提权。

新建本人助手时建议沿用自动生成的工作目录。首次使用时创建，原有助手及用户手选目录不变。相同目录中的项目文件、同一账号的额度与电脑资源仍会共用。隔离依赖适配器遵守上述目录约定，升级时应在测试账号上验证自定义入口。

升级前已绑定的会话保留原记录。缺少本机归属凭据的早期绑定暂停原生续聊，需新建会话或从历史消息创建分支。开启联动不会迁移已经独立运行的会话。旧 Daemon 仍按旧规则工作，先升级目标机再使用。

## Mac 桌面会话同步

以下设置只由机主在 Mac 版 Daemon 的本地启动环境指定。修改后重启 Daemon，使用登录项时也要同步更新该登录项的环境。本人 Codex 数字员工从 0.45.0 起自动发现原生服务，DeepSeek Harness 和 ZCode 从 0.46.0 起自动发现。设为 `0` 可明确关闭。启用后该应用符合条件的本人会话使用原客户端存储，可能出现在桌面历史里。共享使用、消息通道和探测仍走原有后台路径。

| 本地设置 | 允许的行为 |
|---|---|
| 未设 `SMBOT_CODEX_DESKTOP` | 0.45.0 起仅本人 Codex 数字员工自动发现运行中的可信本机服务。新会话没有可用服务时沿用独立后台。 |
| `SMBOT_CODEX_DESKTOP=0` | 关闭本机 Codex 联动，已绑定的原生会话不会改用新线程。 |
| `SMBOT_CODEX_DESKTOP=1` | 已有可信本机服务时同步本人会话设置。本人数字员工可在已绑定的原线程中续聊。普通桌面代发仍关闭。 |
| `SMBOT_CODEX_DESKTOP=collaborate` | 另允许通过已核实的原服务代发。提交前复核绑定、空闲状态和空队列。不会打开应用或跳转会话。 |
| 未设 `SMBOT_DEEPSEEK_DESKTOP` | 标准安装且已有桌面配置时，完全退出 Harness 后由官方 CLI 离线登记本机插件，下一次正常打开时生效。已停用或移除的插件不会自动恢复。 |
| 未设 `SMBOT_ZCODE_DESKTOP` | 标准安装、有本机服务商配置且未指定自定义入口时，通过原有 ACP 适配器和当前用户的会话库核对本人的数字员工线程。无需更换启动命令。 |
| `SMBOT_DEEPSEEK_DESKTOP=0` 或 `SMBOT_ZCODE_DESKTOP=0` | 关闭对应客户端的桌面联动。原生绑定暂停接续，不会换绑到新线程。 |
| `SMBOT_ZCODE_DESKTOP=1` | 配合下方启动器，只读打开的本人会话的模型和思考深度。网页不会点击窗口菜单。 |
| `SMBOT_DEEPSEEK_DESKTOP=1` | 标准安装的 Harness 完全退出后才尝试安装插件，尊重手动停用。可双向同步空闲会话设置。 |

**Harness 与 ZCode 消息同步（0.46.0）**。只对本人已验证的原生绑定生效。新会话确认接入后开启，已有绑定须在本机核实原生记录已对齐、无待处理输入。没有可用接入的新会话沿用隔离后台，已有后台会话不迁移。网页关闭同步后保留已保存的记录，再次开启须手动操作。平台和 Daemon 应配套更新，回退至旧版前先等待在途任务结束。

- Harness 的桌面插件使用原 Agent 的收件箱。网页可以向原生任务补充、排队、移除和中断。客户端原来的按键偏好保持不变，不修改全局模型和权限默认值。新建数字员工会话使用该会话的执行权限。审批与其他待处理输入仍交由原客户端处理。
- ZCode 的原 ACP 连接支持插话时继续使用该连接。Mac Daemon 0.47.0 起，已安装的 Daemon 发现标准 ZCode 应用及本机配置后，自动在自己的私有目录准备基于开源 CLI 0.18.4 的协同版本。没有同名入口时创建 `~/.local/bin/zcode` 链接。不会修改应用、终端启动文件、PATH 或模型配置。自定义 ACP、远程或自定义存储环境不会自动安装。已有进程无需退出，下一次通过协同入口恢复原会话后生效。
- `~/.local/bin` 不在 PATH 或发现同名命令时，可直接运行 `~/ServiceManagerBot/daemon/live/zcode`，沿用原有参数。交互式终端可在空闲时接收网页提问，生成时支持双向追加与中断。单次提示模式只在运行期间接收追加和中断。网页选择排队后，仍可继续补充当前任务。排队内容在目标机确认空闲并实际投递时进入终端。未接入的独立进程保留原有只读同步与释放后交接。建议使用 0.47.2 或更高版本。会话交接时会等候原会话确认思考档位，升级后本地连接入口会自动恢复。
- 若需撤销，执行 `node ~/ServiceManagerBot/daemon/smbot-daemon.cjs zcode-sync remove`。此操作只移除托管链接并记住停用选择。用 `zcode-sync install` 恢复，已有的其他文件或链接会保留。回退 Daemon 前先结束当前任务并撤销入口。

**手动开启问答同步（0.41.0 起）**。适用于已有未上传记录的原生会话、用户主动停止同步后的重新开启、旧版本和其他已开启桌面联动的助手。打开数字员工中自己助手的原生会话，完成第一轮后，点击输入区上方的「同步桌面消息」。会话须已绑定，桌面客户端须在线。共享使用者、后台隔离会话和旧版连接没有此入口。该开关不修改桌面端的权限或启动方式。

- 开启后，打开会话或存在自动交接时，平台从上次核对一致的位置开始保存后续完整问答，包含开启前尚未对齐的部分。消息标为「桌面同步」，时间为平台导入时间。停止同步会保留历史记录，撤销等待中的桌面交接，未发消息留在队列。再次开启可从已确认位置继续。
- 桌面生成中、等待审批或已有原生队列时，网页可以「排队发送」。在原生客户端处理审批或输入请求。使用旧观察组件且提示会话已打开时，切到其他会话并保持客户端在线。看到「同步后自动发送」可等待原会话释放，也可编辑或移除队列项。自动交接期限为 24 小时，超时或移除队首后请核对剩余队列，再点「继续发送」。
- 只同步可验证的用户文字、公开回复和任务状态。未完成、含附件或无法核验的轮次可能暂停同步。出现历史冲突或上次提交结果待确认时先核实原记录，不要重复投递或手工解除原生锁。

Daemon 0.34.0 与配套平台在数字员工输入区提示本人会话的占用和断连状态。释放桌面会话并保持客户端打开后会自动复查，未发送的草稿会保留。若提示记录不一致或结果待确认，请核对桌面执行结果，再从已确认的回复创建分支。首轮没有可信回复时请新建会话。升级前的 Harness 联动记录若缺少事件摘要，也需要这样处理。不要删除本机绑定或任务库来解除限制。详见[会话控制权和历史核对](../architecture/daemon-connectors.md#会话控制权和历史核对)。

**Codex 双向实时协同（0.45.0）**。平台与 Mac Daemon 均升级后，无需设置环境变量、修改 Codex 配置或替换启动入口。已有可信的本机共享服务时，本人新会话在首次成功绑定并完成后自动同步。打开从未设置过同步的旧原生会话时，目标机只在本地核对线程、目录、空闲状态、队列、历次输入和同轮补充。确认历史对齐后才开始同步。存在未上传问答、无法完整核对或正在使用时不会自动开启。手动关闭后，刷新、重连和升级都不会覆盖该选择。共享助手的其他使用者和独立后台会话不参与。

使用支持复用本机共享服务的 Codex CLI 时，可照常用 `codex resume` 选择原会话。不同服务或独立写入进程无法实时联动，同一目录也不保证是同一线程。0.44.0 需手动启用桌面联动及会话同步。

打开页面时，同步该线程已接受的文字、可公开的最终答复和任务状态。补充文字默认进入当前轮，显式排队由原服务处理。审批、等待输入、独占写入、断线或权限无法确认时保留原有处理方式。关闭同步前如需取消已交给 Codex 的排队项，先移除它们。未支持实时协同的 Daemon、其他 Agent 和未开启同步的会话继续使用原有流程。

**Codex 追问后暂停发送**。更新平台并将 Mac 上的 Daemon 升级至 0.42.1 后，保持 Codex 在线，在桌面结束当前操作，再打开数字员工中的原会话。即使未开启「同步桌面消息」，也会在本机核对追问和回答、拒绝或取消回执。确认只有这类差异后会恢复发送。原有失败提示保留，平台不会重发失败的消息。仅在原提示明确写着「本次未发送」且仍需执行时手动重试一次。若仍无法确认记录一致，请先核对桌面记录，必要时从已确认的回复创建分支。

Daemon 0.33.0 起，在「我的电脑 → 环境检测」中核对「桌面已连接」。升级后请更新联动组件并重启客户端，旧观察端缺失心跳时显示「桌面未连接」。旧观察组件提示占用时先结束本机操作，释放原会话并保持客户端运行。提交后断连先核实原任务结果。详见[连接与会话一致性](../architecture/daemon-connectors.md)。

从 0.32.0 起，启动或升级不会自动安装或改写 Codex 启动入口。0.45.0 之前没有设置桌面变量时，新会话使用独立后台。Mac 端本人已登记的原生数字员工线程可自动接续，显式设为 `0` 会暂停原客户端绑定。无需为续聊修改 Codex 配置。原写入端无法核验权限时，等待自然释放写锁，超时不投递。

**ZCode 旧版窗口设置观察入口（可选）**。仅需读取窗口模型与档位时，在没有运行任务时准备组件。新版消息同步无需执行以下命令。启动器使用私有管道，需由机主在完全退出 ZCode 后手动运行。检测到已有进程或无法确认状态时取消启动。

```sh
d="${SMBOT_DAEMON_HOME:-$HOME/ServiceManagerBot/daemon}"
node "$d/smbot-daemon.cjs" desktop-sync prepare
node "$d/smbot-daemon.cjs" stop
SMBOT_ZCODE_DESKTOP=1 node "$d/smbot-daemon.cjs" start
"$d/live/start-zcode"
```

**关闭旧接入** 更新启动环境并重启 Daemon 后停止同步。Codex 的旧启动入口在升级时保持原状，卸载时仅撤销本安装管理的入口。原有 Harness 插件不会在客户端运行期间卸载。需要移除时，先关闭自动安装并完全退出 Harness，再执行以下命令。

```sh
d="${SMBOT_DAEMON_HOME:-$HOME/ServiceManagerBot/daemon}"
node "$d/smbot-daemon.cjs" desktop-sync remove
```

## Codex 本人授权

本节仅用于旧版和曾绑定本地授权的会话。0.30.0 配套平台的新数字员工会话无需此文件，删除文件也不会关闭新会话的自主执行。Daemon 0.10.0 支持在目标机的 Daemon 数据目录内放置一份 `codex-owner.json`。默认无授权。由电脑所有者在本机配置，不能从聊天请求或助手配置页面指定。完全访问允许以本机登录用户的身份访问工作目录外的文件、执行命令和联网，不再逐次请求批准。

该文件是一个只包含以下字段的 JSON 对象。节点、账号、电脑和助手标识取自对应的配对与登记记录。文件不含令牌，不入库。macOS 和 Linux 要求普通文件，归运行账号所有，权限设为 `0600`，工作目录使用规范化绝对路径。

| 字段 | 值 |
|---|---|
| `nodeId`、`generation` | 当前节点 ID 和握手配对代次，后者为正整数 |
| `ownerId` | 助手所有者的数字账号 ID，正整数 |
| `hostId`、`agentId`、`agentName` | 电脑 ID、助手 ID 与名称，精确匹配 |
| `cwd` | 已登记的工作目录，精确匹配 |

仅本人通过数字员工在该助手会话中提问时应用。更改配对、名称或目录后应复核授权。删除文件可停止后续授权，不终止已运行的任务，也不会改写 Codex 已保存的线程设置。已授予过完全访问的会话在授权失效后停止发送，需在 Codex 核对并调整原生权限。需要继续普通对话时可新建会话，保留原有历史。不要通过删除绑定库解除限制。

完全访问与桌面联动独立。只配置本人授权仍使用独立后台。需要桌面原生队列时另见 [Mac 桌面会话同步](#mac-桌面会话同步)。队列沿用原会话已有权限，无法核对原会话、授权、模型、档位或队列时停止。已提交但结果不明时先核对原会话，避免重复发送。

### 超级助理真实模型评测

`SMBOT_EVAL_GLM_KEY` 仅供开发机[按需运行周报或项目对照](assistant-evals.md#使用真实模型复测)时注入评测进程。服务端启动、离线评测和默认单元测试均不需要该变量。脚本固定调用智谱 Coding Plan 的两个可选模型之一，不读取成员配置。
