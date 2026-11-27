# MR 描述：服务经理Bot 配置化改造 + 多群 memory 独立化（MR ① + MR ②）

> 分支：`feature/intent-routing-configuration-driven` → 目标：`feature/intent-routing`
> commit 范围：`9c499d1..a5018ab`（19 个 commit）
> 净 diff：**73 files changed, +7965 / -1670**
> 测试：**200 个单元测试全绿**（Python 3.12，`python -m unittest discover -s tests`）

---

## 一、这个 MR 做了什么

两个既定工作流一次交付（团队 2026-11-09 规划的两个 MR，按用户决策合在同一分支提交）：

### MR ①：配置化模块（设计文档 `docs/config-driven-design.md` v1.3，六阶段）

把散落在 5 个 py 文件里的**硬编码/初始化配置**收敛为四层配置体系（L0 基础设施 / L1 策略 / L2 内容 / L3 运行态），L1/L2 全部支持**热加载**（改完 5 秒生效，无需重启）：

| 阶段 | 内容 |
|---|---|
| 一 | `eabot/` 配置基础包 + `config/config.schema.json`（68 字段 schema 校验）+ 一次性迁移脚本 + 启动 fail-fast 校验 |
| 二 | **15 处 prompt + 4 类模板外置**到 `prompts/*.md` + `templates/*.json`，22 例 golden test 逐字节零漂移 |
| 三 | 消除重复定义与硬编码：账号正则 3 份→1 处、端口/TTL/数值/数据文件路径全接配置 |
| 四 | **全字段热加载**（5s mtime 轮询；坏 JSON 保留旧快照不中断）+ `/config` 管理员命令 + `duty_reminder.py` 双缺陷修复 |
| 五 | `docs/configuration.md` 运维手册 + README 部署章节改版 |
| 六 | **监听（watcher）配置化**（设计十一章）：17 处硬编码清 16，交互文案全部模板化 |

### MR ②：多群 memory 独立化（设计文档 `docs/multi-group-memory-design.md` v1.3，三阶段）

agent 会话 key 从裸 `chat_key` 升级为**命名空间结构**，解决三个问题：

| 问题 | 方案 |
|---|---|
| 群内话题串台（问新主题带旧上下文） | topic 话题槽 + `/新话题` 命令（历史切断，旧槽可切回） |
| 红线分层与会话边界错位（跨层泄漏风险） | **tier（internal/public）固化进 key**——群改白名单=旧会话整体隔离（保留不清理，回归无损续用） |
| 场景会话与群会话纠缠（手写前缀散落 7 处） | SessionKey 构造器统一收口：`{scene}\|{scope}\|{tier}\|{topic}` |

配套：`/会话` 命令族（列表/新话题/切槽/重置）、旧 key 一次性幂等迁移（**uuid 无损续用**，本机 14 条真实会话迁移验证）、chitchat 与答疑会话拆分（热开关）。

---

## 二、代码清单

### 新增：`eabot/` 配置化基础包（11 文件，1160 行）

| 文件 | 行数 | 职责 |
|---|---|---|
| `eabot/config.py` | 486 | Config frozen dataclass（dict 兼容访问）+ ConfigLoader：schema 校验/默认值/secrets 深合并/路径解析/热加载 `watch()`/审计 diff/`number` 类型 |
| `eabot/session.py` | 222 | MR ②：`session_key()`（scene\|scope\|tier\|topic）+ `Scene` 枚举 + `derive_tier()` + `SessionRouter`（topic 轮换/列表）+ `migrate_legacy_sessions()`（幂等迁移） |
| `eabot/template.py` | 185 | 模板渲染器：`{{var}}`/`{{var\|default}}`/`{{#if}}`/`{{else}}`/`{{#each}}`/`{{> partial}}`，递归下降、无表达式求值（防注入）、partial 递归保护 |
| `eabot/paths.py` | 86 | 路径解析：`{base}/{home}` 占位 + `*` 通配探测 + fail-fast 语义 |
| `eabot/prompts.py` | 50 | PromptStore：prompt 文件加载 + mtime 缓存 + `_shared/` partials |
| `eabot/validators.py` | 37 | 账号正则单一来源（config `account_patterns` 可热改） |
| `eabot/duty.py` | 41 | 值班查询纯函数（零模块级副作用，earobot/duty_reminder 共用） |
| `eabot/ws_sender.py` | 38 | WS 直连 WeLinkBot 发送（duty_reminder 通道，不依赖 bot 进程） |
| `eabot/errors.py` | 5 | 共享 ConfigError |
| `eabot/__init__.py` | 10 | 包说明 |

### 新增：配置（4 文件，gitignore 2 项）

| 文件 | 行数 | 说明 |
|---|---|---|
| `config/config.schema.json` | 368 | 68 字段定义（L0 17 + L1 51），含 `x-layer`/`x-hot-reload` 标注、类型/区间/默认值 |
| `config/config.example.json` | 50 | 入库模板（真实 config.json/secrets.json/local.json 已 gitignore） |
| `config/config.json` | 53 | 本机实际配置（gitignore，列此仅说明结构） |
| `config/secrets.json` | 5 | 凭据（gitignore） |

### 新增：`prompts/` 17 个文件（L2，改完 5 秒热生效）

12 个主文件 + 5 个 `_shared/` 片段：`qa` / `chitchat` / `router` / `skill-operation` / `faq-merge` / `log-analysis`(+followup) / `teamwork`(+followup) / `sched-agent` / `watcher-agent` / `watcher-parse` / `schedule-parse`；shared：`info-redline` / `info-redline-internal` / `business-files-redline` / `watcher-base-rules` / `schedule-base-rules` / `watcher-trigger-context`（共 6 个）。

> 原先约 6000 字 prompt 散落在 3 个 py 文件 15 处——现在改文案不动代码。`info-redline.md` 是安全红线，入库可审计。

### 新增：`templates/` 6 个文件（L2）

| 文件 | 说明 |
|---|---|
| `templates/reply-formats.json` | 11 intent 回复格式（`{{var}}` 渲染） |
| `templates/command-rules.json` | 12 条命令正则 → 意图 |
| `templates/skill-names.json` | 意图 → skill 名 |
| `templates/watcher-formats.json` | 监听 11 组交互文案（MR ① 阶段六） |
| `templates/session-formats.json` | /会话 命令族 13 键文案（MR ② 阶段 C） |
| `templates/help-text.md` | /help 能力清单 |

### 新增：`scripts/` + `tests/`

| 文件 | 行数 | 说明 |
|---|---|---|
| `scripts/migrate_config.py` | 83 | 旧根目录 config.json/secrets.json 一次性迁移（备份 `*.bak.<ts>` + 幂等 + `--force`） |
| `tests/`（11 文件） | 1887 | **200 个单测**：见下节分解 |

### 新增：文档（3 文件）

| 文件 | 说明 |
|---|---|
| `docs/config-driven-design.md` | MR ① 设计方案 v1.3（一~十章已实施 + 十一章监听配置化，评审记录全留痕） |
| `docs/multi-group-memory-design.md` | MR ② 设计方案 v1.3（三阶段已实施，5 个评审定案含记忆生命周期语义） |
| `docs/configuration.md` | 运维手册：68 字段表/热加载场景/新机器部署/错误行为/审计/25 个运维场景速查 |

### 修改：核心文件（16 文件）

| 文件 | 变化要点 |
|---|---|
| `earobot.py` | 配置加载切 ConfigLoader（fail-fast）；15 处 prompt 改 PROMPTS.get() 渲染；7 处会话 key 改 `skey()`（MR ②）；`/config` `/会话` 命令；L1 热加载访问层 `_live()`；get_oncall 复用 eabot/duty |
| `watcher.py` | prompt/文案外置渲染；解析阈值/超时/默认值读 L1；`_live()` 热加载点；docstring 示例 WeITSM 化 |
| `schedule_user.py` | prompt 外置 + 延迟加载（循环依赖安全）；TTL/任务路径读 config |
| `send_msg.py` | 账号正则 + 端口统一走 config（读不到回退默认，独立可用） |
| `duty_reminder.py` | **重写**：`import bot` + 已卸载 welink-cli 双缺陷根除 → eabot 三模块（config/duty/ws_sender）；退出码分层（2=配置错 1=发送失败 0=成功） |
| `scheduler.py` / `sender.py` / `verify_scheduler.py` / `tasks.json` / `duty.json` / `agent_space/*` / `architecture.html` / `deploy-guide.html` / `README.md` / `.gitignore` | WeITSM 语义适配、路径/账号更新、gitignore 扩 config//logs/ 备份 |

### 删除（2 文件）

- `config.json`（根目录）→ 迁移至 `config/config.json`（gitignore），入库版本为 `config/config.example.json`
- `welink_gateway.py`（662 行，实验性 WS 网关，未合入主线设计）

---

## 三、测试证据

**200 个单测全绿**，按模块：

| 测试文件 | 用例数 | 覆盖 |
|---|---|---|
| `test_template.py` | 32 | 6 种模板语法、嵌套、注入防护、错误类型 |
| `test_config.py` | 21 | schema 校验/默认值/深合并/dict 兼容/路径解析/审计 |
| `test_golden_prompts.py` | 22 | **15 处 prompt + 模板渲染与改造前 Python 拼接逐字节一致**（零行为漂移） |
| `test_duty_reminder.py` | 22 | duty 语义与原版逐字一致、dry-run 无 ImportError、ws 拒连容错、热加载 6 场景、live 访问器、/config |
| `test_watcher_config.py` | 21 | 监听 9 组模板 golden、快照语义、TTL 联动、硬编码 grep 清零、README 无 EA 残留 |
| `test_session_router.py` | 19 | MR ②-A：key 格式/注入拒绝/轮换回卷/九类迁移规则/幂等/审计 |
| `test_stage_b_wiring.py` | 16 | MR ②-B：skey 路由/chitchat 拆分/tier 漂移 WARN/agent_client 零改动断言/调用点静态防回退 |
| `test_stage_c_commands.py` | 15 | MR ②-C：/会话 命令行为×10/模板结构 golden/无 UI 噪音断言 |
| `test_validators.py` / `test_migrate.py` / `test_prompts_paths.py` | 16+ | 账号正则/迁移幂等 --force/PromptStore mtime 重载 |

**本机真实环境验证**：
- 迁移实跑：14 条真实会话 uuid 无损迁入新 key 结构（`logs/session-audit.jsonl` 有迁移记录）
- 热重载实测：改 `context_window` → 5s 生效；改 `ws_url`（L0）→ 打"需重启"警告；坏 JSON → 保留旧快照继续服务
- 真实 key 冒烟：6 场景（chat/chitchat/log/teamwork/watch/sched）全部按 `{scene}|{scope}|{tier}|{topic}` 产出
- `/会话` 实跑：正确列出迁移后 11-09/11-06 的 sdk/print 会话点；`/新话题` 轮换正常

---

## 四、部署说明（评审人/合入者须知）

1. **合入后其他部署机需要跑一次迁移**：`python scripts/migrate_config.py`（自动备份旧 config.json/secrets.json 为 `*.bak.<ts>`；幂等可重跑）
2. **配置新结构**：`config/config.json`（L0 部署+L1 策略）+ `config/secrets.json`（凭据，gitignore）+ 可选 `local.json`（本机覆盖）——详见 `docs/configuration.md`
3. **重启后即全量生效**：热加载线程、/config 命令、/会话 命令、新会话路由
4. **有意保留的硬编码**（设计定案，评审通过）：
   - `agent_client.py` `-p` 后端并发=1（防 EBADF 崩溃）
   - watcher notify echo 策略（群聊回群/私聊回私聊）
   - `build_watcher` action="agent"（单值枚举不开放）
5. **回滚**：分支按阶段独立 commit，可整 MR revert 或按阶段 revert；配置回滚=还原 `*.bak.<ts>`

---

## 五、评审定案索引（设计文档全留痕）

- MR ① 十章评审记录：`docs/config-driven-design.md` 10.3（分层/热加载范围/模板语法/一次性切换等 7 项）
- 监听配置化十一章评审记录：同文档 11.4（notify echo 方案 A·暂不动等 5 项）
- MR ② 评审记录：`docs/multi-group-memory-design.md` 七节 5 项全部定案——含**记忆生命周期**（key 绑定群号；退出白名单不清理；重新加入无损续用；internal/public 两段平行不合并；永不自动清理需人工 `/会话重置`）

---

*MR 描述完。分支远端 = 本地 = `a5018ab`，随时可提 CodeHub MR。*
