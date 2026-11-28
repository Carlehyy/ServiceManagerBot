# 后台「模型配置」与 Pi 模型接入

参照 DeepSeek Harness 的「自定义模型 API」方式（`@deepseek-ai/dsh-llm-pi-ai` 的 `providers`：`baseURL` / `api` / `models[id, contextWindow, maxTokens]`），在服务经理Bot后台增加「模型配置」页，保存后直接生成 Pi 受控目录的模型配置。

## 存储

| 文件 | 内容 | 入库 |
|---|---|---|
| `eabot_config/smbot_models.json` | providers（ID、名称、API 地址、协议、**密钥**、模型表）、默认模型 | 否（gitignored） |
| `{agentDir}/models.json` | Pi 自定义 provider；`apiKey` 只写 `${SMBOT_PI_KEY_<ID>}` 引用，**不含明文** | 否（`.smbot-pi-agent/` gitignored） |
| `{agentDir}/settings.json` | 只合并 `defaultProvider` / `defaultModel` | 否 |

`agentDir` = `SMBOT_PI_AGENT_DIR` > `PI_CODING_AGENT_DIR` > `pi_agent_dir` > `{baseDir}/.smbot-pi-agent`。

真实密钥只存在 `smbot_models.json`，运行时经 `ModelRuntime.setRuntimeApiKey()` 注入 Pi（不落第二份盘，也避免以 `!` 开头的值被 Pi 当 shell 命令执行）。如需在命令行直接用 `pi` 调试该目录，设置环境变量 `SMBOT_PI_KEY_CODEAGENT_LLM` 即可。

## 管理 API（需登录：Cookie 会话或 Bearer）

- `GET /api/admin/models`：配置（密钥只返回 `apiKeySet` + 掩码）、支持的协议、预置 provider、路径
- `PUT /api/admin/models`：`{ providers, defaultModel }`；provider 不带 `apiKey`（或为空）时沿用已存密钥，`clearKey: true` 才清空；保存后立即重写 Pi `models.json` / `settings.json`
- `POST /api/admin/models/test`：`{ providerId, model?, baseUrl?, api?, apiKey? }`；有 `model` 时发一次 `max_tokens=16` 的 chat completion，否则 `GET /models`；返回体与错误信息中密钥会被打码

运行中的 Pi 在每次新建会话前比较配置，有变化就重写 `models.json` 并 `reloadConfig()`，已有会话保持原模型。

## 单位口径：K = 1024 token

与本机 DSH 配置一致（`368K → 376832`、`960K → 983040`）。后台表格按 K 编辑，存储为 token 数。

| 后台字段 | Pi `models.json` |
|---|---|
| 上下文窗口 | 仅记录（不下发） |
| 最大输入 | `contextWindow`（Pi 按它判断压缩阈值，取网关真实可收的输入上限，与 DSH 做法一致） |
| 最大输出 | `maxTokens` |

模型统一写 `reasoning: false`、`input: ["text"]`。

## 预置 provider（首个）

`codeagent-llm`「内网模型」，`http://10.76.241.71:31944/v1`，`openai-completions`，12 个模型，默认 `maas-glm-5.3-volcengine-codeagent`。预置里**不含密钥**；在后台填写（本次按用户给的值 1234 写入本地文件）或用 `scripts/pi-smoke.ts --seed-preset <key>`。

## 代理（HIS）

公司 HIS 代理会把 `10.76.241.71` 的请求拦成 504。Node/undici 的 `NO_PROXY` 不认 CIDR / `10.*`，必须写字面 IP：

- 测试连接用 `node:http` 直连（`agent: false`），不经任何代理 agent，即使设置了 `HTTP_PROXY` 也直连
- Pi 运行时启动 / 刷新配置时把所有 provider 主机名追加到 `NO_PROXY` 与 `no_proxy`（undici 优先读小写），且 `allowModelNetwork: false` 不拉远程模型目录

## 验证记录（2026-11-28，隔离 worktree，`HTTP_PROXY=proxysg` 环境下）

- 测试连接：`maas-glm-5.3-volcengine-codeagent`、`deepseek-v4.1-flash-1017`、`maas-qwen3.7-plus` 均 HTTP 200
- Pi 对话（真实 SDK 0.80.10 + pi-permission-system 0.8.0 已加载、yolo=false）：上述 3 个模型均正常回复
- bash：平台侧故意放入 `read,bash` 且不做 exclude，agent 启动后只剩 `read`，模型回复「没有 bash 工具」，探针文件未生成
