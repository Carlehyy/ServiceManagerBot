# 后台「模型配置」与 Pi 模型接入

参照 DeepSeek Harness 的「自定义模型 API」方式（`@deepseek-ai/dsh-llm-pi-ai` 的 `providers`：`baseURL` / `api` / `models[id, contextWindow, maxTokens]`），在服务经理Bot后台维护模型配置。平台配置文件是**唯一事实源**，Pi 受控目录里的 `models.json` / `settings.json` 只是它的单向投影。

## 事实源与投影

| 文件 | 内容 | 是否入库 |
|---|---|---|
| `eabot_config/smbot_models.json` | providers（ID、名称、API 地址、协议、**密钥**、模型表）、默认模型；**唯一事实源** | 否（gitignored） |
| `{agentDir}/models.json` | Pi 自定义 provider 投影；`apiKey` 只写 `${SMBOT_PI_KEY_<ID>}` 环境变量引用，**不含明文** | 否（`.smbot-pi-agent/` gitignored） |
| `{agentDir}/settings.json` | 只合并 `defaultProvider` / `defaultModel`，其它既有键原样保留 | 否 |

`agentDir` 解析顺序（`resolvePiAgentDir`，`apps/smbot/src/agent/pi/models.ts:184`）：

```
SMBOT_PI_AGENT_DIR > PI_CODING_AGENT_DIR > 配置项 pi_agent_dir > {baseDir}/.smbot-pi-agent
```

方向与权威性：

- **平台 → Pi 单向**：没有「从 Pi 反向导入」入口。Pi 侧手工改动的 `models.json` / `settings.json` 会在下一个同步 tick 被平台配置覆盖回来；同步器不 watch 文件。
- **GET 不写 Pi**：`GET /api/admin/models` 只在平台配置缺失 / 空 / `providers: []` 时自动预置平台文件（首次 seed），随后只读返回；Pi 投影由启动同步、5s 同步器与 PUT 的 best-effort 写入完成（`apps/smbot/src/admin/models.ts:40`）。
- **一个 baseDir 只允许一个权威实例**：同步器每 5s 重写同一个 `{agentDir}`，多实例（例如现网 4081/4082/3111 与预览 4181/4182/3112，或两个开发端口）同时指向同一 baseDir/agentDir 时是 last-writer-wins，会互相覆盖 Pi 文件，并在日志里反复出现「已同步模型配置到 Pi」。切换/预览时先停旧实例，或给实例设置独立的 `SMBOT_BASE_DIR`（以及需要时独立的 `SMBOT_PI_AGENT_DIR`）。

## 空配置自动预置（不再有「导入预置模型」按钮）

`ensurePresetModelConfig`（`apps/smbot/src/agent/pi/models.ts:154`）在每次同步 tick 与 GET 时执行：

- 文件缺失、空文件/纯空白、合法 `{}` 或 `providers: []` → 原子写入预置配置，`seeded=true`；
- 已有至少 1 个 provider → 原样返回，`seeded=false`，**绝不覆盖**用户配置；
- 非法 JSON、顶层非对象、`providers` 非数组、缺少 `providers` 却带其它键、未知顶层字段、schema 非法 → 抛错；平台文件与 Pi 文件都保持原样，**损坏 JSON 不覆盖**；
- 幂等：第二次调用不再写文件（不依赖 mtime）。

预置 provider（`PRESET_PROVIDER`）：`codeagent-llm`「内网模型」，`http://10.76.241.71:31944/v1`，`openai-completions`，12 个模型，默认 `maas-glm-5.3-volcengine-codeagent`。预置里**不含密钥**；在后台填写（本地测试值 1234 只写 gitignored 文件）或用 `scripts/pi-smoke.ts --seed-preset <key>`。

页面不再提供「导入预置模型」与「保存全部」：空配置由服务端自动预置，保存按 API 卡片逐张提交。

## 前端按卡保存语义

- 页面同时持有**已保存基线**与每张卡的**草稿**；点某卡「保存」只把该卡草稿合入基线，再用 `{ providers: 基线, defaultModel, expectedRevision: 基线 revision }` 整体 PUT。其他卡未保存的草稿**不提交**，也不会被响应刷新丢弃。
- 已保存卡点「默认模型」单选**立即保存**（不必再点卡片保存）；新增/未保存卡不能设为默认，需先保存。删除默认 provider 时 `defaultModel` 清空，保存删除后才生效，页头仍显示最后一次已保存的默认值。
- 移除已保存卡先弹确认，确认后标记「待删除」并可撤销，点「保存删除」才提交；新增卡未保存可直接移除，不发请求。
- 5s 轮询：本地无草稿时自动刷新并提示一次；有草稿时显示冲突条、不覆盖草稿；保存遇到 409 时提示「放弃并刷新 / 继续编辑」。

### 历史手写配置的修复方式

解析是严格的：顶层只认 `providers` / `defaultModel`，provider 内的 `previousId` 只用于本次请求的密钥继承、不落盘；任何未知顶层字段或非法结构都会让 GET 返回 500、5s 同步器持续报「同步失败（平台与 Pi 配置保持原样）」。修复步骤（不会自动覆盖原文件）：

1. 先备份：`copy eabot_config\smbot_models.json eabot_config\smbot_models.json.bak`；
2. 用编辑器把顶层收敛为 `providers` / `defaultModel`（删掉历史版本号、注释字段、误拼键；JSON 不允许注释）；
3. 若无法修复，把原文件移出（如改名为 `.bad`）后触发下一次 GET/tick 自动预置，再人工补回需要的 provider；**移动前必须备份**，预置会用新文件替换原路径。

## 平台 → Pi 同步器（5 秒）

`startModelSync`（`apps/smbot/src/agent/pi/model-sync.ts:41`）在进程启动时先跑**首个 tick**（`index.ts:31`），之后 `setInterval(..., 5000)` 并 `unref()`（不挂住退出），进程关闭时 `stop()`（`index.ts:117`）。

每个 tick：

1. `ensurePresetModelConfig(baseDir)`：空/缺失自动预置；
2. `writePiModelConfig(agentDir, config)`：`models.json` 全量覆盖、`settings.json` 只合并默认模型；两者内容都与现有文件相同时**不落盘**（`atomicWriteIfChanged`，不改 mtime，避免触发下游 watcher）；
3. 任一步抛错 → 本 tick `error` 非空，平台与 Pi 文件都不改；日志只在状态跃迁时输出（首次 seed、首次同步、失败、恢复、内容变化），不会 5s 刷屏。

自愈行为：PUT 时 Pi 写失败的实例会在 5s 内由同步器重试；Pi 侧手工改动会在下一 tick 被覆盖；无需重启进程。

运行中的 Pi 会话：`createSession` 前比较配置戳，有变化就重写 `models.json` 并 `reloadConfig()`（`apps/smbot/src/agent/pi/sdk-runtime.ts:173`）。**新会话**生效；已创建的会话保持原模型/档位，不做中途热切换。

## 管理 API（需登录：Cookie 会话或 Bearer）

- `GET /api/admin/models`：平台配置（密钥只返回 `apiKeySet` + 掩码 `••••••••`）、`revision`、支持的协议、预置 provider、平台/agentDir 路径、推理档位元数据。读取失败（含损坏 JSON）返回 500，错误里带平台文件路径，文件字节不变。
- `PUT /api/admin/models`：`{ providers, defaultModel, expectedRevision? }`
  - `expectedRevision` 匹配才写盘；不匹配返回 **409 `models_revision_conflict`**（带当前 `revision` 与配置快照）。字段缺省=兼容老客户端不校验；字段存在但非字符串按空串处理（必然冲突）；空串也参与严格比对。
  - 平台文件损坏返回 **409 `models_config_corrupt`**；文件缺失不算损坏（按空配置处理，可正常保存）。
  - `providers` 为空数组返回 **400「至少保留一个 API 卡片」**（否则 5s 后又会被自动预置覆盖，用户会以为保存丢失）。
  - 平台写失败返回 500。平台写成功、Pi 写失败仍返回 **200**，附 `pi.ok=false` / `syncError`，由 5s 同步器自动重试；页面据此显示「已保存到平台，但 Pi 同步失败」警告而不是成功。
  - 成功返回新的 `revision`。这不是数据库事务：平台文件先提交，Pi 投影是 best-effort + 定时补偿。
- `POST /api/admin/models/test`：`{ providerId, model?, baseUrl?, api?, apiKey? }`；有 `model` 时发一次 `max_tokens=16` 的 chat completion，否则 `GET /models`（不可询问的协议返回明确原因）；返回体与错误信息中密钥打码。
- `POST /api/admin/models/discover`：按协议拉模型列表供多选导入；`openai-completions`/`openai-responses` 为带鉴权 `GET {baseURL}/models`，`anthropic-messages` 为原生 `/v1/models`，`google-generative-ai` 等返回 `discovered:false` + 「该协议无法询问，需手工填写」。

### revision

`modelConfigRevision`（`apps/smbot/src/agent/pi/models.ts:115`）= 平台文件**原始字节** sha256 的前 16 位十六进制；文件缺失（仅 ENOENT）返回 `"empty"`；JSON 非法仍按原始字节算哈希。因为按字节计算，手工重排格式也会让 revision 变化。

### 密钥与 previousId

- 密钥只写不回显：GET 只给 `apiKeySet` + 掩码；PUT 不带 `apiKey` 或为空时沿用已存密钥，`clearKey: true` 才显式清空。
- provider 改名时用 `previousId` 指向旧 ID 继承密钥；`previousId` **绝不进入返回值/落盘 JSON**。旧 provider 仍在本次提交的 ID 集合里时**不继承**（否则可复制已存密钥）。
- 平台文件明文存密钥，因此 `eabot_config/smbot_models.json` 必须 gitignore。

## 单位与 Pi 字段映射

K = 1024 token，与本机 DSH 配置一致（`368K → 376832`、`960K → 983040`）。后台按 K 编辑，存储 token 数。

| 后台字段 | 平台存储 | Pi `models.json` |
|---|---|---|
| 上下文窗口 | `contextWindow` | 仅记录，不下发 |
| 最大输入 | `maxInput` | `contextWindow`（Pi 按它判断压缩阈值，取网关真实可收的输入上限） |
| 最大输出 | `maxOutput` | `maxTokens` |

模型条目投影（`toPiModelsJson`，`apps/smbot/src/agent/pi/models.ts:360`）：

- `reasoning` 默认 `false`（不推理，Pi 不发推理参数）。打开推理时写 `reasoning: true`；`reasoningEfforts` 缺省为全部档位（`off/minimal/low/medium/high/xhigh/max`），未选中的档位在 `thinkingLevelMap` 里写 `null`，`off` 不写键（始终可用）；`defaultEffort` 用于**新会话**的 thinkingLevel（缺省 `medium`，必须落在可用档位内）。
- `input` 缺省 `["text"]`，可声明 `["text","image"]`（只表示交给 Pi 的能力声明，不代表会话链路已支持图片理解）。
- `openai-completions` 自定义网关需要时，`supportsReasoningEffort: true` 会写 `compat.supportsReasoningEffort`，否则 Pi 可能不发 `reasoning_effort`。
- `name` 缺省用模型 ID。

`models.json` 里 `apiKey` 写环境变量引用 `${SMBOT_PI_KEY_<ID>}`；环境变量名由 provider ID 大写、非 `[A-Z0-9]` 替换为 `_` 得到（`keyEnvName`）：`codeagent-llm → SMBOT_PI_KEY_CODEAGENT_LLM`，`local2 → SMBOT_PI_KEY_LOCAL2`。真实密钥由运行时 `ModelRuntime.setRuntimeApiKey()` 注入，不落第二份盘，也避免以 `!` 开头的值被 Pi 当 shell 命令执行。要在命令行直接用 `pi` 调试该目录，设置对应环境变量即可。

## 代理（HIS）

公司 HIS 代理会把 `10.76.241.71` 的请求拦成 504。Node/undici 的 `NO_PROXY` 不认 CIDR / `10.*`，必须写字面 IP：

- 测试连接（以及未带 model 的列表请求）用 `node:http` 直连（`agent: false`），不经任何代理 agent，即使设置了 `HTTP_PROXY` 也直连；
- Pi 运行时启动 / 刷新配置时把所有 provider 主机名追加到 `NO_PROXY` 与 `no_proxy`（undici 优先读小写），且 `allowModelNetwork: false` 不拉远程模型目录。

## 验证记录

### 本轮交付（隔离 worktree，实例端口 4281/4282/3113，mock 4391/4392）

- 后端全量：`npm test` 41 个测试文件 / 489 个用例全通过；`npm run typecheck`、`npm run build` exit 0（构建产物为根目录 `dist/smbot` 与 `dist/web`）。
- API（隔离实例 + 真实文件观测）：41 项检查通过（含自动预置幂等、5s 同步与 mtime 不变、手改 Pi 被覆盖、损坏保护、revision/409、previousId 继承、Pi 写失败降级）；其中日志轮转/恢复两项由独立脚本 8/8 覆盖。
- UI（真实 Chrome + CDP，1440x900 与 390x844，交付前独立复验 16/16）：真实损坏平台配置（`providers` 非数组）下加载失败 `role=alert` + 重试可恢复、加载失败时「添加 API」禁用且 title 说明、卡片默认折叠与 `aria-expanded`、新增/已编辑标记、无「保存全部/导入预置模型」入口、真实 Pi agentDir 不可写时保存弹 warning「已保存到平台，但 Pi 同步失败」而非成功、页头默认模型只取已保存基线（未保存删除不回退「未设置」、保存删除后才变「未设置」）、外部改动冲突条不覆盖未保存草稿、390x844 无横向溢出。证据：`.oil-ui/model-config-verify/t6/evidence/ui-t6-report.json`、`server-log-checks.json` 与 `shots/*.png`（工作区未跟踪，不入库）。

### 历史记录（2026-11-28，隔离 worktree，`HTTP_PROXY=proxysg` 环境下）

- 测试连接：`maas-glm-5.3-volcengine-codeagent`、`deepseek-v4.1-flash-1017`、`maas-qwen3.7-plus` 均 HTTP 200
- Pi 对话（真实 SDK 0.80.10 + pi-permission-system 0.8.0 已加载、yolo=false）：上述 3 个模型均正常回复
- bash：平台侧故意放入 `read,bash` 且不做 exclude，agent 启动后只剩 `read`，模型回复「没有 bash 工具」，探针文件未生成
