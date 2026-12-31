# ServiceManagerBot 项目指令

本文件是编码代理（ZCode、Codex、Claude Code 等）在本仓库的**工作区指令**，每次会话自动加载。只放每次都要知道的规则和入口；细节按「动手前读什么」现读，不在这里重复。

## 项目是什么

「服务经理智能团队」：面向服务经理团队的 WeLink 机器人 + 管理后台。正式运行形态是 **TypeScript 单进程**（`apps/smbot` 服务端 + `apps/web` 后台）；答疑统一交给目标机上的 ACP 助手，由目标电脑上的用户级 Daemon（`apps/smbot-daemon`）代为执行。Python 版（`earobot.py` / `eabot/`）完整保留，**只作回退**。

## 三台机器，分清楚再动手

| 角色 | 系统 | 职责 |
|---|---|---|
| 开发机 | macOS 或 Windows | 改代码、离线自测：合成数据、隔离目录、不连网关 |
| 现网主机 | Windows 10 / 11（内网） | 正式实例 `http://127.0.0.1:3111`，连 WeLink 网关 `4080` |
| 目标机 | Windows 10 / 11 | 成员自己的电脑，运行 `smbot-daemon.exe` 与 Agent |

- 开发机**不直接触达 Windows 内网现网或 WeLink 网关**。内网切换和验收按 `docs/guides/runbook.md` 在现网主机上进行，先约定维护窗口。云端发布走 GitHub Actions，发布后可从开发机用真实浏览器访问正式入口验收。
- 没有实际部署或验收，就不要写「已部署」「已验收」。文档里的发布状态只记实际发生的事。

## 不可违反

1. **端口**：`4080` 是 WeLinkBot 网关，永远不能监听；开发期不得占用 `4081` / `4082`，除非已明确进入现网切换并设置 `SMBOT_ALLOW_PROD_PORTS=1`。开发默认 `4181` / `4182` / `3111`（仅 `127.0.0.1`）；这些端口上已有实例时不要停它，用空闲回环端口另起临时实例。
2. **网关**：开发默认不连 WeLink 网关，不要设置 `SMBOT_CONNECT_GATEWAY=1`。
3. **数据**：默认 `SMBOT_DATA_MODE=isolated`，运行数据写 `data/smbot-dev/`，发送只进发件箱 `data/smbot-dev/smbot-outbox.jsonl`；不覆盖现网 `data/`（`FAQ.md`、`state.json` 等）。本地自测只用临时目录与合成数据，不连接真实电脑。
4. **凭据与运行态**：`eabot_config/` 下的活配置、令牌、密钥、节点登记、接入证书、团队账号文件，以及 `data/` 下的会话库和反馈数据，一律不入库、不截图、不外发，也不写进文档、CHANGELOG 或提交信息。代码、脚本、测试、归档材料里都不写真实的密钥、令牌和口令，一律从配置文件或环境变量读取。macOS 没有 DPAPI，密钥保护文件是明文落盘：macOS 开发实例只做自测，不登记真实凭据，不当现网。
5. **安装产物**：`apps/web/src/components/ui/` 与 `components/reui/` 是组件安装产物，不手改、不写业务逻辑；这两处组件只经 `npm run reui -- add <名称>` 安装。超级助理聊天使用的 UI Stacks 官方源码单独维护，范围见 `DESIGN.md`。
6. **回退材料**：`earobot.py`、`eabot/`、`tests/`（Python）、`requirements.txt`、`ecosystem.config.js`、`data/tasks.json` 等是 Python 回退所需，不删、不清理。已下线的能力（定时任务、消息监听、旧 FAQ 工作台、自动修复、Pi / http / codeagent 后端、SSH 主机）不恢复，除非任务明确要求。
7. **目录名**：配置目录保持 `eabot_config/`，不改名为 `config/`（会和 WeLinkBot 的配置目录冲突）。仓库根的 `src/` 不是本 Bot 源码（WeITSM 工作区占位），不要往里放代码。

## 常用命令

| 命令 | 用途 | 运行位置 |
|---|---|---|
| `npm ci` | 按锁文件安装依赖 | 开发机 / 现网 |
| `npm run typecheck` | 三份 tsconfig 的类型检查 | 开发机 / 现网 |
| `npm test`、`npx vitest run <文件>` | 全量测试、单个测试文件 | 开发机 / 现网（macOS 已知失败见文末） |
| `npm run build` | 服务端与后台构建，产物在 `dist/` | 开发机 / 现网 |
| `npm run build:daemon` | 构建 Daemon 安装包 `smbot-daemon.exe` | **仅 Windows** |
| `npx tsx apps/smbot/tests/fixtures/acp-preview.ts` | 合成数据的隔离预览实例 | 开发机 / 现网 |
| `npm run dev`、`npm run dev:web` | `tsx watch` 起服务；Vite 开发服务器（`5173`，`/api` 转发到 `3111`） | 开发机 |
| `npm run reui -- add <名称>` | 安装前端组件 | 开发机 |

- 提交前的检查顺序：`npm run typecheck && npm test && npm run build`。
- `build:daemon` 在 macOS 上会失败；而且它把宿主机的 Node 二进制拷成「EXE」，即使在 macOS 上跑通也装不到 Windows 上。安装包只能在 Windows 上构建。
- `apps/web/src/ui-conventions.test.ts` 是界面约定守卫，`npm test` 会拦住违反 `DESIGN.md` 的写法。
- Python 回退版的 `tests/` 依赖现网 Windows 路径与 `eabot_config/config.json`，只改 Python 代码时在现网主机上跑相关用例。
- `scripts/*-smoke.*`、`scripts/digital-employee-zcode-preview.mjs`、`scripts/*.ps1` 是 Windows 上的真机脚本或旧版工具，不在 macOS 上运行；其中 `pi-*-smoke.ts` 属于已下线的 Pi 后端，仅作历史参考。

## 动手前读什么

| 要做的事 | 先读 |
|---|---|
| 写或改管理后台界面 | `DESIGN.md`、`.agents/skills/reui/SKILL.md`、`apps/web/src/pages/admin/OWNERSHIP.md` |
| ACP、Daemon、电脑配对、助手登记 | `docs/architecture/local-acp.md` |
| 权限策略（`access_policy`）、角色与推送授权 | `docs/design/roles-and-sessions-migration.md` §10–§19、`local-acp.md` 第 6 节 |
| 配置项与环境变量 | `docs/guides/configuration.md` |
| 部署、现网切换、迁移、回滚 | `docs/guides/runbook.md` |
| 角色派发 MCP、消息推送 | `docs/guides/mcp-messaging.md`、`docs/guides/message-push.md` |
| 外部集成（小鲁班、独立 MCP 密钥） | `docs/guides/external-integrations.md` |
| 找其余文档、确认某份文档是否还现行 | `docs/README.md` |

历史文档描述的是 Python 旧版或 Pi 时代的口径，只作回滚与设计背景参考；与现行代码冲突时以代码、`local-acp.md` 和运行手册为准。

## 工作流程

任何代码改动都按下面的顺序走：没有走完上一步，不进入下一步；没有验证过的，不说完成。

1. **先澄清需求，清楚了才开发。** 动手前把需求弄到能直接开工的程度：
   - 目标：要解决什么问题，给谁用。
   - 范围：改哪些页面、接口、数据、文档；明确不碰什么。
   - 验收：用户怎么操作、看到什么才算完成。
   - 验证思路：打算用哪些用例和哪条用户旅程来验证。
   - 影响与风险：权限、现网、数据迁移、回滚。

   需求已经清楚的，把上面几点写成几句话就可以开工。有歧义、缺关键信息，或者几种做法后果不同时，先问清楚、得到答复后再动手，不靠猜测开工。改动面大或涉及架构取舍时，进入计划模式，把方案和验证思路一并给出，确认后再写代码。错别字、注释、明显的单点修复不用走完整澄清，但要用一句话说明理解。

   **用户旅程改动由维护者决定。** 涉及 UI/UX 的入口位置、操作步骤、页面或弹层流转、默认行为、确认或返回节点时，开发前主动说明当前路径、建议路径、影响和验收方式。有取舍就把可选方案和推荐理由一并给出，等维护者明确决定后再实现。维护者已明确选定方案时，按已确认的范围执行。用户操作路径一致的局部文案、样式和缺陷修复走常规流程。
2. **开发。** 按「动手前读什么」和「代码边界」实现。不顺手扩大范围，需求外的问题单独提出。
3. **对抗式自审。** 写完代码后，以挑错者的视角重读自己的完整改动，找它会在哪里出错，而不是复述改了什么。至少过一遍：
   - 权限与归属：新接口是否校验登录、角色和资源归属；并发保存是否带 `revision`。
   - fail closed：策略缺失或畸形、文件损坏、下游超时或不可用时，是拒绝还是放行。
   - 敏感信息：日志、审计、错误文案和接口响应里有没有令牌、密钥、私钥、内部路径。
   - 入站与出站：该静默的场景必须零出站帧；回复里不漏内部细节。
   - 跨平台：有没有破坏 Windows 现网行为（盘符路径、进程、DPAPI）；macOS 已知失败清单之外有没有新失败。
   - 边界输入：畸形、超限、并发、重放。

   发现的问题先修再交付。审查结论（发现了什么、怎么修的、还剩什么风险）写进交付说明。
4. **单元自测。** 新增或修改的行为都要有自动化用例，而且用例要真的在验证行为：把实现改坏，用例必须失败。
   - 用例用临时目录与合成数据，不连真实系统；覆盖正常路径、边界和失败路径。
   - 修复缺陷先写出能复现的用例。
   - 先跑单文件 `npx vitest run <文件>`，交付前跑全量 `npm run typecheck && npm test && npm run build`。
5. **按用户旅程真机验证。** 单元自测通过不等于完成：起一个真实运行的隔离实例，按用户的实际操作路径走一遍。
   - 实例：合成预览夹具，或用空闲回环端口和独立运行目录起的构建产物；不占现网端口，不碰真实数据。
   - 旅程：以 `docs/architecture/local-acp.md` 第 1 节、`apps/web/src/pages/admin/OWNERSHIP.md` 和使用指南描述的用户路径为准。改动落在哪条旅程上就走哪条：用对应角色的账号登录，打开页面，完成操作，看到结果，刷新或重进后结果仍在。
   - 真操作：在真实浏览器里点击和输入，核对界面上的实际结果，不以接口返回 `200` 或健康检查代替。界面改动还要看浅色与深色两种主题、窄屏（390px）与桌面两种宽度。
   - Windows 专属的部分（Daemon、DPAPI、PM2、现网 `3111`）在 macOS 开发机上验证不了：写出验证步骤交给现网主机，交付说明里写明「未在 Windows 真机验证」，验证前不算完成。
   - 记录：走了哪些旅程、用的哪个账号、结果如何、哪些没覆盖，写进交付说明或发布记录；截图和过程数据不入库。

## 代码边界

- `apps/smbot/src/`：服务端。`gateway/` 协议适配，`acl/` 与 `session/` 管入站与一人一场所，`chat/` 收发主路径，`agent/` Agent 接入（ACP 在 `agent/acp/`），`features/` 业务模块，`admin/` 管理 API，`bot/assemble.ts` 装配。
- `features/` 里的业务模块只依赖 `features/context.ts` 的 `BotDeps`。
- `apps/smbot-daemon/src/`：目标机 Daemon。版本号只改 `version.ts` 的 `DAEMON_VERSION`；RPC 方法登记在 `methods.ts`，未登记的方法一律拒绝。
- `apps/web/src/`：后台前端。页面归属见 `OWNERSHIP.md`；导航在 `lib/nav.ts`，路由与重定向在 `lib/router.ts`。
- `prompts/`、`templates/`：与 Python 版共用的提示词和回复模板，改动时要同时考虑回退版。

## 前端约定（摘要，细则在 DESIGN.md）

避免不必要的次级标签和说明文字，让布局本身传达含义。

`DESIGN.md` 是界面外观与写法的唯一事实来源，写界面之前读完它。五条最高优先级约束：

1. 除超级助理聊天已登记的 UI Stacks 组件外，组件只来自 `@/components/reui/*` 与 `@/components/ui/*`：不手写面板、表格、弹窗，不用原生控件，不引入第二套组件库。
2. 尺寸由风格拥有：部件上不写 `h-*`、`px-*`、`shadow-*`、字号类，密度用 `size` / `variant` / `spacing` 表达。
3. 颜色只来自 `index.css` 的语义令牌：状态用 `Badge` / `Alert` 变体，不写色值，不写 `dark:` 覆盖。
4. 间距用父级 `gap-*`，不用 `space-x/y-*`。
5. 字号不小于 `text-xs`。

ReUI 的规则文件在 `.agents/skills/reui/`。写界面前的顺序：读 Skill → 写出七行计划 → 读已安装组件源码确认 API → 实现 → 跑检查。

## 后台交付与验收

- 默认按[云端部署手册](docs/guides/cloud-docker.md)交付。完成隔离自测后先合入本地 `main`，再推送 `origin/main`，持续跟踪包含本次改动的 `Deploy cloud` 运行及服务器健康检查。部署失败时查明原因，修复或重跑可恢复的失败，跟进至验收完成或明确外部阻塞。成功后使用维护者提供的验收账号从云端 HTTPS 入口走真实用户旅程。验收产生的合成测试数据可以保留供复核。
- Windows 内网后台的交付地址固定为 `http://127.0.0.1:3111`。在内网现网主机上接到更新或重新部署任务时，先核对 `3111` 的监听进程、运行目录和实际返回的前后端版本，目标是在原入口更新现有实例。
- 任务里带「转测」约定时：自测通过后合入主分支（是否推送以任务要求为准），重新部署，再做一次真机端到端验证。合入遇到冲突先简要说明冲突内容：只涉及前端的，以最新的改动为准自行解决；不只是前端或影响较大的，先告诉维护者再处理。
- 自测一律用独立工作树、独立运行目录和合成数据，显式指定空闲的回环端口；构建产物先放独立目录，验收结束后关闭自测实例。`3111` 上已有实例（现网或他人验收中）时不要停止它。原入口更新受阻时说明阻断项，把发布状态标为待切换。
- `3111` 可能与 `4081`、`4082` 共用进程，并连接 `4080` 的 WeLink 网关。涉及现网中断时先约定维护窗口；原地替换目标进程，同一网关账号只保留一个连接实例。
- 切换前核实数据迁移和回滚路径，确认旧版产物、启动配置与受影响的数据可以恢复。运行进程的版本可能与磁盘上的 `dist/` 不同，须核对回滚产物的版本。
- 发布前对同一份候选产物执行类型检查、全量测试和构建；在隔离环境实际登录后台，打开本次改动的页面，验证关键操作。构建成功、健康接口 `200` 或登录成功都只算验收的一部分。
- 验收通过后关闭临时服务。交付时给出实际验收入口、版本和已核对的功能；发布记录只写状态与结果，凭据、会话和真实名单留在受保护的运行环境。

## 提交与文档

- 代码托管在 GitHub 私有仓，默认分支 `main`。提交信息沿用 `类型(范围): 中文摘要`，如 `feat(acp): …`、`fix(admin): …`、`docs(release): …`、`merge: …`。
- 提交和推送遵循默认云端交付流程，维护者对本次任务另有要求时按本次约定执行。禁止 `--force`。`data/duty.json`、`data/tasks.json` 的日常运行改动不混进功能提交。
- 提交前查一遍暂存改动里有没有凭据，命中后逐个确认是不是合成值：

  ```sh
  git diff --cached | grep -inE '(appkey|app_secret|secret|password|passwd|token|api_key|private key|sk-[A-Za-z0-9_-]{16,})'
  ```
- 行为有变化就同步受影响的文档（`README.md`、`docs/guides/`）。
- `CHANGELOG.md` 按日期维护：哪天开发并提交，就记在哪天，新的一天加在最上面。分「开发」与「决策」两部分，只写摘要：做了什么、为什么这样定、放弃了什么；需求提出但未落地的也记一笔。不写过程，不写凭据、内网地址、个人路径和工号，不虚构发布日期和验收结果。
- 项目内的代理资源：共享 Skill 在 `.agents/skills/`；工作区级的 MCP 与 hooks 配置在 `.zcode/config.json`（仓库默认不带，也不要往里提交密钥）。

## macOS 已知差异（判断回归时用）

`npm test` 在 macOS 上有 13 个测试文件失败（62 条用例），原因是 Windows 专用语义与命令名差异：盘符 / UNC 路径校验、进程树终止、命名管道单实例锁、`127.0.0.2` 回环地址、`python` 命令名。清单与逐条用例名见 `docs/releases/1.0.0-rc.4.md`。改动 ACP / Daemon 相关代码时先对照这份清单：新增的失败文件才是回归；全量是否全绿以 Windows 上的结果为准。
