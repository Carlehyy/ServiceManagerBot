# 服务经理Bot TypeScript 目标架构

作者：胡溢洋 / h00914276

本仓库正在用 TypeScript 重写为一个 Node 进程（消息处理 + 管理 API + 管理后台）。Python 版（`earobot.py` / `eabot/`，PM2 名 `weitsmbot`，端口 4080/4081/4082）在切换前继续提供现网服务。配置目录仍为 `eabot_config/`（不要改名为 `config/`，以免和 WeLinkBot 冲突）。WeLinkBot.exe 仍是第三方依赖，放在 `gateway/`。

## 技术选型

- Node 20+（本机现为 Node 22）、TypeScript strict
- HTTP：Fastify 5
- 后台前端：React + Vite（只迁 Bot 管理页，不含采集器业务）
- 测试：Vitest
- 调度 cron：croner（时区 Asia/Shanghai）

## 目录

- `apps/smbot/src/`：新进程源码（不要放到仓库根 `src/`，那个目录是 WeITSM 工作区，已被 gitignore）
  - `index.ts` 入口：拉起回调 / 管理 / 后台监听。开发期不启动、不接管现网 WeLinkBot，也不连接 4080。
  - `gateway/`：WS/HTTP 协议适配
  - `session/`：一人一场所 `dm_{人}` / `group_{群}_{人}`；空闲 30 分钟或「新任务」/「/会话重置」清上下文；兼容旧的 scene|scope|tier|topic 路由
  - `acl/`：按来源三维名单。空群白名单则群静默；人员拒绝回「没有权限」且不写入可写会话；admin 始终可对话
  - `chat/`：收发解析、群引用 / 私聊直回、群只读上下文（默认 50 条 / 4 小时）、入站主路径
  - `agent/`：模型/工具调用接口与工具审计
  - `features/`：FAQ、值班、调度、意图命令、监听/MR 入口（业务模块按此边界扩展）
  - `admin/`：管理 API（配置、FAQ、值班、调度、日志/运行、工具审计；PM2 仅允许本 Bot 的 `smbot` 进程）
- `apps/web/`：管理后台页面
- Python 代码原样保留，作为现网与回退

## 开发期端口（环境变量可改，但禁止占用 4080/4081/4082）

| 用途 | 默认 | 环境变量 |
| --- | --- | --- |
| 回调 `/send` `/review` | 127.0.0.1:4181 | `SMBOT_CALLBACK_PORT` |
| 管理 API | 127.0.0.1:4182 | `SMBOT_ADMIN_PORT` |
| 后台 UI | 127.0.0.1:3111 | `SMBOT_UI_PORT` |

管理令牌：`SMBOT_ADMIN_TOKEN` 或 `eabot_config/smbot_admin.token`（与现网 `admin_api.token` 分开，避免互相覆盖）。

默认**不**连接 WeLink 网关。只有显式设置 `SMBOT_CONNECT_GATEWAY=1` 且 `SMBOT_WS_URL` 不是 `ws://127.0.0.1:4080` 时才会连接（同 appid 只能有一个 WS 连接，连 4080 会挤掉现网 Python Bot）。

## 启动

在仓库根目录：

```powershell
npm install
npm test
npm run build
npm start
# 或开发：npm run dev
```

浏览器打开 http://127.0.0.1:3111/ ，用 `smbot_admin.token` 登录。

## 切换（尚未执行）

把 PM2 `weitsmbot` 从 `python earobot.py` 改到 Node，必须在测试对拍通过、新服务在备用端口验证可用之后，并且可回退到 Python。未满足前不要切换。
