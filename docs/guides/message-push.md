# 服务经理智能团队 消息推送指南（后台 /push + 推送 MCP）

> 覆盖独立「消息推送」面：后台 Web `/push`（登录 Cookie 会话）与推送专用 MCP 密钥接入（`/mcp/message-push` Streamable HTTP）。
> 不覆盖：管理 Bearer（`eabot_config/smbot_admin.token`，它既不能发消息也不能管密钥）、WeLink 账号绑定派发（`/api/admin/dispatch` 与 `access_policy` 的 adminBindings）、Bot 聊天白名单（dm_whitelist 等，消息推送完全不读它们），以及**角色派发 MCP**（旧 `/mcp` 端点与令牌接口 `/api/admin/mcp-tokens`，见 [mcp-messaging.md](mcp-messaging.md)）——那是「以绑定工号身份、按角色推送范围发私聊」的另一条通道；消息推送有自己独立的端点、密钥与存储，不与它互通，也不改动它的任何行为。
> 本文只写产品口径与运维步骤，不记录任何一次验收或运行的结果。文中出现的姓名、工号、账号均为合成身份（与 `apps/smbot/tests/mcp-message-push.test.ts` 同款），不对应任何真实员工；真实人员数据只存在于受保护的运行环境（在线目录接口），不入库、不截图、不进工单。

## 一、能力边界（先读）

- **单人确切私聊，无广播**：一次发送只允许一位确切收件人。Web 确认界面一次一人；MCP 的 `send_message` 只收单个账号。不存在任何群发/广播入口——「全员范围」密钥也只是“可向目录内任意收件人发”，仍逐条发送。
- **收件人唯一事实来源是在线员工目录**（W3 找人搜索，见第二节）。Cookie 缺失或失效、接口报错或超时时，所有涉及收件人的操作都 fail closed：检索/预览和密钥白名单保存失败，确认发送会中止且返回未提交或部分结果，不会沿用旧结果，也不会回落到 Bot 聊天白名单。
- **两套凭据互不通用**：Web `/push` 只认后台登录 Cookie 会话（`smbot_session`，同源）；`/mcp/message-push` 只认消息推送密钥（`smcp_` 前缀）的 Bearer。管理 Bearer、Cookie 会话与角色派发 MCP 令牌（`smbmcp_`）调 `/mcp/message-push` 一律 401；消息推送密钥调不了任何管理接口，也调不了旧 `/mcp`。
- **发送模式随装配自动确定**：未连 WeLink 网关（开发/自测默认）时只写**隔离发件箱**（`data/smbot-outbox.jsonl`，隔离模式在 `data/smbot-dev/` 下），不外发；只有现网切换（`SMBOT_CONNECT_GATEWAY=1`，见 [运行手册](runbook.md)）后才提交网关。预览徽标与发送结果都会标明当前模式（outbox/gateway）。
- **提交 ≠ 处理/送达/已读**：gateway 模式下的 `submitted` 只表示**成功提交到网关连接**（发送层对私聊文本不携带请求 ID、也收不到网关回执，仅确认写入了连接）；网关是否处理、消息是否送达对方、对方是否已读**均无法确认**，发送结果不跟踪这些。

## 二、在线员工目录（W3 找人搜索）

收件人目录不做本地维护：服务在每次检索与核验时实时查询 W3 找人搜索接口，只返回在职人员。

### 2.1 接口与请求

| 项 | 值 |
|---|---|
| 接口 | `POST https://ai.huawei.com/unisearch/isp_unisearch__employee`；可用 `SMBOT_DIRECTORY_URL` 覆盖（隔离验收指向本地桩服务） |
| 鉴权 | 只用登录 Cookie；请求头 `Cookie`、`Origin: https://ai.huawei.com`、`Content-Type: application/json`；**不跟随跳转**（避免把 Cookie 带去别的主机） |
| 请求体 | `{ app_id:"S007019", w3_version:2, tenant_id:"82eb927a-cc3e-11f0-bfad-02550c0b308d", search_txt, sort:2, page_index:1, page_size:20, custom_params:[…] }` |
| 只查在职 | `custom_params` 固定 `dismission_flag:"N"`（在职）、`person_type:[]`（全部在职人员，含外部员工、实习生、租赁人员）、`language:"zh"`（中文部门名；发 `cn` 会拿到英文部门名） |
| 超时 | 单次 5 秒；并发上限 5 |

### 2.2 返回与裁剪

- 只取四项：`employee_cn_name` → 姓名、`empNumber` → 工号、`w3_account`（或 `welink_id`）→ WeLink 账号、`department_name` → 部门（只用于界面区分同名人员）。
- 姓名、工号、账号任一缺失、账号不是完整 WeLink person 账号、姓名含控制字符的记录整条丢弃；按账号去重。部门缺失或非法时置空，不因此丢记录。
- 部门不参与身份核验（预览一致性比对与发送前复核都只看姓名与工号），也不进审计。手机号、邮箱等其它字段一律丢弃：不落盘、不进日志、不回给调用方。
- 服务只在内存里缓存**检索结果** 30 秒（上限 500 条）；按账号核验（预览、发送前逐片复核、白名单保存）**每次都重新查询**。

### 2.3 Cookie 获取与文件（运行态，gitignored）

Cookie 由服务自己获取，办法借鉴 `ops_cli` 的 IDaaS 浏览器登录（不依赖 ops_cli，也不读它的会话文件）：

1. 后台 `/push` 收件人检索失败（目录不可用）时点「登录员工目录」，或直接调 `POST /api/admin/message-push/directory/login`（登录会话 + 同源）；
2. 服务生成 `clientId` 并返回登录页地址 `https://console.his.huawei.com/jalor_studio_service/studio/login?clientId=…`，由管理员在浏览器里完成 SSO/MFA；
3. 服务长轮询 `…/longpolling?clientId=…`（最长 8 分钟，不跟随跳转）取回 Cookie，校验含 `hwsso_login`，再用在线目录接口试查一次；
4. 接口接受才原子写入 `eabot_config/smbot_w3_cookie.txt`（先写 `.tmp` 再改名），目录提供方下次请求即生效。接口不接受、登录未完成、超时都不落盘。

**自动续签**：服务每 30 分钟、以及查询遇到登录失效时，会带上现有 Cookie 静默重走一次登录流程换取新 Cookie（SSO 会话仍有效时服务端直接放行，不需要浏览器），校验通过后原子替换文件；换新失败会进入 1 分钟冷却并记一条日志。只有 SSO 会话彻底过期（需要人工登录）时才要点「登录员工目录」。

| 项 | 值 |
|---|---|
| 文件 | `eabot_config/smbot_w3_cookie.txt`（连同 `.tmp` 一起 gitignore） |
| 内容 | 一行 `Cookie` 头字符串（可带 `Cookie:` 前缀，会被去掉） |
| 生效 | 每次请求重读，替换文件立即生效，无需重启 |
| 状态 | `GET /api/admin/message-push/directory/login` 返回 idle / waiting（含登录页地址）/ done / failed；`DELETE` 取消等待。响应与日志都不含 Cookie |
| 过期 | SSO 会话彻底过期后自动续签会失败，页面提示「登录已失效」并给出「登录员工目录」入口 |

兜底：也可以手工把浏览器里 `ai.huawei.com` 的 Cookie 头字符串写进该文件（写 `.tmp` 后改名覆盖，不要原地编辑）。

Cookie 是登录人的个人凭据，所有目录查询都以该账号身份发出。**不要**把 Cookie 写进仓库、文档、工单、日志或截图；不要解除 gitignore。

### 2.4 fail closed 行为

Cookie 缺失或为空、接口返回非 200、非 JSON、正文 `status` 不是 `success`（未登录时是 HTTP 200 且 `status:"401"`）、超时或网络错误时，相关操作一律 fail closed（失败结果不缓存；30 秒内的检索缓存仍可返回，见 2.2，预览与发送前复核不受缓存影响），但调用面返回形态不同：Web 收件人检索与 Web 预览返回 HTTP `503 directory_unavailable`（文案区分「未配置登录 Cookie」「登录已失效，请重新获取 Cookie」「暂不可用」，收件人区同时给出「登录员工目录」入口）；MCP `list_recipients` 在 MCP 工具结果中返回结构化工具错误，不是外层 HTTP 503；白名单密钥保存会因目录查询失败返回 HTTP `503 directory_unavailable`，而目录可用但指定账号不存在或已离职时返回 `400 recipient_not_active`。Web 发送已消费一次性凭据后，逐片复核会把目录故障作为结果返回（零个已确认提交分片时 `not_submitted`，已有成功提交分片时 `partial`，带 `directory_unavailable` 原因码），不能把它概括为 HTTP 503。网关传输异常时计数仅反映发送层确认成功提交的分片，不是网关处理或送达回执；结果未知时先核实，不要据计数断言对方未收到。错误不回显 Cookie、检索词与响应内容；服务端日志只记原因码（如 `auth_expired`、`timeout`、`http_500`）。登录失效时先由自动续签（2.3）静默换新并重试一次；仍失败才需要重新登录或手工替换文件。

两种不算故障的情况：接口对个别检索词返回 `status:"fail"` 且 `error_code:"Error.001"`（通讯录敏感词拦截）时，按检索词被拒处理——HTTP 400 `query_rejected`，文案提示换用工号或完整账号；`status:"success"` 但没有结果列表时按「无匹配」处理。

### 2.5 发布前置核对

正式启用消息推送前必须完成：

1. 已在后台 `/push` 点「登录员工目录」完成登录（Cookie 文件已生成），并用本人姓名、工号、账号各检索一次确认可用；
2. 确认 Cookie 失效时相关操作按各自接口契约 fail closed（检索/预览返回 503；发送会返回未提交或部分结果和原因码），这是安全默认，不是放行；
3. 若要真实外发，先完成现网切换前置（网关连接、`SMBOT_DATA_MODE=shared` 等，见 [运行手册](runbook.md)），未连网关前一切“发送”都只进发件箱；
4. `logs/` 目录可写（审计落盘，见第五节）。

### 2.6 批量按账号解析（`directory/lookup`，其它后台页面共用）

只读批量解析接口 `POST /api/admin/message-push/directory/lookup`，供其它后台页面按工号展示姓名与部门（消息网关页的人员名单即来自它）：

- 请求体 `{accounts: string[]}`：1–500 个 WeLink 账号；数量越界或类型不对返回 HTTP 400 `invalid_accounts`。账号经大小写 / 首尾空白归一后去重，不是完整 WeLink 账号的条目按「未解析」原样返回，不拖垮整次解析。
- 返回 `{employees:[{name, employeeNo, account, department}], unresolved: string[]}`；字段裁剪口径同 2.2（只取姓名 / 工号 / 账号 / 部门，其余一律丢弃）。
- 需要登录会话且同源；目录不可用（含 Cookie 缺失 / 失效）返回 503 `directory_unavailable`，调用方回落为只显示工号。
- 服务端内存缓存约 5 分钟（含「查无此人」，目录故障不缓存）：不落盘、不发消息、不写审计。
- 添加人员时的单人检索沿用 `GET /api/admin/message-push/recipients?query=`（只返回在职人员）；目录搜不到时可手输 WeLink 工号。

## 三、后台 Web `/push` 使用（操作人）

### 3.1 入口与登录

- 后台 Ctrl+K「更多页面」中的「消息推送」，或直接访问 `/push`（正式入口 `http://127.0.0.1:3111/push`，见第六节）。
- 用平台账号密码登录（Cookie 会话）。**不需要**绑定 WeLink 工号，也用不到 `smbot_admin.token`。已完成首次改密的平台账号均可使用此页，具备向在线目录内任意在职员工逐个推送的能力；平台账号不按人员名单或角色推送范围限制。只有账号名册与账号创建/重置接口由保留账号 `admin` 专用。
- 页面两个 Tab：**发送**（检索 → 编写 → 预览 → 确认）与**推送密钥**（第四节）。

### 3.2 检索收件人

- 输入 2–80 个字符（NFKC 归一后）的姓名、工号或完整 WeLink 账号。
- **工号与账号列只做完整匹配**（两列恰好同时命中时两条都返回，由操作人自己选择）；没有完整命中时才按姓名包含匹配。
- 单次最多返回 20 条，超出时界面提示结果被截断（`truncated`），请换更精确的检索词。
- 每条结果附带部门，用于区分同名人员；部门会随人员调动变化，只作展示，不作为核验依据。
- Web 会话可检索全部在职人员（相当于 all 范围）；已离职的人检索不到。
- 检索面宽、发送面窄：即使能检索到目录内全部生效员工，**发送仍必须从结果中显式选定一位经目录核验的确切员工**——Web 没有按检索结果批量发送、也没有“向全员发送”的入口。

### 3.3 编写正文

- 编辑器支持受限富文本：段落、粗体、斜体、无序/有序列表（可嵌套）、硬换行。提交给后端的是受限结构化 JSON，**不接收 HTML**，富文本只用于生成纯文本。
- 服务端把文档收敛为纯文本，**上限 6000 个 UTF-16 码元**（即 JavaScript 字符串长度口径；多数 emoji 等增补平面字符计 2）。控制字符与孤立代理项会被拒绝。
- 超长文本自动按行分片（约 1200 码元/片，不切断代理对）；多片时每片带 `(i/n)` 前缀，逐片原文会在预览中展示。

### 3.4 预览 → 确认发送（一次性凭据）

流程是强制的：**检索选人 → 编写 → 生成预览 → 勾选确认 → 发送**。

1. 「生成预览」由服务端返回：已核验收件人的姓名、工号与完整账号、纯文本全文、全部逐分片原文（单片也展示）、分片数、当前模式徽标、有效期倒计时，以及一次性发送凭据 `confirmation`。**预览与实际投递共用同一分片结果**：展示的逐分片原文（多片含 `(i/n)` 前缀，单片即正文）就是之后逐片提交的文本内容。服务端返回信息不完整或内部不一致时界面禁止发送。
2. 凭据规则：
   - **有效期 3 分钟**，过期即作废；
   - **一次性**：无论发送成败，用过即作废；结果未知时也不能重放同一凭据；
   - **绑定当前登录会话**：换账号、重新登录后旧凭据不可用；
   - 重新生成预览会在服务端替换同一登录会话的旧预览；发送时服务端会在开始投递前同步消费凭据。
   - 草稿或收件人在页面本地变化时，界面会清除当前预览与勾选并丢弃已过时的在途预览响应，但不会向服务端发送“撤销预览”请求。旧服务端凭据仍绑定原收件人和正文，不会被用来发送新草稿；当前界面要求重新生成预览并重新勾选确认。
3. 「确认发送」请求体只能携带 `confirmation` 一个字段，不能借确认替换收件人或正文。
4. **每个分片发出前都会复核**：登录会话仍有效、收件人仍在允许范围、在线目录仍可用（每次重新查询）、该员工的工号与姓名未变化。任一不满足即中止后续分片（返回 `partial`/`not_submitted` 与原因码，如 `source_revoked`、`recipient_out_of_scope`、`directory_unavailable`、`recipient_unavailable`、`recipient_changed`、`send_failed`）。

### 3.5 发送结果与错误处理（不自动重发）

| 结果 | 含义 | 处理 |
|---|---|---|
| outbox + `submitted` | 模拟发送完成：只写了模拟收件箱，未提交网关 | 开发自测的正常态 |
| gateway + `submitted` | 已成功提交到网关连接：**不能确认网关处理、送达或已读**（无私聊回执） | 无需处理；确需核实走线下渠道 |
| `partial` | 发送层确认有部分分片提交成功；其余分片未确认提交 | 先核对（发件箱/网关侧/审计）；结果未知时不可据计数推断未送达，再决定是否重新预览重发 |
| `not_submitted` | 发送层未确认任何分片成功提交 | 按错误码排查（目录、范围、会话），并先核实任何结果不明的请求，再重新预览手动确认 |

网络异常、超时等**结果未知**的情况：先核实再动手，**系统不自动重发**；重发必须重新生成预览并手动确认。`sentChunks` 只计发送层已确认成功提交的分片，不是网关回执；异步传输异常时不应据此断言消息绝未到达。开发期核对手段是发件箱文件（`data/smbot-dev/smbot-outbox.jsonl`）与审计记录。

## 四、MCP 接入（脚本/自动化调用方）

### 4.1 密钥管理（/push →「推送密钥」Tab）

管理走独立接口 `/api/admin/message-push/keys`（列表 `GET` 返回 `{keys, enabled}`；签发 `POST`、调范围 `PATCH`、撤销 `DELETE`），与角色派发令牌接口 `/api/admin/mcp-tokens` 互不通用、互不可见。

- 密钥**属于签发它的登录账号**：每个账号独立管理自己的密钥、互不可见，每账号最多 **5 把**（超限 `too_many_keys`，删除后可补签）。管理操作只认 Cookie 会话（管理 Bearer 一律 401），并要求同源。
- **入口停用时只能看和撤**：列表里的 `enabled` 表示**当前监听**是否注册了推送 MCP 入口——UI 绑定回环地址时为 `true`；经管理 API 端口访问、或 UI 绑定非回环地址时为 `false`。`enabled:false` 时该监听上仍可查看与撤销本人密钥，但**不能签发、不能调整范围**，页面按停用状态显示；已签发的密钥本身不受影响，入口启用后即可正常使用。
- 名称 1–64 个 JavaScript 字符（trim 后计数）、不含控制字符；仅签发时设置，现有密钥不能通过范围调整改名。
- 每把密钥**独立配置范围**，二选一：
  - `whitelist` 白名单：用通讯录检索选取收件人，单次提交最多 1000 条，**去重后 1–100 个**；每个账号必须在职（否则 `400 recipient_not_active`，防止把失效名单写进密钥）。
  - `all` 全员：创建或每次保存范围时都必须勾选「我已知晓风险」显式二次确认（`confirmAll:true`），且不带名单；编辑现有全员密钥也须重新勾选。**全员 ≠ 广播**——只是收件人不再受白名单限制，发送仍是一次一个确切账号。
- **一次性明文**：签发成功弹窗里显示完整令牌一次（`smcp_` 前缀 + 43 字符 base64url 随机），关闭弹窗即不可再查；不写缓存、不落日志、不进审计。令牌丢失只能撤销重签。
- **运行时只存哈希**：落盘文件 `eabot_config/smbot_push_mcp_keys.json`（gitignored，结构 `{version, keys:[...]}`）只存 SHA256 哈希与元数据（名称/范围/签发账号/时间），绝不落明文；原子写（`.tmp` + rename）并尽力收紧权限（Windows 上仅只读位生效）。它与角色派发令牌文件 `eabot_config/smbot_mcp_tokens.json` 是两个独立文件，互不迁移。
- **失效即时且多条路径**：删除密钥后该 Bearer 立即 401；调整范围立即生效（每次调用都重读存储）；**签发账号被删除后其名下密钥立即全部失效**（入口认证与逐分片复核都会重查账号存在）。
- **存储损坏 fail closed**：密钥文件损坏时所有鉴权直接 401、管理操作报 `500 token_store_corrupt` 且**绝不覆写**原文件，须人工核对处理后再恢复。

### 4.2 `/mcp/message-push` 端点（Streamable HTTP）

| 项 | 口径 |
|---|---|
| 位置 | 推送专用端点，**不复用也不影响**角色派发的 `/mcp`（后者口径不变，见 [mcp-messaging.md](mcp-messaging.md)）。只注册在后台 **UI 监听**上，且仅当配置的监听地址（`SMBOT_HOST`）为回环（`127.0.0.1` / `::1` / `localhost`）时：正式入口 `http://127.0.0.1:3111/mcp/message-push`。管理 API 监听与其他非回环绑定一律不注册该端点（密钥页相应显示停用，见 4.1） |
| 运行时防护 | 注册之外**每次请求再按实际连接复核**：实际 socket 远端地址与 Host 头都必须是回环，不满足按 404 处理（不暴露入口）；带 Origin 时还须与 Host 同源，否则 403 |
| 部署注意 | 现网进程以 `SMBOT_HOST=0.0.0.0` 绑定运行（仓库 PM2 配置与运行手册已按此记录）——该形态下 `/mcp/message-push` 不存在、密钥页显示停用属预期；为生产启用推送 MCP 是需要单独决策的本机（回环）部署动作，**不得**为了开它静默修改共享的 `SMBOT_HOST`（会改变既有客户端的访问方式），须连同客户端依赖一起评估 |
| 传输 | Streamable HTTP、无状态、JSON 响应；无 SSE 会话 |
| 认证 | 仅 `Authorization: Bearer <MCP 密钥明文>`（`smcp_` 前缀）；管理 Bearer、Cookie 会话与角色派发令牌（`smbmcp_`）一律 401；**含 initialize 在内** |
| GET / DELETE | 一律 **405**（同样先过回环与同源校验） |
| 请求体 | 上限 64 KiB（超限 413）；JSON-RPC 批量数组拒绝（400，防绕过限流） |
| 限流 | 每把有效密钥 **20 个 HTTP 请求/分钟**（滑动窗口，内存实现），**initialize 也计数**；超限 429 并带 `retry-after` 秒数 |

### 4.3 工具 `list_recipients`

- 入参 `query`：至少 2 个字符的姓名、工号或完整 WeLink 账号。
- **只在当前密钥授权范围内检索**：白名单密钥检索不到范围外的人（返回空，不报错、不泄露范围）；已离职的人任何密钥都检索不到。
- 最多返回 20 条（`truncated` 标志同 Web）；返回项含部门，仅用于区分同名人员。

### 4.4 工具 `send_message`

入参（全部必填）：

| 参数 | 约束 |
|---|---|
| `recipient` | **单个完整的 WeLink 账号**（person 账号，如 `t00900001` 形态）。**不能用 HR 工号（employeeNo）代替**——工号只用于检索定位 |
| `text` | 纯文本正文，不支持格式排版；上限 6000 UTF-16 码元，规则与 Web 相同 |
| `confirm` | 必须显式传 `true` 才会真正发送 |
| `request_id` | 调用方生成的 **UUID**（幂等键） |

行为口径：

- **幂等限当前进程**：同一密钥同一 `request_id` 在 **24 小时内**重复提交会返回 MCP 工具错误 `duplicate_request`，不重复发送。该错误码不是外层 HTTP 409；它出现在 `tools/call` 的工具结果中。幂等状态只在服务进程内存中，**服务重启后即失效**（重启后换新 UUID 再发）。
- **不要自动重试**：结果异常（`duplicate_request` 以外的错误）时结果可能未知，先人工核对状态（审计记录、发件箱、网关侧）再决定；确认需要重发时使用**新的** `request_id`。
- 返回 `{ ok, mode, status, sentChunks, totalChunks, code? }`：`status` 三态与 Web 相同（`submitted`/`partial`/`not_submitted`）；`mode=outbox` 表示只进模拟收件箱，`mode=gateway` 表示已提交到网关连接——同样**只是写入连接，不能确认处理/送达/已读**。
- 发送中每个分片都会重查密钥存在、签发账号存在、收件人在范围且在线目录记录未变（每次重新查询），撤权即刻截断。

### 4.5 调用示例（合成身份，无真实令牌）

客户端接入地址是 UI 入口加 `/mcp/message-push`（如 `http://127.0.0.1:3111/mcp/message-push`，传输类型 Streamable HTTP）；**不要**配成角色派发的 `/mcp`——两套端点、两套凭据。鉴权头形如 `Authorization: Bearer <你的密钥明文>`（令牌值只存在于你的密钥保管处，绝不写入脚本仓库、文档或工单）。以下是 `tools/call` 的 `arguments` 示例，身份均为合成：

`list_recipients`：

```json
{ "query": "张三" }
```

`send_message`：

```json
{
  "recipient": "t00900001",
  "text": "【合成示例】值班提醒：请核对今日值班表。",
  "confirm": true,
  "request_id": "0f8a4c2e-5b6d-4e7f-9a1b-2c3d4e5f6a7b"
}
```

预期（未连网关的实例）：`{ "ok": true, "mode": "outbox", "status": "submitted", "sentChunks": 1, "totalChunks": 1 }`——即只写模拟收件箱。用相同 `request_id` 再提交一次会得到 `duplicate_request`。

## 五、审计（脱敏口径）

- 位置：`logs/admin-audit.jsonl`（gitignored 运行态）。审计写入失败不阻断业务。
- **发送动作**（`message_push`，类别「对外派发」）：操作人记为 `web:<后台账号ID>` 或 `mcp:<密钥ID>`；收件账号只记**尾四位**（`***xxxx`）；范围字段只记模式、正文字数、状态、分片计数与原因码。**绝不记录**消息正文、完整账号、白名单。
- **密钥管理**（`mcp-key-create/update/delete`，类别「名单与策略」）：只记密钥 ID、操作账号 ID、范围类型与人数（`mcp:all` / `mcp:whitelist:N`）。**绝不记录**密钥名称、明文令牌、名单内容。

## 六、自测与验收（先读 [AGENTS.md](../../AGENTS.md)）

涉及后台自测、部署或回滚，**先读 [AGENTS.md](../../AGENTS.md)**：后台交付统一使用 `http://127.0.0.1:3111`，隔离验收用独立工作树、运行目录和空闲回环端口，验收后关闭临时实例。

### 6.1 离线自测（不碰任何真实系统）

```powershell
npm run typecheck
npm test
npm run build
```

集成用例 `apps/smbot/tests/mcp-message-push.test.ts`：在临时隔离运行目录（`mkdtemp`）里放置**合成** Cookie 文件与合成后台账号，员工目录指向本地桩服务（`apps/smbot/tests/w3-directory-stub.ts`，合成人员），发送层用 OutboxTransport 只进内存发件箱——**不连网关、不读真实账号配置、不触网、零真实外发**。覆盖：官方 SDK 客户端 initialize/listTools/callTool 全链路、入口安全（仅回环+同源、仅密钥 Bearer、GET/DELETE 405、20 请求/分限流）、工具语义（范围过滤、confirm+request_id 幂等）、密钥管理（配额、白名单校验、明文只返一次、落盘只存哈希、撤销/改范围/删账号即时生效）、存储损坏 fail closed、审计脱敏。Web 发送与密钥管理接口另有 `apps/smbot/tests/admin-message-push.test.ts`，在线目录提供方另有 `apps/smbot/tests/w3-directory.test.ts`（同样全合成数据、零外发）。

### 6.2 浏览器验收（3111 正式入口与隔离端口回退）

- 正式入口固定 `http://127.0.0.1:3111`。若 3111 已有在运行的实例（现网或他人验收中），**不要停止原进程**：按 AGENTS.md 用独立工作树 + 独立运行目录起临时实例，并用空闲回环端口错开三个端口（`SMBOT_UI_PORT` / `SMBOT_ADMIN_PORT` / `SMBOT_CALLBACK_PORT`；4080/4081/4082 禁止占用），首次启动用 `SMBOT_ADMIN_PASSWORD` 设合成密码。`/mcp/message-push` 跟随 UI 端口。
- 验收要点（隔离实例、桩目录服务）：登录 `/push`；Cookie 缺失或失效时检索/预览 503、确认发送界面关闭、密钥白名单保存拒绝；恢复后检索→核对姓名/工号/完整账号和全部分片→重新勾选→确认发送（outbox 模式，核对仅生成合成帧）；预览凭据过期或重放后被拒，页面改稿后需重新预览并确认；签发密钥→`list_recipients` 范围内检索→`send_message` 需 confirm+UUID、重复 `request_id` 返回 MCP 工具错误；撤销密钥后立即 401；密钥文件只含哈希；审计记录脱敏。
- 验收结束关闭临时实例；**验收结果记录在发布材料里，不写进本指南**。

## 七、边界与禁令汇总

1. 不支持广播/群发；一次一个确切收件人（Web 与 MCP 一致）。
2. 目录 Cookie 与 MCP 密钥文件是运行态：不入库、不截图、不进工单；替换 Cookie 文件用 `.tmp` + rename，不要在运行时原地编辑；目录查询结果不落盘。
3. 管理 Bearer（`smbot_admin.token`）不是消息推送凭据；MCP 密钥也不是管理凭据；Web 推送无需 WeLink 绑定。
4. 推送 MCP（`/mcp/message-push`、`smcp_` 密钥、`smbot_push_mcp_keys.json`）与角色派发 MCP（`/mcp`、`smbmcp_` 令牌、`smbot_mcp_tokens.json`）是两套独立凭据与存储，互不通用；本面不改变角色派发的任何行为。
5. 开发期不连网关（不设 `SMBOT_CONNECT_GATEWAY=1`）；禁止占用 4080/4081/4082。
6. 发送失败、超时、结果未知一律不自动重发：先核对（发件箱/审计/网关侧），再重新预览（Web）或换新 `request_id`（MCP）手动重发。
7. MCP 幂等只在单进程 24 小时内有效，跨重启不保证；限流按密钥计数（含 initialize），别拿密钥当高频通道。
8. 真实人员数据、真实身份、Cookie 与密钥明文绝不写入文档、示例、工单或日志。
