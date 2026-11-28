# 更新记录

## 1.0.0-rc.2 — 2026-11-28

第二个稳定版本（先真机验证，再决定是否发布）。

- Pi 接替 CodeAgent 成为默认 Agent 后端：未配置 / auto / sdk / print / pi 都走 Pi；CodeAgent 仅在显式 `SMBOT_AGENT_BACKEND=codeagent` 时启用。权限门失败、模型未配置、运行时异常一律拒绝该次请求，不回落 CodeAgent。
- 真实 Pi SDK：`@earendil-works/pi-coding-agent` 0.80.10 + 钉死的 `pi-permission-system` 0.8.0，仅加载受控目录里的权限扩展；工具只开放只读（read/grep/find/ls）；ask 无界面一律 deny，禁 yolo。
- 后台新增「模型配置」页与 `/api/admin/models`（需登录，密钥只写不回显、测试连接直连不走代理），保存即生成 Pi 受控目录的 models.json / settings.json；预置内网 provider（12 个模型，K=1024）。
- 修复 Node 22.20 在含中文的 Windows 路径上 `fs.cpSync` 崩溃；MR 时间范围用例不再依赖运行时刻。
- 文档：`docs/architecture/pi-backend.md`、`docs/architecture/pi-model-config.md`、`docs/releases/1.0.0-rc.2.md`。
- 修正闲聊自介：平台注入服务经理Bot 人设（优先于工作区上下文），chitchat/qa 提示词同步；不再把自己说成 WeITSM 助手。

## 1.0.0-rc.1 — 2026-11-27

稳定候选（先自测，再切换现网并发布）。

- 正式运行形态定为 TypeScript 单进程（`apps/smbot` + `apps/web`）：消息处理、管理 API、管理后台合一。
- Python 版完整保留，仅作回退，不删除。
- 已迁移并对拍：会话隔离、访问控制、意图路由、FAQ 审核、定时/监听、自动修复、日志分析、协作、MR 检视与进度汇总、保护链（默认不写 CodeHub）、续跑收集与补检命令、模块扫描、附件下载降级、完整性检查。
- 开发期默认 4181/4182/3111，数据隔离在 `data/smbot-dev/`，不连网关；`smbot_send.py` 拒绝 4081。
- 增加 `SMBOT_ALLOW_PROD_PORTS=1` 作为现网切换安全开关（默认仍拒绝占用 4081/4082 和连接 4080；永远不能监听 4080）。
- 文档改为 TypeScript 优先，并补充运行手册与发布准备说明。
