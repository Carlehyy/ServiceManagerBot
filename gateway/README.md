# gateway/

放置 WeLinkBot 网关安装包（例如 `WeLinkBot_3.0.4.0.exe`）。可执行文件不入库。

运行中的 Bot 优先使用 `eabot_config/config.json` 里的 `welinkbot_exe`（通常是已安装的运行时副本）；未配置或路径失效时，会在本目录探测 `WeLinkBot*.exe`。
