# src/ 不是本 Bot 的源码

这个目录是配置项 `source_repo` 指向的 WeITSM 工作区路径。Bot 启动时会校验该目录存在，因此保留它。

本仓库的应用代码在仓库根的 `earobot.py` 和 `eabot/` 包中，不要把 Bot 源码放到这里。

TypeScript 重写的源码在仓库的 `apps/smbot` 和 `apps/web`，不要放到这个 `src/` 目录。
