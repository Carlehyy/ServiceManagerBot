# CodeAgent EA 版本 Changelog 汇编

> 来源：WIKI《Changelog》文档 <https://wiki.huawei.com/domains/170006/wiki/397318/WIKI2026092313072444>
> 责任人：李钒生（l00619703），最后更新：2026-11-03 11:54（李钒生 l00619703）
> 整理范围：EA.01 ~ EA.35（EA.07、EA.10 在原始文档中缺号）
> 用途：EA 群答疑知识库参考

---

## 版本总览

| 版本 | 版本号 | 发布日期 | 类型 |
|---|---|---|---|
| **EA.35** | 1.2615.02.EA.35 | 2026-11-03 | 纯 BugFix（图片解析） |
| **EA.34** | 1.2615.02.EA.34 | 2026-11-02 | 新特性（CodeAgent Mods 插件平台） |
| EA.33 | 1.2615.02.EA.33 | 2026-10-31 | BugFix |
| **EA.32** | 1.2615.02.EA.32 | 2026-10-30 | 纯 BugFix |
| **EA.31** | 1.2615.02.EA.31 | 2026-10-29 | 新特性 |
| **EA.30** | 1.2615.02.EA.30 | 2026-10-26 | 新特性 |
| **EA.29** | 1.2615.02.EA.29 | 2026-10-26 | 回滚稳定版 |
| **EA.28** | 1.2615.02.EA.28 | 2026-10-23 | 新特性 |
| **EA.27** | 1.2615.02.EA.27 | 2026-10-20 | 新特性 |
| EA.26 | 1.2615.02.EA.26 | 2026-10-16 | BugFix |
| EA.25 | 1.2615.02.EA.25 | 2026-10-14 | BugFix |
| **EA.24** | 1.2615.02.EA.24 | 2026-10-12 | 大版本（全新 UI） |
| **EA.23** | 1.2605.04.EA.23 | 2026-09-24 | 新特性 |
| EA.22 | 1.2605.04.EA.22 | 2026-09-20 | 新特性 |
| EA.21 | 1.2605.04.EA.21 | 2026-09-20 | 新特性（安全扫描） |
| EA.20 | 1.2605.04.EA.20 | 2026-09-20 | 新特性（环境清洗） |
| EA.19 | 1.2605.04.EA.19 | 2026-09-20 | 新特性（DTB） |
| EA.18 | 1.2605.04.EA.18 | 2026-09-20 | 新特性（Goal 增强） |
| EA.17 | 1.2605.04.EA.17 | 2026-09-20 | 新特性（Auto Mode） |
| EA.16 | 1.2605.04.EA.16 | 2026-09-20 | BugFix（Tool Search） |
| EA.15 | 1.2605.04.EA.15 | 2026-09-20 | 新特性（MCP 后台化） |
| EA.14 | 1.2605.04.EA.14 | 2026-09-20 | 新特性（UI 冻结检测） |
| EA.13 | 1.2605.04.EA.13 | 2026-09-20 | 新特性（大工具落盘） |
| EA.12 | 1.2605.04.EA.12 | 2026-09-20 | 新特性（无感预压缩） |
| EA.11 | 1.2605.04.EA.11 | 2026-09-20 | 新特性（ContextFS） |
| EA.09 | 1.2605.04.EA.09 | 2026-09-20 | 新特性（Skill 自进化） |
| EA.08 | 1.2605.04.EA.08 | 2026-09-20 | 新特性（MCP 刷新/通知） |
| EA.06 | 1.2605.03.EA.06 | 2026-09-18 | 新特性（codebase/子任务） |
| EA.05 | 1.2605.03.EA.05 | 2026-09-18 | 无详细变更 |
| EA.04 | 1.2605.03.EA.04 | 2026-09-18 | BugFix |
| EA.03 | 1.2605.03.EA.03 | 2026-09-18 | 新特性（feedback/DTB） |
| EA.02 | 1.2605.03.EA.02 | 2026-09-18 | BugFix |
| EA.01 | 1.2605.03.EA.01 | 2026-09-19 | 新特性（Auto Mode） |

---

## EA.35（2026-11-03）— 纯 BugFix

- 修复**无法解析图片输入**的问题

---

## EA.34（2026-11-02）— 新特性：CodeAgent Mods 插件平台

### 关键环节可介入
1. **工具调用可控**：插件可在 AI 执行工具前介入，拦下危险操作（如 rm -rf）、改写执行参数，或在结果返回后做脱敏、补充处理
2. **用户输入可校验**：提交输入时校验内容、拒绝不合适的提问，或改写后再交给后续流程
3. **系统提示词可改写**：可替换系统提示词段落，也可改写 skill 附带的提示词、提交与 PR 归属文本
4. **会话生命周期可挂钩**：会话开始时初始化（注册命令、加载配置），结束时清理
5. **子 agent 可干预**：增删候选 agent，拦截或改写子 agent 启动参数（模型与提示词）
6. **传统 hook 兼容**：PreToolUse / PostToolUse / UserPromptSubmit / SessionStart 等 40 个传统 HookEvent 也可用 Function Hook 方式

### 命令与界面可自定义交互
1. **自定义斜杠命令**：插件可注册命令，输入 /你的命令 触发并打开对应面板
2. **侧边栏面板**：向右侧栏输出文本、代码块、列表、分隔线、按钮、下拉选择
3. **主动刷新与按键交互**：状态变化时主动推送新画面；面板可声明按键，回传后更新并重绘
4. **主题与输入焦点**：可覆盖配色与布局参数、适配深浅色模式；面板支持 Tab 跳输入框、Ctrl+N 返回

### 参考
- 插件平台指导手册：https://clouddocs.huawei.com/wapp/share/164846ba-9220-4551-b7a5-cc046022459d

---

## EA.33（2026-10-31）— BugFix

- 修复**重复文本检测**检出重复后不会进一步升级措施的问题
- 修复**请求体超限导致 413**、会话无法使用的问题

---

## EA.32（2026-10-30）— 纯 BugFix

### 稳定性与崩溃恢复
- 修复**日志写入失败时无限递归**产生十余万条错误日志、拖垮进程的问题
- 修复文本缓冲区偶发创建失败导致的**红色错误页**，现自动重试 3 次并记录诊断信息
- 修复长思考模型 **30 秒被误判超时**触发重试的问题，超时提升至 **300 秒**，并区分超时与主动中断的提示文案
- 修复路径配置（`env.PATH`）丢失系统路径导致**升级失败**的问题，改为合并语义
- 补齐服务器崩溃/重启事件的日志与载荷记录

### 会话与上下文管理
- 新增**后台自动唤醒标记**，崩溃恢复续跑的消息不再被误当作普通用户消息
- 修复**多个子代理同时返回时主会话被误唤醒、任务被重复拆分**
- 修复嵌套异步子代理场景下后台任务完成误唤醒主会话
- 修复 `/btw` 临时提问命中已回收会话时反复重建会话
- 修复**大窗口模型（1M 上下文）记忆提取门槛失真**、记忆几乎从不触发
- 修复文件历史快照事件携带完整内容导致体积过大，**快照上限调整为 20**
- 修复重复工具结果去重导致内容丢失（该特性默认关闭，关闭态零开销）

### 上下文压缩
- 压缩判定改为**按内容口径**计算，增加**绝对收益护栏**，避免无效裁剪
- 确定性裁剪默认开启的接线修复

### TUI 交互
- 修复不支持思考能力的模型仍显示思考配置项，现隐藏配置项且 **Alt+T 不响应**
- 修复 SYS_GATE 弹窗队列检查导致**输入框冻结**
- 修复 `session.hook_execution` 错误事件被静默丢弃、hook 失败无感知
- 修复模型配置表单滚轮滚动不精细、表单高度未对齐

### 模型与推理
- 修复**模型回复开头内容复读**
- 修复后台配置覆盖用户思考开关设置

### 插话（Steering）
- 新增纯文本收尾轮即时消费插话队列，省掉轮次收尾等待
- 修复**上下文压缩期间插话消息被静默丢失**，现明确拒绝并提示
- 改进提示词，增加插话指令的优先级和及时性

---

## EA.31（2026-10-29）— 新特性

### 确定性裁剪（Deterministic trim）
压缩上下文时不再无条件调用模型生成摘要：先对「可削减的对话内容」做一次确定性编译裁剪——**移除完整的工具结果**（大段文件内容、命令输出），**保留对话骨架**（工具调用的文件路径、行号范围、命中数等元信息）。

- 削减率达阈值（**默认 0.7**）→ 直接短路，不再调用模型生成摘要
- 未达阈值 → 自动回退原生 LLM 摘要（行为与旧版一致，会话不中断）
- **默认开启，无需配置**
- 开关：`/config → Context & Compression → Deterministic trim`
- 阈值：`Deterministic trim ratio`（默认 0.7）

### 思考强度配置
`/model` 和 `/config` 支持设置模型思考强度（模型支持时），**默认 high**。

- `/model` 选择模型后新增一步，可选 `low / high / max` 三档
- `/config` 中同步提供该选项，左右键选择，两处共用同一份设置，任一处修改立即生效
- 支持环境变量 `CODEAGENT_REASONING_EFFORT` 统一指定，**优先级高于手动设置**
  ```powershell
  $env:CODEAGENT_REASONING_EFFORT = "max"
  ```

### BugFix
- 修复 SYS_GATE 弹窗队列检查渲染条件导致输入框无法输入
- 优化长命令场景下的 WinForms 权限弹窗展示

---

## EA.30（2026-10-26）— 新特性

### Loop Guard 重复与循环治理
识别**读重复**、**任务原地更新**等打转行为，按「软拦 → 强制收敛 → 角色切换」逐级处置。

### /go-on 命令
诊断三类死循环：**文字重复、纯观察、无效修改**。

- `--auto` 直接注入修复
- `--dry-run` 仅诊断不修改

### 其他
- **bun 版本升级至 1.4.4**

### BugFix
- 修复 `/plugin` 更新信息项目级插件误读用户级版本

---

## EA.29（2026-10-26）— 回滚至稳定版本

> 原始文档仅此一句说明。EA.28 引入多项回归缺陷（resume 卡顿、Worked for 重复打印、排队消息合批错乱等），EA.29 为回归稳定版。

---

## EA.28（2026-10-23）— 新特性

### AgentDiet（轨迹压缩）
引入轨迹压缩机制，对**滑出近期窗口的历史 turn 自动压缩**，替换为精简摘要，同时保持对话结构不被破坏。

- 支持 **LLM 压缩** 与 **删除占位** 两种模式，可按需配置触发门槛
- **默认开启（llm 模式）**
- 配置：环境变量 `CODEAGENT_TRAJ_REDUCTION` 传 JSON 字符串
  ```bash
  # 开启（自定义参数）
  CODEAGENT_TRAJ_REDUCTION='{"mode":"llm","model":"deepseek-v4.1-flash","threshold":500,"ctx_before":1,"ctx_after":2}'
  # 关闭
  CODEAGENT_TRAJ_REDUCTION='{"mode":"skip"}'
  ```
- 参数：
  - `mode`：`skip`（不压缩）/ `llm`（LLM 压缩，默认）/ `delete`（直接删除占位）
  - `threshold`：目标 turn 最小 token 数，默认 500
  - `ctx_before` / `ctx_after`：压缩用上下文窗口，默认 1 / 2
  - `show_ctx`：是否包含周边上下文，默认 true

### BugFix
- **steering 快捷键改为 Alt+S**，排队转向新增快捷键 Alt+S，修复 steer 消息**跨轮次污染**
- 修复内核崩溃死因留痕，并新增 **`/debug` 零参数诊断打包**

---

## EA.27（2026-10-20）— 新特性

### 任务中途转向（Steering）
执行中按 **Alt+Enter** 发送补充指令，AI 会在当前步骤完成后尽快调整方向，无需等待任务结束或中断执行。

- **Enter** 仍为排队发送（任务结束后自动执行）
- 已排队的消息可通过输入框右上方**新增的 Steer 按钮**一键转为尽快生效

### BugFix
- 修复 `@文件` 与 `@session` 引用被误拦截为 peer/离线 session
- 修复模型为 **5.3auto** 时无法使用 `/compact` `/recap` `/goal` 等命令
- 修复数据流冲突导致的碎片化思考和输出显示

---

## EA.26（2026-10-16）— BugFix

- 修复执行 `/compact` 过程中、或 `/sessions` 切换到**被压缩过的会话**时**输入框消失**的问题

---

## EA.25（2026-10-14）— BugFix

- 修复 `/skills` Loading 加载失效问题
- 修复 win32 shell 规则冲突问题
- 修复 **Auto Mode 分类器不可用**问题
- 修复 Bash 命令频繁执行失败问题

---

## EA.24（2026-10-12）— 大版本：全新 UI

### 全新 UI
- 侧边栏可配置 / 收起 / 隐藏
- **快捷键全面整改**
- **Token 实时显示**
- 主题重构

### Agent
- `/subtask` 后台子任务
- subagent **后台执行 + 过程可视化**
- Team 能力补齐
- **MCP 长工具自动后台**

### 会话
- **会话收藏**
- **无损压缩 + 历史检索**
- **跨项目恢复**
- 跨会话通信
- 无感压缩

### SDK / 集成
- 消息分页、工具流式、ACP 增强
- **WeLink 扫码登录 + 主动推送 + 双端同步**

### 安全
- **AgentArmor 权限控制**
- 删除全部磁盘文件二次确认

---

## EA.23（2026-09-24）— 新特性

### 跨 Session 会话通信（Cross-Session Messaging）
可同时运行多个 CodeAgentCLI 会话，让它们**互相发现、发消息、协作完成任务**。

1. `/peers` 查看所有在线会话：名称、PID、状态、工作目录
2. 输入框直接 `@名称 消息` 发送（如 `@alice 帮我实现后端 API`），输入 `@` 自动展示在线 session 名称，Tab 可选中；对方在线 → 消息立即送达，**下一轮自动处理**
3. AI 可查看其它会话历史对话（分页）、搜索历史内容（全文搜索）
4. 三种接收策略：`accept`（默认，直接接收）/ `hold`（先暂存，审批后接收）/ `refuse`（拒绝）
5. 接收方只执行指令，**默认不返回执行结果**；如需返回，发送时显式要求（如"返回结果给我"）

### 其他
- **UI freeze monitor 默认关闭**，改为按需开启 `CODEAGENT_UI_FREEZE=1`

### BugFix
- **代码生成实时安全检查（code-scan）**：修复 block 级别安全规则不阻断文件写入；`security-patterns.json` 的 `language` 字段**从 5 种扩展到 24 种**
  - 后端：java / c / cpp / csharp / go / rust / php / ruby / kotlin / swift / scala / sql / python / javascript / typescript / bash / arkts
  - 前端：html / css / vue / svelte
  - 配置：json / yaml / toml
  - 文档：markdown
  - 通用：unknown（匹配任意扩展名）
  - 跨语言匹配：C 规则自动适用 C++ 文件；js 规则自动适用 ts 文件
- 修复 **bash `cd` 命令导致工作目录漂移**
- `stringWidth` 对 undefined 输入增加类型守卫，避免 TUI 渲染崩溃

---

## EA.22（2026-09-20）— 新特性

- `/skills` `/agents` `/mcp` `/command` `/plugins` 五个命令**列表行尾显示 ↑ v最新(当前) 升级徽标**，选中项按 **Ctrl+U** 快捷升级

### BugFix
- 修复将**思考内容（think/thinking 标签）错误混入正文输出**

---

## EA.21（2026-09-20）— 新特性

### 代码生成实时安全检查
Agent 使用文件写入类工具（**Write / Edit / Bash heredoc**）生成代码时，通过 **PreToolUse hook 实时扫描**待写入内容，命中预设安全规则后以**非阻断**方式注入 tool_result，引导模型后续轮次自动修正；任务结束时输出安全修正汇总列表（标注已修正/未修正）。

规则通过分层 JSON 配置（`~/.cac/security-patterns.json` 用户级、`.cac/security-patterns.json` 项目级）。

规则字段：

| 字段 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `rule_name` | string | 是 | — | 规则标识，同名按 override 合并覆盖内置规则 |
| `reminder` | string | 是 | — | 触发后注入给模型的修正建议，上限 1KB |
| `regex` | string | 否 | — | 正则匹配编辑内容，与 `substrings` 至少配一个 |
| `substrings` | string[] | 否 | — | 子串匹配，命中任一即触发 |
| `paths` | string[] | 否 | — | 限定生效的文件路径 glob |
| `exclude_paths` | string[] | 否 | — | 排除的文件路径 glob |
| `enabled` | boolean | 否 | true | false 时禁用（可用于禁用内置规则） |
| `severity` | `block`\|`warn` | 否 | warn | warn 仅注入提示由模型判断；block 强制拦截 |
| `category` | string | 否 | custom | 规则分类 |
| `language` | string | 否 | unknown | unknown 表示全语言生效 |

### /review 改为后台运行
从同步阻塞改为**后台异步执行**，发起后立即释放终端控制权。审查在独立 worker 中运行，通过进度 UI 实时展示，完成后异步推送结果。支持按 worker 隔离、取消单个审查任务。

### BugFix
- 修复子进程环境变量清洗模式全部 `$` 后缀锚定，不再误洗 `VAULT_TOKEN` / `SECRET_MANAGER_HOST` 等合法凭据

---

## EA.20（2026-09-20）— 新特性

### 子进程环境清洗
`subprocessEnv()` 默认执行清洗，通过 **allowlist → denylist → 通配正则** 三层策略识别并清除敏感变量。全仓库 25+ 处子进程生成统一接入清洗函数，扩展 hook 注入的 env 同步过滤，**MCP X-Auth-Token 改为按需注入**。

### worktree 安全清理
修复属性名 bug、`fs.rm` 前增加**路径校验 + 未提交改动检查**两道 fail-closed 门控、用真实 worktree 元数据替代假参数、后台清理包含 untracked 文件检测，防止未提交代码被误删。

### doctor 优化
通过扫描分析 skill 使用信息，帮你**关闭长期未使用/低频的 skill**，降低上下文开销，也可随时恢复。

- `/doctor`：自动找出"已启用但从未（或长期未）使用"的 skill，按最久未使用排序，可一键关闭或手动勾选
- `/doctor restore`：列出所有已禁用 skill，一键或手动重新开启

### BugFix
- 修复 Windows 终端消息复读残留
- 修复 `model toLowerCase` 未防护导致 unhandledRejection 崩溃
- 修复 `/clear` 清除后残留命令消息与终端 scrollback
- 修复 IDE xterm.js 失焦时 IME 候选窗错位
- 修复 `/obs` 绕过损坏捆绑 npm 改直接 HTTP 下载

---

## EA.19（2026-09-20）— 新特性

- **动态上下文预算（DTB）优化**：让 Subagent 也支持 DTB，可通过 `/plugin` 开启/关闭
- **阶段性内容替换功能默认关闭**，通过环境变量 `CODEAGENT3_CONTEXT_GOVERNANCE` 控制（1 开启 / 0 关闭）
- **pushNotification 弹窗适配多选场景**

### BugFix
- 修复 `/goal` auto-answer 定时器泄漏 + 多问题半截问题
- 修复 `/goal` 交互模式 `AskUserQuestion` 阻塞致 agent 卡死
- 修复会话闪退：`toLowerCase` 崩溃 / `WorkflowAbortError` 级联 / `message.id` 未定义
- 修复 `stopDetachedAdminPanel` 误杀其他 CLI 会话
- 修复 review 中 reviewer JSON 解析失败致 review 崩溃
- 修复 **`/cd` 上跳绕过仓库模型限制使用外部 MaaS 漏洞**（DTS2026080680435）
- 修复 token 获取方式（DTS2026081896784）

---

## EA.18（2026-09-20）— 新特性

### Goal 长程任务行为增强
1. 全程指导长程任务，合同位置输出到 `C:\User\.cac\goals\<goal-id>` 内
2. 新增意图增强能力，根据项目和本地资产强化意图，减少模糊意图的不确定性
3. **实验性特性**，会增强长程任务质量，但可能伴随 token 消耗上涨。若体验不佳，可在全局配置文件新增 `{"enhanceGoal": false}` 关闭

### BugFix
- **关闭日志上报**，规避网络和内存消耗
- 精简优化 debug 日志打印，减少 C 盘占用
- 修复会话输入/exit 退出时**关闭其他多开会话**

---

## EA.17（2026-09-20）— 新特性

### Auto Mode 审批记录展示
自动审批的命令审批详情展示在工具调用下方，含：审批结果、风险等级、授权强度、审批原因。

### Auto Mode Denial 审批闭环
- 输入 `/approve` 查看被拒绝命令列表
- 可选中被拒绝命令手动授权，后续自动审批会作为参考

### BugFix
- 修复 AI 模型调用与日志处理链路中因输入类型不符合预期导致的 `unhandledRejection`、`EBUSY` 等异常
- 修复 `/restore` 命令失效
- 修复 plan mode 选 `/goal` 选项后卡在选中态不执行
- **安全限制：非绿区授权仓库无法使用外采模型**

---

## EA.16（2026-09-20）— BugFix

### Tool Search 导致 prompt cache 部分失效
1. 部分场景下每次 ToolSearch 发现新工具时，完整 schema 被加入 tools 数组（位于 messages 之前），导致整个 session 的 **prompt cache 失效**
2. 修复：搜到的 tool schema **inline 展开在 ToolSearchTool 的 tool result 中**展示给模型，模型通过 **ExecuteTool** 调用这些 tools（完全复用原生 tool call 链路，不引入风险）

### 其他
- 修复 Hook error 中 node 默认安装路径错误问题

---

## EA.15（2026-09-20）— 新特性

### MCP 长工具调用自动后台化
1. MCP 前台等待超过 **120s** 自动转后台，返回占位提示（含 task ID）
2. 后台任务可在输入框的 **tasks 状态栏**进入任务面板查看，支持按 `x` 停止运行中的任务
3. 完成后结果以事件形式**自动注入下一轮上下文**，语义与普通 MCP 工具结果一致

### 其他
- **重复工具检测**：agent 降智重复调用相同工具时识别并提醒
- 预压缩打点与摘要生命周期优化

---

## EA.14（2026-09-20）— 新特性

### ui-freeze-monitor
1. 新增 **UI 冻结检测器**，基于 JSC 采样 profiler 自动捕获冻结期间的 JS 调用栈
2. 检测能力：慢帧/帧间隔 >10s 触发 critical 报告，自动分类 **blocked（同步阻塞）vs starved（I/O 饿死）**，采样覆盖率验证（<50% 标注 boundary samples），FFI 调用标注 `[native]`，critical + heap >300MB 时抓取 jsc.heapStats 对象类型分布，报告自动嵌入冻结前 debug 日志尾部 15 行
3. 默认开启（`CODEAGENT_UI_FREEZE=0` 关闭），不卡时零 I/O。输出 `~/.cac/ui-freeze/{sessionId}.jsonl`
4. critical 级别延迟 5 秒异步上报 OTel 摘要（ui_freeze 事件），不含堆栈/路径
5. `/12345` 打包日志时自动附带 ui-freeze 报告

### MCP Version 2026-07-28 协议支持
- 默认 `protocolMode` 是旧协议（legacy），可通过 `CODEAGENT_MCP_PROTOCOL_MODE` 或 `protocolMode` 配置为 **modern**
- 开启后可用新协议特性，如多往返请求（MRTR）：服务器完成请求时需要额外客户端输入（样本收集、问题引导、基础数据等）

### ContextFS 记忆系统新增有效性治理
1. **过时记忆自动失效**：新记忆可声明替代旧记忆，旧记忆立即从检索结果移除
2. **低价值内容拒写入**：纯 URL、文件路径、错误堆栈、单行命令等内容写入时即被拒绝
3. **访问追踪**：每次读取记忆自动记录最后访问时间和访问次数

### 压缩落盘与历史检索
1. 压缩前落盘历史对话
2. 压缩后支持 Agent 检索已落盘内容，优化检索提示

### BugFix
- 修复 Windows 路径反斜杠泄漏到 `context://` URI 的问题

---

## EA.13（2026-09-20）— 新特性

### 大工具结果落盘 & 生命周期优化
1. 更多中等大小的 Bash/PowerShell 命令输出**持久化到磁盘**，减少上下文窗口占用
2. 单会话落盘文件总量超过 **1GB**（阈值可通过 `CODEAGENT3_PERSISTED_OUTPUT_MAX_TOTAL_MB` 配置）时，自动清理最老的落盘文件

### 新增 doctor 命令
查找并清理未使用的 skills、MCP 和插件，缓解安装过多无用资产造成的上下文臃肿。

### computer use 内置（Powered by 华为云 Relay 团队）
内置 computer use 功能，可通过调用 `/computer-use-cli` 让 CodeAgent 操控电脑。

---

## EA.12（2026-09-20）— 新特性

### 无感预压缩
在上下文达到正式压缩阈值之前，**后台提前异步生成 LLM 摘要**。正式压缩触发时若摘要已就绪则直接使用，把压缩耗时从 **30-60 秒降到约 1 秒**；若异步摘要未完成或已失效，自动回退原生同步压缩。

### skill-search
skill 数量过多时，自动将**高频使用的 skill 作为常驻项**注入系统提示词，其余对模型不可见（用户仍可通过 `/skill` 主动调用）。模型在常驻列表找不到匹配 skill 时，可通过 **skill-search 工具搜索全量 skill 库**，找到后由用户判断是否调用。

解决了 skill 过多导致描述被截断丢弃、模型无法识别使用的问题，同时避免一次性注入所有描述导致 token 消耗过大。

### artifacts（Powered by 华为云 Relay 团队）
基于 artifacts 的报告生成能力，Agent 可通过 skill 自动生成多种类型的**可视化报告**，上传到中心服务器统一托管，团队成员通过浏览器查看、迭代和分享。

---

## EA.11（2026-09-20）— 新特性

### SubAgent 后台执行
用户未指定执行方式时，subagent **默认后台执行**。

### ContextFS 分层记忆系统
1. 全新的 **URI 寻址记忆系统**，替代原有 MEMORY.md 平面文件方案。每条记忆按 **L0 摘要 / L1 概览 / L2 全文**三层存储，查询时按需逐层加载，大幅降低 token 消耗
2. 内置**递归语义搜索 + FTS5 词汇索引**、自动从旧记忆迁移、Auto Memory Gate 协同写入、Provenance 操作溯源
3. 提供 **7 个 context 工具**（find / overview / read / tree / write_memory / archive / forget）供模型直接调用
4. EA 版本**默认开启**，可通过 settings.json 中 `contextfsMemoryEnabled: false` 关闭并回退原有行为

### BugFix
- 修复 UI 问题，降低跳顶刷新发生率
- **EA 版本升级生产版本问题调整：EA 版本不再升级生产主干版本**
- feedback 优化：不会在 subagent 中出现反馈条，主界面也不会在 subagent 运行中时出现反馈条

---

## EA.09（2026-09-20）— 新特性

### 阶段性内容摘要替换
自动识别用户话题转换时机，引导 Agent 自主判断对非 focus 消息段进行**摘要 + 整组替换**，释放上下文空间。

### Auto Memory Adaptive Trigger
记忆抽取触发策略从 compact-only 升级为**自适应 gate**。

1. **自适应决策**：根据消息数量增量、token 增量、durable signal、cooldown 等信号综合判断是否触发，替代仅在 compact 时触发的单一策略
2. **session_end gate**：用户 `/exit` 或 `/clear` 时触发记忆抽取，通过 `pending_extraction.json` 持久化未完成任务，下次启动自动恢复
3. **覆盖范围追踪**：记录已被记忆写入覆盖的消息区间

### 权限审批 Ctrl+E 命令解释器
在权限审批对话框中按 **Ctrl+E** 获取 AI 生成的命令解释，帮助理解即将执行的命令及风险。

- 首次按下时**懒加载**发起 API 请求（未按下不消耗 token）
- 加载中显示 shimmer 动画
- 返回后展示四项结构化信息，再次按 Ctrl+E 收起

### Skill 自进化
通过自动进化机制帮助生成并优化 skill。**注意：token 消耗较大**（涉及多版本自动测评与效果对比）。

| 命令 | 说明 |
|---|---|
| `/skill-evolver <需求>` | 手动启动自进化 |
| `/skill-status` | 查看当前自进化状态 |
| `/skill-log <skill_name>` | 列出最后版本的证据 |
| `/skill-ver <skill_name>` | 列出最后版本的 skill.md 内容 |
| `/skill-spaces` | 列出演化空间目录 |
| `/skill-selection <name> --v<ver>` | 切换当前选中的 skill 版本 |
| `/skill-rollback <name> [--to v<ver>]` | 回退 skill 版本 |
| `/skill-panel` | 呼出 skill 进化看板 |
| `/skill-evolver-auto` | 开启后台自进化（实验性） |
| `/skill-evolver-auto-stop` | 停止后台自进化（实验性） |

### Computer use 支持
采用 RelayAgent 的内源 CLI，以 skill 形式接入，用户可自行下载体验。

使用方式：和其他 skill 一样放在 skill 目录即可。

### 重复工具结果去重
模型跨轮次重新执行相同工具调用（Read/Grep/Glob）且结果一致时，自动将重复结果**替换为短引用标记**，释放上下文空间。界面和磁盘 JSONL 仍保存完整结果。

### BugFix
- 修复权限弹窗关闭后 TUI 界面权限也消失、导致界面一直 running 无输出
- 修复启动 subagent 后进入后台任务列表 TUI 页面崩溃
- 自动打包大小大幅降低
- feedback 按键改为 **Alt+J / Alt+K**

---

## EA.08（2026-09-20）— 新特性

### RefreshMcpTools 内置工具
MCP 服务器工具列表**按需刷新**，无需重启客户端或重新连接服务器。

- 支持全量刷新或指定单个 Server 刷新
- 适用场景：设备/应用刚启动但工具报"未连接"；预期工具未出现；连接恢复后列表仍过期；`tools/list_changed` 通知丢失
- **不支持**：启动/重连 MCP Server、重新登录认证、修复错误配置、恢复未连接的 Server

### PushNotification 桌面通知
任务完成、权限审批、Agent 提问等场景下，用户不在终端前时自动弹桌面通知，支持点击跳转回终端。

| 场景 | 触发条件 | 交互 |
|---|---|---|
| 任务完成 | 任务执行完毕 + 终端非前台 | 弹窗 → 点击跳回终端 |
| 权限审批 | Agent 请求权限 + 用户不在终端 | 弹窗 Allow once / Always allow / Reject |
| Agent 提问 | `AskUserQuestion` + 用户不在终端 | 弹窗选项 + TextBox + Chat 入口 |

- 通知冷却 10s；任务完成弹窗 8s 自动关闭；权限/提问弹窗 60s 超时后回退终端 UI
- 平台差异：**Windows** 自定义 WinForms 弹窗（✓ 按钮决策 + 文本输入 + Chat，✓ 点击跳转）；**macOS/Linux** 仅系统通知，交互回退终端 UI

### /skill-handoff
在**隔离的 sub-agent** 中运行 skill，将当前会话任务状态编译为投影注入 runner。runner 拿到的是任务摘要而非完整对话历史，不占用主会话上下文。

- 用法：`/skill-handoff <skill|command> [args]`，如 `/skill-handoff review --full`
- runner 起跑前可能问决策问题（最多 3 个，带选项）；执行中卡住自动转问题给你，答完后自动重跑（最多 2 轮）

### /workflows
- 按 `x` 停止运行中的 workflow（`killWorkflowTask`）
- 实时更新 workflows 子 agent 进展

### AutoMemory 成本优化
优化内存提取子代理的工具集传递：`runForkedAgent` 调用前对工具列表白名单过滤，仅保留 **Read / Grep / Glob / Bash / Edit / Write / REPL 共 7 个**必需工具，避免父会话全部 38+ 工具 schema 的无效传输。**每次提取请求可节省约 38K tokens**。

### BugFix
- `/handoff`：工具调用偶发错误改为淡色 "Retrying…" 提示；长会话（>80 次工具调用）不再导出失败；文件名冲突/空内容自动处理不中断
- `/workflows`：空脚本检测、yield 表达式禁止、worktree 创建失败自动重试（`_r2` 后缀）、agentType 报错列出可用类型、沙盒同步超时 5s→10s、agent() 空 prompt 报错改进、脚本文件不存在报错改进

---

## EA.06（2026-09-18）— 新特性

### codebase
开启后支持本地自动预构建**知识图谱**并自动增量更新，图谱涵盖代码库中每个符号、调用边和依赖关系，提供精准上下文信息，减少工具调用次数。

### 自动打包功能
`/12345 --log package` 把日志自动打成压缩包**存在剪切板**，一手发给他人。每次新打包覆盖旧的，不挤占空间。

### 新增命令

| 命令 | 说明 |
|---|---|
| `/subtask` | 复制当前会话上下文并启动独立 subAgent 在后台处理分支任务，完成后结果返回前台，支持切换查看运行信息 |
| `/files` | 列出当前会话上下文中已读取的文件 |
| `/tags` | 为当前会话添加、替换或移除可搜索标签 |
| `/session` | 引用历史会话 |

### TUI 自动化调试工具
用 `CODEAGENT3_LAYOUT_INSPECTOR=1` 启动，开启调试模式，可通过本地 HTTP 请求操作界面。

```powershell
# Windows PowerShell
$env:CODEAGENT3_LAYOUT_INSPECTOR=1; codeagentcli
# Linux / macOS
CODEAGENT3_LAYOUT_INSPECTOR=1 codeagentcli
# 自定义端口
CODEAGENT3_LAYOUT_INSPECTOR=1 CODEAGENT3_LAYOUT_INSPECTOR_PORT=9000 codeagentcli
```

| Endpoint | Method | 用途 |
|---|---|---|
| `/snapshot` | GET | 完整渲染 UI 树（JSON） |
| `/input/state` | GET | 输入注入能力状态 |
| `/input/type` | POST | 输入文本（不提交） |
| `/input/key` | POST | 按键（支持 ctrl/shift/alt） |
| `/input/click` | POST | 鼠标点击坐标（仅 alt-screen 模式） |

### /handoff 命令
将当前会话任务状态导出为持久化、可验证的交接工件。

- 产出物写入工作区 `.cac/handoffs/`：`<id>.handoff.json`（机器可读，带 SHA-256 哈希）+ `<id>.handoff.md`（人类可读）
- 工件结构：taskContract（目标/验收标准）、stableContext（约束/决策/事实，带证据引用）、currentFrontier（已完成/进行中/未开始 + 下一步）、verification、openState（阻塞/风险/待输入）、workspaceSnapshot、evidenceIndex（最多 160 条）、integrity（payloadSha256）
- 续接：新会话自动检测父级工件并读取 currentFrontier / openState 继续推进

### BugFix（Tool Search）
1. **调用限流**：单次请求内超 3 次（`CODEAGENT3_TOOL_SEARCH_MAX_ATTEMPTS` 可调）注入停止引导
2. **调用可见化**：折叠视图显示查询词与结果（No tools found / Found N tool(s)）
3. 消除 ExecuteTool 代理场景的偶发崩溃

---

## EA.05（2026-09-18）

> 原始文档：*暂无详细变更信息*

---

## EA.04（2026-09-18）— BugFix

- 修复 feedback 在 agent 还在输出时就生成反馈条、feedback 按键无效
- 修复 hook error：修复 bun 执行 hook 脚本缺失，当用户环境没有 bun 时**降级为 node 执行**

---

## EA.03（2026-09-18）— 新特性

### feedback
Agent 回答后支持点赞点踩：**Alt+← 点踩，Alt+→ 点赞**，支持多次。

- 点踩 2 次 → 提供点踩原因选项
- 点踩 3 次 → 可文本补充原因
- 点踩 5 次 → 可选择生成工单
- 点踩 7 次 → 显示加群反馈
- 点踩后记录日志和 trace 供开发分析

### Dynamic Turn Budget（DTB）
默认开启。在每个用户请求开始时分配**初始规划窗口**，窗口耗尽时自动激活储备预算，通过稀疏里程碑式提醒引导 Agent 高效收敛、减少冗余探索。

> 评测结果：可降低约 **40% token 消耗**。

---

## EA.02（2026-09-18）— BugFix

- 修复 Auto Mode 安全分类器不可用问题

---

## EA.01（2026-09-19）— 新特性：Auto Mode 首次引入

- 通过 **Shift+Tab** 或启动时指定 auto 模式即可进入 auto 权限模式
- auto 模式**拦截高风险和敏感信息**
- auto 模式**放行 accept-edits 模式下的信息、低风险信息**
- auto 模式对 **Git push / Git reset** 等毁坏式命令走**人工审核**
- 扫描配置目录 projects 根目录下最新的 **50 个 recent transcripts**
- 只为当前项目 `.cac/settings.json` 的 `permissions.allow` 生成或写入**低风险、只读、可收窄**的规则（非全局配置文件）
- 通过稳定的结构化报告解释"新增了什么、跳过了什么、为什么跳过"

---

## 附录：关键能力首次引入版本速查

| 能力 | 首次引入 | 相关环境变量 / 命令 |
|---|---|---|
| Auto Mode | EA.01 | `Shift+Tab` |
| Dynamic Turn Budget | EA.03 | 默认开启 |
| feedback | EA.03 | `Alt+←` / `Alt+→`，后改 `Alt+J` / `Alt+K` |
| codebase 知识图谱 | EA.06 | — |
| `/subtask` `/files` `/tags` `/session` `/handoff` | EA.06 | — |
| TUI 自动化调试 | EA.06 | `CODEAGENT3_LAYOUT_INSPECTOR=1` |
| RefreshMcpTools | EA.08 | agent 自动调用 |
| PushNotification | EA.08 | — |
| `/skill-handoff` | EA.08 | — |
| ContextFS 分层记忆 | EA.11 | `contextfsMemoryEnabled: false` 关闭 |
| SubAgent 后台执行 | EA.11 | 默认 |
| 无感预压缩 | EA.12 | 默认开启 |
| skill-search | EA.12 | — |
| artifacts | EA.12 | Relay skill |
| 大工具结果落盘 | EA.13 | `CODEAGENT3_PERSISTED_OUTPUT_MAX_TOTAL_MB` |
| `/doctor` | EA.13 | `/doctor`、`/doctor restore` |
| computer use | EA.13 | `/computer-use-cli` |
| ui-freeze-monitor | EA.14 | `CODEAGENT_UI_FREEZE=0` 关闭 |
| MCP 2026-07-28 协议 | EA.14 | `CODEAGENT_MCP_PROTOCOL_MODE=modern` |
| MCP 长工具后台化 | EA.15 | >120s 自动 |
| 重复工具检测 | EA.15 | — |
| Tool Search inline 展开 | EA.16 | `CODEAGENT3_TOOL_SEARCH_MAX_ATTEMPTS` |
| Auto Mode 审批闭环 | EA.17 | `/approve` |
| 非绿区禁用外采模型 | EA.17 | — |
| Goal 意图增强 | EA.18 | `{"enhanceGoal": false}` 关闭 |
| 子进程环境清洗 | EA.20 | 默认 |
| worktree 安全清理 | EA.20 | 默认 |
| 代码生成实时安全检查 | EA.21 | `security-patterns.json` |
| `/review` 后台化 | EA.21 | — |
| `/skills /agents /mcp /command /plugins` 升级徽标 | EA.22 | `Ctrl+U` |
| 跨 Session 通信 | EA.23 | `/peers`、`@名称` |
| 全新 UI（侧边栏/Token 实时/主题） | EA.24 | — |
| AgentArmor 权限控制 | EA.24 | — |
| Steering | EA.27 | 原 `Alt+Enter`，EA.28 起 `Alt+S` |
| `/debug` 诊断打包 | EA.28 | `/debug` |
| AgentDiet 轨迹压缩 | EA.28 | `CODEAGENT_TRAJ_REDUCTION` |
| Loop Guard | EA.30 | — |
| `/go-on` | EA.30 | `--auto` / `--dry-run` |
| 确定性裁剪 | EA.31 | `/config` → Deterministic trim |
| 思考强度配置 | EA.31 | `CODEAGENT_REASONING_EFFORT` |

---

## 常见问题速查

### 某个问题时好时坏，怀疑版本已修
先对照上表找到相关能力首次引入/修复的版本，再确认自己当前版本（`codeagent --version`）。低于该版本则升级后重试。

### 环境变量类开关汇总

| 变量 | 作用 | 版本 |
|---|---|---|
| `CODEAGENT3_CONTEXT_GOVERNANCE` | 阶段性内容替换（1 开 / 0 关，默认关） | EA.19 |
| `CODEAGENT3_PERSISTED_OUTPUT_MAX_TOTAL_MB` | 落盘文件总量上限（默认 1GB） | EA.13 |
| `CODEAGENT_UI_FREEZE` | UI 冻结检测（`0` 关闭，EA.23 起改 `1` 开启） | EA.14 / EA.23 |
| `CODEAGENT_MCP_PROTOCOL_MODE` | MCP 协议模式（`modern`） | EA.14 |
| `CODEAGENT3_TOOL_SEARCH_MAX_ATTEMPTS` | ToolSearch 单次上限（默认 3） | EA.06 / EA.16 |
| `CODEAGENT_TRAJ_REDUCTION` | AgentDiet 参数（`{"mode":"skip"}` 关闭） | EA.28 |
| `CODEAGENT_REASONING_EFFORT` | 思考强度（`low`/`high`/`max`） | EA.31 |
| `CODEAGENT3_LAYOUT_INSPECTOR` | TUI 自动化调试（`=1`） | EA.06 |

### 明确被后续版本修复的已知问题

| 现象 | 修复版本 |
|---|---|
| 模型回复开头内容复读 | EA.32 |
| 长思考模型 30s 误判超时 | EA.32（提升至 300s） |
| 多子代理同时返回导致主会话误唤醒/任务重复拆分 | EA.32 |
| 上下文压缩期间插话消息被静默丢失 | EA.32 |
| 输入框冻结（SYS_GATE 弹窗） | EA.31 / EA.32 |
| 模型为 5.3auto 时 `/compact` `/recap` `/goal` 不可用 | EA.27 |
| `/compact` 中被压缩会话输入框消失 | EA.26 |
| Auto Mode 分类器不可用 | EA.25 |
| Bash 命令频繁执行失败 | EA.25 |
| bash `cd` 导致工作目录漂移 | EA.23 |
| think/thinking 标签混入正文 | EA.22 |
| ToolSearch 导致 prompt cache 失效 | EA.16 |
| `/restore` 命令失效 | EA.17 |
| Windows 终端消息复读残留 | EA.20 |
| `/clear` 残留命令消息与 scrollback | EA.20 |
| `/cd` 上跳绕过仓库模型限制 | EA.19 |
| 会话输入/exit 关闭其他多开会话 | EA.18 |
| feedback 按键无效 | EA.04 |
| hook error（无 bun 环境） | EA.04（降级 node） |

---

## 群消息原文记录 · EA.36 发布（2026-11-05）

**来源**：WeLink 群 987504006312154201
**发送人**：l00619703
**接收记录时间**：2026-11-05 21:04:47

```text
@所有人 1.2615.02.EA.36已发布
新增特性：
（1）闲时上下文压缩：当会话闲置满 60 分钟且上下文超过约 20 万 token 时，对话流会提示「可输入 /compact 压缩会话」
（2）记忆召回优化：新增 memory_recall 工具,经验不再随提问自动召回，改为模型主动检索
BugFix：
（1）修复 opentui 渲染循环泄漏空转导致的空闲高 CPU 占用：rAF/cAF 配对补 dropLive，计数冻结时自愈归零
（2）修复空闲降帧误节流单帧渲染请求，导致空闲期输入回显延迟
Changelog：https://wiki.huawei.com/domains/170006/wiki/397318/WIKI2026092313072444
下载地址：https://wiki.huawei.com/domains/170006/wiki/397318/WIKI2026072011929803
```
