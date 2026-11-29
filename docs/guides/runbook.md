# 服务经理Bot 运行手册（1.0.0-rc.3）

作者：胡溢洋 / h00914276

本手册覆盖开发自测、现网切换准备和 Python 回退。**切换与发布本轮不执行**，只把步骤写清楚。

## 开发自测（默认）

在仓库根目录：

```powershell
npm install
npm test
npm run typecheck
npm run build
npm start
```

默认监听：

- 后台 UI：http://127.0.0.1:3111/
- 管理 API：http://127.0.0.1:4182/api/admin/health
- 回调：http://127.0.0.1:4181/send

必要约束：

- 不要设置 `SMBOT_CONNECT_GATEWAY=1`。
- 不要占用 4080/4081/4082。
- 不要 `pm2 start ecosystem.smbot.config.cjs` 去替代现网；开发可直接 `npm start` / `node dist/smbot/index.js`。
- `SMBOT_DATA_MODE` 默认 `isolated`，数据写 `data/smbot-dev/`。
- 调度器默认关闭。隔离模式不加载系统 `data/tasks.json`（仅 `SMBOT_DATA_MODE=shared` + `SMBOT_SCHEDULER=1` 时加载并执行）。
- `python scripts/smbot_send.py <账号> <消息>` 只打到 4181；`SMBOT_CALLBACK_PORT=4081` 会被拒绝。

登录后台使用 `eabot_config/smbot_admin.token`，不要改写现网 `admin_api.token` 或 `eabot_config/config.json` 里的生产名单（保存会使仍在运行的 Python 热加载）。

## 现网切换（下一步才做，本轮不做）

前提：本候选自测通过、WeLinkBot.exe 已在 4080 登录、Python `weitsmbot` 已主动停止（切换瞬间只允许一个客户端连同一 appid）。

建议步骤：

1. 再次 `npm test`、`npm run build`，确认构建产物是候选版本。
2. 停止 Python 现网进程（PM2 名 `weitsmbot`，入口 `python earobot.py`）。不要删代码树。
3. 用 TypeScript 进程接管生产端口（**必须**同时带上这些环境变量）：

   - `SMBOT_ALLOW_PROD_PORTS=1`（否则进程会拒绝监听 4081/4082、拒绝连 4080）
   - `SMBOT_CALLBACK_PORT=4081`
   - `SMBOT_ADMIN_PORT=4082`
   - `SMBOT_UI_PORT=3111`（管理后台；不要去抢 4080，也不要改 3100 采集器）
   - `SMBOT_CONNECT_GATEWAY=1`
   - `SMBOT_WS_URL=ws://127.0.0.1:4080`
   - `SMBOT_DATA_MODE=shared`
   - `SMBOT_SCHEDULER=1`（若需要午夜 FAQ 合并等系统任务；**共享模式下才会加载执行系统 `data/tasks.json`**，隔离模式只跑隔离 `tasks_user.json`）
   - 定时任务在后台「定时」页管理：仅管理员可创建/编辑/删除；任务内容单独一行写「收件人：工号[,工号]」→ 执行成功后逐个私聊（仅 person 账号、最多 50 个、自动去重），无该行只执行不通知。每次执行记录写入 `scheduler_runs.jsonl`（shared 在 `data/`，isolated 在 `data/smbot-dev/`），看板接口 `GET /api/admin/schedule/runs`。详见 `docs/design/scheduled-tasks-v2.md`
   - Agent 默认走 Pi（`agent_backend` 为 sdk/print/pi/未配置都映射到 Pi）：先在后台「模型配置」保存 provider 与默认模型，并保证 `node_modules/pi-permission-system` 已安装；CodeAgent 仅在显式 `SMBOT_AGENT_BACKEND=codeagent` 时启用。详见 `docs/architecture/pi-backend.md`

4. PM2 建议用独立应用名 `smbot`（见 `ecosystem.smbot.config.cjs` 的思路，**生产端口不要写进开发默认配置**）。不要用开发默认值 4181 去接现网网关。
5. 确认：4080 仍是 WeLinkBot；4081/4082/3111 是 Node；日志出现网关认证成功；在已授权群里 @ 机器人能收到引用回复。
6. 数据：

   - `watchers.json`、`tasks_user.json`、FAQ 在 `shared` 下使用现网 `data/` 文件，切换前备份 `data/` 与 `eabot_config/`。
   - 会话状态文件名是 `data/smbot_state.json`（不会覆盖 Python 的 `data/state.json`）。
   - 调度状态是 `data/smbot_scheduler_state.json`，执行记录是 `data/scheduler_runs.jsonl`（Python 回退版不写这个文件，回退前如需留档先备份）。
   - 后台只允许在 shared 模式改系统任务表 `data/tasks.json`；隔离模式返回 409 且不落盘。用户任务写入 `data/tasks_user.json`，会保留 `recipients` 字段——Python 回退版忽略该字段（仍按 `receiver` 发），不会因此报错。
   - 管理令牌仍可用 `smbot_admin.token`；不要和 Python 的 `admin_api.token` 混写。

7. CodeHub 写操作默认关闭。确认保护链无误后再考虑 `SMBOT_CODEHUB_WRITE=1`。
8. 中断检视的自动续跑：`SMBOT_RESUME=1` 且网关已认证后才考虑对外恢复，先在小范围验证。

## Python 回退

若 TypeScript 现网出现问题：

1. 停止 Node 进程（PM2 名 `smbot` 或手动启动的 `dist/smbot/index.js`），释放 4081/4082。
2. 确认 WeLinkBot.exe 仍在 4080。
3. 用原来的 `ecosystem.config.js` 启动 `weitsmbot`（`python earobot.py`）。
4. 确认 4081/4082 恢复监听，群里 @ 机器人可回复。
5. Python 读的是原 `data/state.json` 与 `data/scheduler_state.json`。若切换期间 TypeScript 改过共享的 `FAQ.md` / `watchers.json` / `tasks_user.json`，以切换前备份为准回滚这些文件。

不要删除 `earobot.py`、`eabot/`、`requirements.txt` 或 Python 测试。

## 发布

- 当前 `origin`：`https://codehub-dg-g.huawei.com/h00914276/ServiceManagerBot.git`
- 推送目标：`origin` 的 `develop`（该分支已存在，按快进推送；不要另建分支，也不要 `--force` 覆盖）
- 禁止推送 `old-origin`：`https://codehub-dg-g.huawei.com/l30026134/WeITSMbot.git`（旧仓）
- 不要提交密钥、token、活配置、`node_modules`、日志、隔离预览配置或过程截图。
- `data/FAQ_review.json` 已从版本库移除，并由 `.gitignore` 忽略，不要再入库。
- `data/duty.json`、`data/tasks.json` 仍在版本库中；日常运行改动属运行态，不要混进功能提交。
- 本节只说明目标与禁令，不表示已经推送。
