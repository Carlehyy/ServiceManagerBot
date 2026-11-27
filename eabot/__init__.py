"""服务经理Bot 应用包。

按职责划分，入口仍是仓库根目录的 earobot.py（保持 PM2 / 启动命令不变）。

核心：
- config / paths / runtime / state / live_config / errors / validators
- template / prompts：外置模板与 prompt 加载

通信与运行：
- wsbot / gateway / messaging / callback_server / ws_sender / sender
- agent_client / agent_io：CodeAgent 调用
- scheduler / schedule_user / scheduler_tasks / watcher：定时任务与群监听

业务：
- intent/：意图分类与 Handler
- mr_review/：MR 检视
- behavior / session / duty / modules / logsink
"""
