# 给指定人发消息：MCP 接入

> 目标读者：想让 ZCode 等 Agent 客户端代发消息的人，以及维护角色推送策略的机主。
> MCP `send_message` 沿用原授权链与审计；原 Web「手动派发」入口已随角色界面下线。聊天指令 `/推送` 与独立「消息推送」页不受影响。
> **平台账号权限提示：**已改密的平台 Cookie 会话可调用既有管理接口，包括角色派发 MCP 令牌的签发/撤销与 access-policy 读取/写入；平台账号工作区的管理员 UI 不会限制这些 API。角色派发 MCP 令牌自身仍受本指南所述的工号绑定与角色范围约束。平台账号密码重置不会撤销此类令牌。

## 一、能做什么、不能做什么

| 入口 | 谁用 | 怎么用 |
|---|---|---|
| 原 Web「手动派发」 | 已下线 | 角色界面与对应卡片已移除，不再提供 Web 操作入口 |
| MCP `send_message` | Agent / MCP 客户端 | 用后台账号签发的 MCP 令牌调用 `/mcp` |

MCP `send_message` 只能做一件事：**以某个 WeLink 工号的身份，给该工号有权主动推送的同事发一条私聊**。

- 没有「发给任何人」：收件人必须在生效的人员名单里，且在发起工号的角色推送范围内。
- 没有邮件、群发、群消息。
- MCP 令牌碰不到管理 API：改策略、看会话都不行，只能「查可发收件人」和「发消息」。

## 二、发送要满足的条件

按顺序逐项检查，任何一步不满足都**零帧**（不会进入发送层）并记一条被拒审计：

1. **后台账号绑定了工号**（`adminBindings`，由机主经 `PUT /api/admin/access-policy` 维护；后台界面不再提供「后台账号绑定」卡片）。
2. **该工号有有效角色**：在人员名单里，且没有被拉黑。
3. **角色开启了即时派发**，且推送范围不是「仅原路回复」：
   - 「仅本人」：只能发给自己；
   - 「指定人员」：本人 + 角色策略里指定的有效白名单成员。
4. **收件人在上述范围内**。收件人写完整工号（如 `h00914276`）。裸 8 位工号（如 `00914276`）只在人员名单里**唯一**后缀匹配时自动补全，匹配不到或不唯一都会被拒并提示用完整工号。
5. **显式确认**：MCP 必须传 `confirm: true`。
6. 内容非空、不超过 6000 字。

发送过程中每个分片发出前都会复核：MCP 令牌仍有效、绑定关系没变。中途被解绑或令牌被撤销时，**已发出的分片无法撤回，剩余分片不再发送**。

> 其中 2–3 的角色与推送范围由机主经 `PUT /api/admin/access-policy` 或修改配置维护；绑定（1）同样由机主经该接口维护。MCP `list_recipients` 按已保存的策略返回「当前能不能发」以及不能发的原因，后台不再提供角色或派发配置卡片。

## 三、MCP 接入

### 3.1 签发令牌（管理接口）

1. 用已完成首次改密的平台账号登录管理后台（登录会话），调用 `POST /api/admin/mcp-tokens` 签发令牌，请求体 `{name: "…"}`；后台界面已不再提供「MCP 接入」卡片。该管理接口目前允许任何平台账号调用。
2. 令牌名称最长 40 个字符（如「我的 ZCode」）。
3. **令牌明文只在签发响应里返回这一次**：复制保存到你的密钥保管处。之后服务端只剩哈希，丢了只能撤销后重新签发。
4. 每个后台账号最多保留 5 个令牌；达到上限要先撤销不用的。

令牌只代表签发它的那个后台账号。用管理令牌（`smbot_admin.token` 的 Bearer 方式）不能签发、查看或撤销 MCP 令牌，必须用登录会话。平台账号只能管理自己名下的令牌，管理员账号管理页不提供代撤销他人令牌；重置账号密码也不会撤销已签发令牌。

### 3.2 配置 ZCode

把下面配置片段里的 `mcp.servers` 那一项，合并进 `~/.zcode/cli/config.json`（用户级）或 `<仓库>/.zcode/config.json`（工作区级），然后**重启会话**：

```json
{
  "mcp": {
    "servers": {
      "smbot-messaging": {
        "type": "http",
        "url": "http://127.0.0.1:3111/mcp",
        "headers": {
          "Authorization": "Bearer smbmcp_替换为你的令牌"
        }
      }
    }
  }
}
```

注意：

- `url` 用**你实际访问后台的地址**加 `/mcp`。
- ZCode 的服务端配置是严格 schema：只能有 `type` / `url` / `headers`（以及可选的 `enabled` / `timeoutMs`），多一个未知字段整个服务会被丢弃。
- 同名服务以用户级配置为准，会覆盖工作区级的同名条目。
- 配置后在 **设置 → MCP** 里确认 `smbot-messaging` 为已连接；没有工具时先看这里的状态。

### 3.3 配置其他 MCP 客户端

- 传输类型：**Streamable HTTP**
- 地址：后台地址 + `/mcp`
- 请求头：`Authorization: Bearer <令牌>`

### 3.4 工具

| 工具 | 参数 | 说明 |
|---|---|---|
| `list_recipients` | 无 | 返回当前身份的发起工号、能否发送、可发收件人；不能发送时给出原因（未绑定 / 无有效角色 / 未开启即时派发 / 仅原路回复）。只读。 |
| `send_message` | `recipient` 完整工号、`text` 正文、`confirm` 布尔 | 发一条私聊。`confirm` 不是 `true` 一律不发。 |

调用失败分两类：

- **工具执行失败**（越权、网关拒收等）：结果里 `isError: true`，文本说明原因，模型可据此改正或转告用户。
- **协议 / 鉴权错误**：HTTP 状态码 + JSON-RPC error（见下表）。

## 四、限制与审计

- `send_message` 按令牌限流：每 60 秒最多 20 次，超限的调用不发送。
- 每次 MCP 发送尝试（成功、被拒、限流）都写一条审计：类别「对外派发」，动作 `mcp-dispatch`，操作人记为「登录名 · 令牌名」。签发与撤销令牌记 `mcp-token-create` / `mcp-token-revoke`。后端审计照常记录，但后台暂无审计查看界面。
- **审计不记录消息正文，也不记录令牌明文**，只记操作人、收件人和内容字数。
- 令牌文件 `eabot_config/smbot_mcp_tokens.json` 只存 SHA-256 哈希，已加入 `.gitignore`。按凭据文件对待：不入库、不外发、不贴进截图或工单。

## 五、撤销与停用

- **撤销单个令牌**：登录会话调用 `DELETE /api/admin/mcp-tokens/:id`。撤销立即生效，包括正在发送的分片复核。
- **让某个账号发不了**：由机主经 `PUT /api/admin/access-policy` 或修改配置关闭该角色即时派发，或把推送范围改回「仅原路回复」。
- **停用整个 MCP 接入**：撤销全部令牌即可（没有令牌时 `/mcp` 一律 401，fail-closed）。

## 六、排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `/mcp` 返回 401 | 没带令牌、令牌写错、已撤销，或签发令牌的后台账号已被删除 | 重新签发并更新配置 |
| `/mcp` 返回 403（Origin 不同源） | 浏览器页面从别的站点访问 `/mcp` | 只允许从后台同源页面访问；非浏览器客户端不带 Origin，不受影响 |
| `/mcp` 返回 400 | `MCP-Protocol-Version` 不是受支持的版本 | 支持 `2025-03-26` / `2025-06-18` / `2025-11-25`；不带该头也可以 |
| `GET /mcp`、`DELETE /mcp` 返回 405 | 本服务无状态、不开 SSE 流 | 只用 `POST`，每个请求一条 JSON-RPC 消息 |
| `isError` + `actor_not_allowed` | 后台账号没绑工号 | 请机主经 `PUT /api/admin/access-policy` 的 `adminBindings` 绑定工号 |
| `isError` + `push_not_allowed` / `recipient_out_of_scope` | 角色没开即时派发，或收件人不在范围里 | 由机主经 `PUT /api/admin/access-policy` 或修改配置开启即时派发 / 调整推送范围，保存策略 |
| `isError` + `recipient_not_allowed` | 收件人未列名或被拉黑 | 请机主核对 WeLink 入站策略 |
| `isError` + `send_failed` | 服务经理智能团队 没连上 WeLink 网关，或网关拒收 | 检查网关 4080 与进程日志 |
| `isError` + `rate_limited` | 触发限流 | 稍后重试 |

服务端是**无状态**的 Streamable HTTP：不分配会话、不提供服务器推送，`initialize` 之后发 `notifications/initialized`（回 202）即可调用工具。

## 七、开发自测

```powershell
npx vitest run apps/smbot/tests/mcp.test.ts apps/smbot/tests/access-policy-admin.test.ts
npx vitest run apps/web/src/pages/admin/users
```

测试全部使用合成工号与合成密码，`OutboxTransport` 落内存，不连网关。手工联调请按 [runbook](./runbook.md) 的隔离口径：独立目录、空闲回环端口、`SMBOT_CONNECT_GATEWAY=0`，不要占用 4080/4081/4082。

相关实现：`apps/smbot/src/admin/dispatch.ts`（MCP 沿用的授权链）、`apps/smbot/src/mcp/`（令牌、协议、路由）。原 Web「手动派发」与角色配置卡片已移除，令牌管理走管理接口。
