# EAbot 配置指南

> 配置化改造（`docs/config-driven-design.md`）落地后的运维手册。
> 目标读者：部署/运维人员。所有配置项的字段定义在 `eabot_config/config.schema.json`。

## 一、配置文件总览

| 文件 | 作用 | gitignore | 变更方式 |
|---|---|---|---|
| `eabot_config/config.json` | 主配置（L0 部署 + L1 策略） | ✅ 是 | 直接编辑 |
| `eabot_config/secrets.json` | 凭据（L0） | ✅ 是 | 直接编辑 |
| `eabot_config/local.json` | 本机覆盖（可选，深合并） | ✅ 是 | 直接编辑 |
| `eabot_config/config.example.json` | 可入库模板 | ❌ 否 | 提交 git |
| `eabot_config/config.schema.json` | 字段定义/类型/默认值 | ❌ 否 | 提交 git |

加载顺序：`config.json` → `local.json`（深合并覆盖）→ `secrets.json`（凭据合并优先）。
同一字段后加载的值生效。

> ⚠️ **为什么叫 `eabot_config/` 而不是 `config/`**（十三章）：WeLinkBot.exe 以
> 自身所在目录为工作目录创建 `config/config.json`（含 robot_api_key/ws_port）。
> 若有人把 WeLinkBot.exe 拷进 EAbot 项目目录启动，它会把自己的配置写进
> `config/`——与 EAbot 同名目录结构性冲突。目录名带进程身份后两边永不再相遇；
> 此时 WeLinkBot 写入的 `config/` 文件会**显式出现在 git status**（不再被忽略），
> 看到即知道它被拷错位置了。旧部署升级后首次启动会**自动迁移** `config/*` →
> `eabot_config/`（幂等；若旧配置已含 WeLinkBot 字段则拒迁并提示人工恢复）。

## 二、分层模型（L0~L3）

| 层 | 内容 | 热加载 |
|---|---|---|
| **L0 基础设施** | 凭据（secrets.json）+ 部署路径/端口/数据文件路径 | ❌ 需重启 |
| **L1 策略** | 白名单、权限、阈值、超时、@ 名单、账号正则 | ✅ 5 秒内 |
| **L2 内容** | `prompts/*.md` + `templates/*.json` | ✅ 5 秒内 |
| **L3 运行态** | 会话/任务/监听规则数据（state.json 等） | 由代码管理 |

改 L1/L2 文件保存后，bot 后台线程（5 秒轮询）自动重载并打日志
`[配置] ✅ 热重载生效`；改 L0 会打 WARN 提示需重启（进程内仍是旧值）。
手动触发：管理员私聊发 `/config`（立即重载）或 `/config show`（查看当前生效值）。

## 三、L0 基础设施字段（改完必须重启）

### 3.1 部署（`eabot_config/config.json`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `ws_url` | `ws://127.0.0.1:4080` | WeLinkBot.exe WS 桥接地址 |
| `callback_port` | `4081` | HTTP 回调端口（send_msg.py 走它发消息） |
| `source_repo` | （必填） | WeITSM 源码工作区根目录；启动时校验存在，缺了直接退出 |
| `codeagent` | （必填） | codeagentcli 可执行文件路径；同上校验 |
| `codeagent_cwd` | `""` | codeagent 工作目录 |
| `codeagent_ca_cert` | `""` | CA 证书路径 |
| `welinkbot_exe` | `""` | WeLinkBot.exe 路径；留空按 `path_search_hints` 探测（支持 `*` 通配） |
| `welinkbot_config` | `""` | WeLinkBot 配置路径 |
| `records_dir` / `state_file` | `records` / `state.json` | 运行记录/会话状态 |
| `data_files` | （9 项默认表） | L3 数据文件路径表：faq/faq_pending/faq_review/watchers/tasks_system/tasks_user/scheduler_state/state/duty |
| `path_search_hints` | （2 项默认） | 空路径探测候选；占位符 `{base}`=项目根、`{home}`=用户目录 |

### 3.2 凭据（`eabot_config/secrets.json`）

| 字段 | 说明 |
|---|---|
| `agent_app_id` / `agent_api_key` | SDK 常驻 serve 后端凭据；缺了自动回落 `-p` 模式 |
| `ws_secret` | WeLinkBot WS 认证口令（空=不校验） |
| `codehub_token` | 预留：CodeHub MR 查询 |

## 四、L1 策略字段（改完 5 秒自动生效）

### 4.1 身份与 @ 识别

| 字段 | 默认 | 说明 |
|---|---|---|
| `group_id` | （必填） | 默认群（chat_key 兜底，不限制响应范围） |
| `self_sender` | （必填） | 机器人 WeLink 公共账号（防自激用） |
| `admin_acct` | （必填） | 管理员：FAQ 审核批复、/config、跨人操作 |
| `bot_display_name` | 自动推导 | 回复前缀/防自激/值班提醒共用；留空从 self_sender 去 `p_` 推导 |
| `bot_mention_names` | 兼容名单 | @ 识别名列表；留空用内置历史名单（含 EA 旧名兼容） |

### 4.2 白名单

| 字段 | 默认 | 说明 |
|---|---|---|
| `group_ids` | `[]`（响应所有群） | 群响应白名单；改完 5 秒生效，无需重启 |
| `internal_group_ids` | `[]` | WeITSM 内部群——信息红线（MR/CR 等）在这些群豁免 |
| `schedule_allowed` / `watcher_allowed` | `[]` | /定时、/监听 命令权限名单 |

### 4.3 并发/后端

| 字段 | 默认 | 说明 |
|---|---|---|
| `agent_backend` | `print` | `sdk`=常驻 serve（推荐）/ `print`=每次 -p |
| `agent_global_slots` | `3` | SDK 并发槽（-p 强制串行=1，不开放配置，防 EBADF） |
| `agent_fallback_to_print` | `true` | SDK 不可用自动回落 |
| `agent_permission_mode` | `default` | SDK 权限模式 |

**serve 死亡自愈（2026-11-13 起）**：常驻 serve 死亡/僵死时，答疑与路由自动降级 `-p` 并**复用同一会话**继续服务（日志特征：`SDK 未受理即失败(stream_down/connect_failed)，降级 -p`），延迟约 +5~10s 但不再整批回兜底文案。排查看 `logs/bot-stdout.log` 的 `SSE 订阅断开` 与 `[agent] 失败(...)|detail` 行；恢复手段：重启 bot 重新拉起 serve。详见 `docs/design_agent-fallback-fix.md`。

### 4.4 超时/阈值（节选，schema 有完整清单）

| 字段 | 默认 | 说明 |
|---|---|---|
| `answer_timeout_sec` | `600` | 答疑超时 |
| `max_reply_len` | `6000` | 单条回复上限（超长截断） |
| `send_chunk_chars` | `1200` | WS 分片长度（WeLink 超长截断保护） |
| `context_window` | `8` | 群答疑携带的上下文轮数 |
| `public_sender_max_rounds` | `5` | 防 bot↔bot 死循环：公共账号连续应答上限 |
| `module_scan_interval_sec` | `300` | 模块子仓自动扫描周期 |
| `pending_ttl_sec` | `300` | /定时 /监听 待确认有效期 |
| `enable_intent_router` | `true` | LLM 意图路由开关 |
| `account_patterns` | （内置正则） | 账号校验正则（person/group）单一来源 |

### 4.5 热加载/值班提醒

| 字段 | 默认 | 说明 |
|---|---|---|
| `enable_config_hot_reload` | `true` | 热加载总开关；false=改配置须重启 |
| `duty_reminder_group_id` | `""` | 值班提醒目标群（duty_reminder.py 用） |
| `duty_reminder_enabled` | `false` | 值班提醒开关（触发时间由 Windows 计划任务控制） |

## 五、L2 内容文件

| 文件 | 被谁用 |
|---|---|
| `prompts/qa.md` 等 12 个主文件 | 各 handler 的 prompt（`{{var}}` / `{{#if}}` / `{{#each}}` 语法） |
| `prompts/_shared/` 6 个片段 | 红线 ×3、解析器 base-rules ×2、监听触发上下文；主文件经 `{{> 名字}}` 引用 |
| `templates/reply-formats.json` | 回复格式（按 intent 选择） |
| `templates/command-rules.json` | 命令正则 → 意图 |
| `templates/skill-names.json` | 意图 → skill 名 |
| `templates/watcher-formats.json` | 监听交互文案（列表/详情/预览/通知/用法） |
| `templates/session-formats.json` | /会话 命令族文案（多群 memory） |
| `templates/help-text.md` | /help 能力清单 |

改这些文件即改 bot 的“说话方式/红线口径”，保存后 5 秒生效。
**注意**：`prompts/_shared/info-redline.md` 是安全红线，误改会导致泄密口径漂移——修改前确认与 `docs/config-driven-design.md` 的红线原文一致。

## 六、新机器部署（一次性）

```powershell
git clone <repo>; cd EAbot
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
| 加一个响应群 | 改 `group_ids` 加群号 → 5 秒生效（或私聊发 `/config` 立即生效） |
| 机器人改名 | 改 `bot_display_name` + `bot_mention_names`（都热生效，含防自激） |
| 群里被问到 MR 想放行 | 把群号加进 `internal_group_ids` → 红线豁免即时生效 |
| 公共账号 bot 对刷 | 调低/调高 `public_sender_max_rounds` |
| 换机器 | 改 L0 路径字段 → **重启**（热加载对 L0 无效，日志会提示） |
| 修改红线/回复文案 | 编辑 `prompts/`、`templates/` 下对应文件 → 5 秒生效 |
| 看当前生效值 | 管理员私聊 `/config show` |
| 关闭热加载 | `enable_config_hot_reload: false` → 改任何配置都需重启 |
| 值班提醒 | `duty_reminder_enabled: true` + 配 `duty_reminder_group_id`；计划任务注册见 `duty_reminder.py` 文档字符串 |
| 监听解析太严格/太松 | 调 `watcher_min_confidence`（默认 0.6）→ 热生效 |
| 新建监听规则想改默认冷却/超时 | `watcher_default_cooldown_sec` / `watcher_default_timeout_sec`（只影响**新建**；存量规则是落盘快照，经 `/监听 修改` 更新） |
| 换监听用法里的业务示例 | 改 `watcher_usage_example` → 裸 `/监听`、空列表、README 展示的示例同步换 |
| 改监听交互文案（确认卡片/通知） | 编辑 `templates/watcher-formats.json` → 5 秒生效 |
| 群话题串台（问新主题带旧上下文） | 群里发 `/新话题`（历史切断，旧话题 `/会话切 tN` 可回） |
| 查看本会话点（场景×话题） | `/会话`（含活跃时间与当前话题槽） |
| 群移出内部白名单后旧记忆 | **保留不清理**（key 绑定群号）；重新加入自动续用旧 internal 会话；清理用 `/会话重置` |
| 闲聊污染技术上下文 | `session_chitchat_split: false` 可关拆分（默认拆） |
| 话题轮换总开关 | `session_topic_enabled`（关则固定 main 槽） |
| 会话命令文案 | 编辑 `templates/session-formats.json` → 5 秒生效 |
| 回复里「📌 问题」回显太长 | `reply_question_max_chars`（默认 100 截断加 `…`；0=不截断）→ 热生效 |

## 八、配置出错时的行为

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
