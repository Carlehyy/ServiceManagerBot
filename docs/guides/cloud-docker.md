# 云端 Docker 部署

远程 `main` 每次更新都会触发 `Deploy cloud`。GitHub 托管的 runner 构建 Linux AMD64 镜像并上传到私有 GitHub Container Registry。服务端按镜像摘要更新 `smbot-cloud` Compose 项目，健康检查涵盖后台页面、管理 API 和 Daemon 接入监听。已配对的 Daemon 还必须能通过本地控制套接字报告运行状态。

后台发布到服务器的 `127.0.0.1:3111`。Daemon 通过同一 Compose 网络主动连接 `wss://smbot:4443`，配对时校验平台公钥指纹。云端使用隔离数据目录和 outbox，WeLink 网关保持关闭。其他容器、代理服务与系统服务由各自的部署维护。

## 首次配置

1. 在部署操作机生成一把仅用于该项目的 Ed25519 SSH 密钥。通过已验证的连接取得云服务器的 SSH 主机公钥，保存为标准 `known_hosts` 行。
2. 在 Linux AMD64 主机安装 Docker 与 Compose，并确认 3111 空闲。将 `deploy/cloud/` 和 `eabot_config/smbot.config.example.json` 按仓库路径复制到一个临时目录。以 root 在该目录运行安装器，通过标准输入传模型密钥，例如在交互终端先用 `read -rs MODEL_KEY` 读取。

   ```sh
   printf '%s\n' "$MODEL_KEY" | bash deploy/cloud/install.sh \
     ghcr.io/owner/repository /path/to/deploy-key.pub https://api.minimaxi.com/v1 MiniMax-M4
   unset MODEL_KEY
   ```

3. 在仓库 Actions 设置添加变量 `SMBOT_DEPLOY_HOST`，以及两个 Secrets `SMBOT_DEPLOY_SSH_KEY` 和 `SMBOT_DEPLOY_KNOWN_HOSTS`。前者是专用私钥，后者是已验证的 SSH 主机公钥记录。保留 GHCR 包的私有可见性，并授予本仓库的 Actions 包访问权限。
4. 推送远程 `main`，或在 GitHub 的 Actions 页面对 `main` 手动运行 `Deploy cloud`。`smbot-deploy` 账号的 SSH 密钥只可触发固定的发布命令。服务器用当次 Actions 的 GitHub 令牌拉取镜像，部署结束会清除临时的 Docker 登录配置。

## 登录、配对与验收

通过带转发的 SSH 连接访问平台。在本地 3111 已占用时，将下面的 `13111` 换成其他空闲端口。

```sh
ssh -N -L 127.0.0.1:13111:127.0.0.1:3111 <authorized-user>@<server>
```

打开 `http://127.0.0.1:13111`。初始化时的 `admin` 随机密码保存于服务器 `/opt/servicemanagerbot/secrets/admin-password`，修改密码后以平台账号中的密码为准。

1. 用管理员创建普通成员账号，用成员完成首次改密，打开「助手管理」，在「我的电脑」添加一台 Linux 电脑。记下配对码和安装命令里的平台公钥指纹。
2. 在服务器的 `/opt/servicemanagerbot` 下，用当前发布镜像在 Daemon 容器内完成配对。配对码和指纹通过受控终端提供，验收日志仅记录结果。

   ```sh
   export SMBOT_IMAGE=$(cat deployed-image)
   docker compose -p smbot-cloud exec daemon node /app/apps/smbot-daemon/release/smbot-daemon.cjs install \
     --server wss://smbot:4443 --pair "$PAIR_CODE" --pin "$PLATFORM_PIN" --no-autostart --yes
   ```

3. 回到后台，确认电脑在线且环境检测列出 DeepSeek。添加助手并将工作目录设为 `/work`、模型留空以采用 Harness 的默认模型，执行「测试连接」后启用。
4. 打开「数字员工」，选择助手，发送一条合成消息并确认收到模型回复。刷新页面确认会话和回复可重新打开。每次更换模型后重复这条旅程。

## 更新与恢复

- DeepSeek Harness 从 `state/agent/.dsh/cordis.patch.yml` 加载 MiniMax 的 OpenAI Chat Completions 接入地址和模型目录。`model.env` 指定默认模型，`secrets/minimax-api-key` 保存模型密钥。更新时同步修改目录与默认模型，用当前 `deployed-image` 对 `daemon` 执行 `docker compose -p smbot-cloud up -d --force-recreate daemon`。
- 配对身份、SQLite、日志和工作区分别保存在 `state/` 的子目录下。提示词和模板位于 Compose 的同名卷。升级前保护配置、密钥和运行数据的备份，数据库格式变更时按对应发布说明检查回退兼容性。
- 若候选容器启动检查失败，脚本会重新用上一版健康镜像启动同一个 Compose 项目。若首次部署失败，脚本会停止候选容器，便于检查日志后重试。`deployed-image` 记录最近通过检查的镜像。发布脚本和 Compose 定义由服务器管理员管理，仓库里的这两个文件有变更时，先在服务器上同步相应文件，再运行 Actions。
