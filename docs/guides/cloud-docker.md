# 云端 Docker 部署

远程 `main` 每次更新都会触发 `Deploy cloud`。GitHub 托管的 runner 构建 Linux AMD64 镜像并上传到私有 GitHub Container Registry。服务端按镜像摘要更新 `smbot-cloud` Compose 项目，健康检查涵盖后台页面、管理 API 和 Daemon 接入监听。已配对的 Daemon 还必须能通过本地控制套接字报告运行状态。

云端部署作业限时 60 分钟。工作流核对 Dockerfile、依赖、入口与健康检查脚本、提示词、模板和配置样例的 Git 摘要。仅在全部匹配时使用固定为已验证镜像摘要的 `cloud-patch`，重新构建应用与安装包；输入改变时自动恢复完整构建。更新复用基线前要从成功发布日志核实健康镜像摘要，并对比该提交的运行输入。

构建后，Actions 先在无外网、只读根文件系统的临时容器里用合成数据启动同一镜像，核对 HTTP 健康接口、页面与 Daemon 监听。主机切换遇到 Compose 等待依赖超时，且日志确认已回滚、平台与 Daemon 均恢复健康时，等待 30 秒，再核对主分支，重试同一镜像摘要一次。回滚失败、其他错误或二次超时直接终止。

后台发布到服务器的 `127.0.0.1:3111`。Daemon 通过同一 Compose 网络主动连接 `wss://smbot:4443`，配对时校验平台公钥指纹。云端使用隔离数据目录和 outbox，消息网关保持关闭。其他容器、代理服务与系统服务由各自的部署维护。

## 首次配置

1. 在部署操作机生成一把仅用于该项目的 Ed25519 SSH 密钥。通过已验证的连接取得云服务器的 SSH 主机公钥，保存为标准 `known_hosts` 行。
2. 在 Linux AMD64 主机安装 Docker、Compose、Buildx、systemd 和 flock，并确认 3111 空闲。将 `deploy/cloud/` 和 `eabot_config/smbot.config.example.json` 按仓库路径复制到一个临时目录。以 root 在该目录运行安装器，通过标准输入传模型密钥，例如在交互终端先用 `read -rs MODEL_KEY` 读取。

   ```sh
   printf '%s\n' "$MODEL_KEY" | bash deploy/cloud/install.sh \
     ghcr.io/owner/repository /path/to/deploy-key.pub https://api.minimaxi.com/v1 MiniMax-M4
   unset MODEL_KEY
   ```

3. 在仓库 Actions 设置添加变量 `SMBOT_DEPLOY_HOST`，以及两个 Secrets `SMBOT_DEPLOY_SSH_KEY` 和 `SMBOT_DEPLOY_KNOWN_HOSTS`。前者是专用私钥，后者是已验证的 SSH 主机公钥记录。保留 GHCR 包的私有可见性，并授予本仓库的 Actions 包访问权限。
4. 在 Actions Secrets 添加独立的 `SMBOT_ISLAND_SIGNING_KEY`，内容为[灵动岛发布私钥](runbook.md#灵动岛桌面客户端)的完整 PEM。Actions 使用 BuildKit 临时挂载它，构建四个平台的签名包。构建号取 main 历史中涉及 `apps/island/` 的提交数，保留完整历史。只有后台变化时客户端无需下载运行时。不要使用 SSH 部署密钥签发客户端。
5. 推送远程 `main`，或在 GitHub 的 Actions 页面对 `main` 手动运行 `Deploy cloud`。`smbot-deploy` 账号的 SSH 密钥只可触发固定的发布命令。服务器用当次 Actions 的 GitHub 令牌拉取镜像，部署结束会清除临时的 Docker 登录配置。

## 独立 HTTPS 入口

宿主机 Caddy 可以独立运行，使用自己的 Compose 项目和持久证书卷，按域名转发到宿主机回环端口。应用镜像更新沿用原入口，无须重新签发证书。只在该入口实际由宿主机管理且后台端口仅发布到回环时启用下述配置。

**手机流量访问。** 给同一平台实例设置可从公网解析的域名和受信任的证书，将该域名根路径下的页面、静态资源与 API 一并转到后台 UI。保留原始 Host，代理设置 X-Forwarded-Proto 为 https，放行流式响应。直接从该域名打开平台即可生成二维码。电脑另用内网入口时，在 Compose 项目的 `.env` 设置 [SMBOT_MOBILE_ORIGIN](configuration.md#手机访问)，确认部署中的 `smbot.environment` 已包含仓库模板里的同名映射，再按发布流程重建应用。仅改环境变量不会设置 DNS 或代理。

验收时关闭手机 Wi-Fi，扫码确认域名并登录，查看电脑上的同一对话，发送一条消息后刷新核对。再次扫码应重新出现账号密码表单。若扫码返回 404，核对代理是否将 `/mobile-login` 转发至同一后台 UI。

在 knowledge/platform.env 设置 SMBOT_WEKNORA_HTTPS_PROXY_IP 为应用实际看到的宿主机网桥网关地址，SMBOT_WEKNORA_HTTPS_PROXY_ORIGIN 为完整的公网 HTTPS 来源。若设置了 SMBOT_WEKNORA_UI_ORIGIN，还需保证固定来源与新入口一致。网络重建后重新核对网关地址。验证登录、知识库读取和检索，确认跨站请求被拒绝。回退时移除两项代理配置并重建应用，确认旧入口可用后停止独立代理。

### 通过网站 443 接入成员电脑

从 Daemon 0.7.0 起，后台可让所有成员通过现有域名下载并接入。云端工作流在 Windows runner 上构建并运行 EXE 校验版本，把 EXE 和发布说明与同一提交生成的 macOS/Linux 包一起放进应用镜像。原有容器节点继续直连 `wss://smbot:4443`，无需公开该端口。

- 代理应将 `/api/daemon/ws` 的 WebSocket 升级转发到与后台相同的 UI 端口，保留 Host、Authorization 和 X-Smbot-OS，设置 X-Forwarded-Proto 为 https，在 X-Forwarded-For 末尾写入实际来源。不要记录握手凭据。网站域名需有受信任的 TLS 证书。
- 0.33.0 起，同源 `POST /api/daemon/poll` 支持 WebSocket 升级受阻时的配对和双向长轮询。沿用上述来源校验，保留 Content-Length、Content-Type、`X-Smbot-Phase`、`X-Smbot-Seq`、`X-Smbot-Session` 和响应的 `X-Smbot-Close`。允许空请求体及最大 4 MiB 的 NDJSON，代理读取超时应大于 15 秒。禁用缓存、自动重投和跳转，日志排除凭据和连接标识。
- 同一域名还需转发空请求体的 `POST /api/daemon/update`，沿用上述来源校验和请求头，并保留 `X-Smbot-Phase`、`X-Smbot-Version`、`X-Smbot-Transfer`、`X-Smbot-Received`。该路径只用节点令牌，禁用缓存、重定向和响应改写，原样返回二进制包和 Content-Length。
- 默认复用上文的 HTTPS 代理 IP 和来源配置。也可成对设置 `SMBOT_DAEMON_HTTPS_PROXY_IP` 与 `SMBOT_DAEMON_HTTPS_PROXY_ORIGIN`。任一专用变量存在就只认专用配置，无效时关闭代理接入。两者均显式留空可单独关闭公网 Daemon。网络重建后核对代理直连地址。
- 用普通成员生成安装命令，检查 HTTPS 下载和 WSS 地址同域、带 `--public-tls`，在新电脑执行，再验证上线、重连、环境检测和对话。若代理返回 502，检查转发头与 UI 入口。已有配对状态不迁移。回滚到旧镜像会中止公网接入，恢复支持该模式的版本后节点可用原令牌重连。

## 超级助理

云端使用隔离数据模式。现有和新增普通成员都可直接进入「超级助理 → 工作文件 → 个人目录」。默认存储位于已有持久卷的 `/app/data/assistant-workspaces/isolated/`，与 `/app/eabot_config/` 下的账号、目录绑定和同一时点的个人会话一起备份。保持同一卷单实例写入。验收时创建合成文件，刷新后重新下载并核对内容。普通成员打开左下角账户菜单，点「远程控制」下方的「超级助理」，选择自己已启用的对话模型并保存。点击账户上方的助理名称或双击小猫，输入一条合成问题，确认有回复并在刷新后保留。再指定自己可用的在线助手执行一条无副作用的文本任务，核对执行者与共享标志。委派只发送本条输入，目标助手在原有授权范围内执行。发送按钮左侧圆环显示下一轮上下文估算。

运行镜像未包含独立脚本沙箱，因此不会向模型注册脚本工具。支持对话、上传文本供模型阅读及不带附件的委派。启用工具调用的对话模型可用 `deliver_file` 交付和修订个人文档，无需脚本沙箱。超级助理支持[图片与文档选页](personal-assistant-preview.md#附件与执行过程)。服务端用独立进程将选中的 PDF 或 Office 预览页转为图像，运行镜像需保留 pdfjs-dist 的原生画布依赖。验收时用无文字层的双页 PDF 只选第二页，核对首次回答、追问与原页定位。备份和恢复个人空间时一并保留历史分段、`artifacts/`、`attachments/`、`sources/`、`report-inputs/` 目录与密钥。不要为运行脚本给应用容器增加宿主权限。成员会话工作区仍仅本人可进入。[平台运行](operations.md)启用后，保留管理员可单独查阅符合范围的 AI 案例。

云端发布在 Windows 作业中运行 `node scripts/operations-regression.mjs`，按测试名开头的建议编号核对专项用例。镜像构建中的 `scripts/operations-release.mjs` 只接受与当前检出提交一致、仍有有效修复标记的通过记录。失败会阻止发布。标记和撤销方式见[交付后自动观察](operations.md#交付后自动观察)。

可直接在「平台运行 → 分析设置」选择云端[生成服务](knowledge.md#生成服务与备用模型)已有的 MiniMax 或智谱模型，也可选择热点话题已保存的智谱模型。要验证自动运行，保存「自动」和跨案例选项后等待定时任务，核对最近综合成功时间、完成次数和有效的 AI 建议。该方式无需修改 Compose 或环境文件，默认仅发送固定分类和状态。选择脱敏语义后按[平台运行](operations.md)约定发送脱敏材料，单独启用脱敏组分析后才发送跨案例摘要。若要另接能分析对话内容的私有模型，在实际生效的后台 Compose 中按仓库模板映射 `SMBOT_OPERATIONS*`，在服务端受保护的环境配置中填写[运行分析参数](configuration.md#平台运行)。构建镜像前，Actions 通过 `scripts/operations-release.mjs` 读取修复和撤销标记，供运行实例自动关联建议。现有安装通过 Actions 更新镜像，不会自动重写主机上的 Compose 和环境文件。重建后在「平台运行 → 分析设置」核对模型、调用上限与最近成功时间。

### Hindsight 个人记忆

云端仍使用隔离数据模式。成员进入超级助理设置，添加一条带适用词的合成记忆，打开「Hindsight 检索」并保存。同步完成后用另一个会话核对召回，换项目或明确忽略偏好应跳过检索。设置里的学习效果分别统计命中、调整顺序和降级。只有本人开启的记忆进入索引。关闭开关会异步清空索引，平台上的原始记忆仍保留。索引与本地记忆的管理边界见[配置指南](configuration.md#hindsight)。

云端部署目录的 `hindsight/` 保存专用镜像构建文件、Compose 服务片段和仅服务端可读的环境文件。主 Compose 在原有覆盖文件后包含 `hindsight/services.yaml` 和 `hindsight/platform.yaml`。只给 smbot 注入平台侧环境文件，API 和数据库分别使用独立环境文件。升级主机上的 Compose 时保留这两个引用。服务使用独立 PostgreSQL 卷、中文向量进程和启用 Bearer 认证的 Hindsight API。三个进程只监听 edge 网络命名空间的回环地址，不发布端口。向量进程只读挂载现有模型文件。索引使用 chunks，关闭生成式提取和 MCP。数据库存有可读的偏好文本，备份按个人数据保护。

更新前确认本机已有这三份服务镜像，Actions 只拉取平台镜像。核对 `hindsight-api`、`hindsight-db` 和 `hindsight-embed` 健康状态，分别验证匿名请求被拒、两库同名文档互不覆盖、停用后索引清理。应用侧回退时，先去掉 `hindsight/platform.yaml` 的引用，使用当前健康镜像仅重建 smbot，保留数据卷和原有其他服务。若要彻底停用，先让已开启的成员关闭检索并确认索引清空，断开服务本身不会删除存量索引。

## 登录、配对与验收

已启用公网入口的实例可通过 `http://<公网 IPv4>:8311` 访问。也可以通过带转发的 SSH 连接访问服务器上的 `127.0.0.1:3111`。

```sh
ssh -N -L 127.0.0.1:13111:127.0.0.1:3111 <authorized-user>@<server>
```

打开 `http://127.0.0.1:13111`。初始化时的 `admin` 随机密码保存于服务器 `/opt/servicemanagerbot/secrets/admin-password`，修改密码后以平台账号中的密码为准。

1. 用管理员创建普通成员账号，用成员完成首次改密，打开「助手管理」，在「我的电脑」添加一台 Linux 电脑。以下容器内直连步骤仅在未启用网站代理接入时使用，记下配对码和直连安装命令里的平台公钥指纹。
2. 在服务器的 `/opt/servicemanagerbot` 下，用当前发布镜像在 Daemon 容器内完成配对。配对码和指纹通过受控终端提供，验收日志仅记录结果。

   ```sh
   export SMBOT_IMAGE=$(cat deployed-image)
   docker compose -p smbot-cloud exec daemon node /app/apps/smbot-daemon/release/smbot-daemon.cjs install \
     --server wss://smbot:4443 --pair "$PAIR_CODE" --pin "$PLATFORM_PIN" --no-autostart --yes
   ```

3. 回到后台，确认电脑在线且环境检测列出 DeepSeek。添加助手并将工作目录设为 `/work`、使用 Harness 的默认模型，执行「测试连接」后启用。
4. 打开「数字员工」，选择助手，发送一条合成消息并确认收到模型回复。刷新页面确认会话和回复可重新打开。要更换默认模型，在「助手管理」打开「配置」，从助手报告的列表中选择模型并保存。切换电脑或 Agent 后先保存，再重新打开配置。每次更换模型后重复这条旅程。

## 首屏加载排查

用新的浏览器会话打开 `/integrations`，在开发者工具的网络面板记录登录框出现前 HTML 的首字节时间、入口脚本与样式的传输大小和下载时间，再保留缓存刷新一次。若首次下载耗时长而刷新很快，先检查静态资源的传输与缓存。若资源已到齐仍在等待，检查 `/api/auth/me` 等请求的耗时。

构建时预先生成 Brotli 和 gzip 文件。支持 Brotli 的 HTTPS 浏览器应收到 `Content-Encoding: br`，只支持 gzip 的客户端仍可使用 gzip。反向代理应保留内容协商和响应头。带内容哈希的资源（脚本、样式、图片、视频、字体和白板字体）可长期缓存，入口 HTML 与按原名拷贝的 `public/` 文件要重新验证。

接口返回的 JSON 与文本也按客户端的 `Accept-Encoding` 压成 Brotli 或 gzip，网络面板里大接口的传输大小应远小于原始大小。只压 1 KB 以上、已缓冲的 JSON 与文本：二进制下载、流式响应、事件流、分片响应和已预压缩的内容原样发送。

在网络面板检查首屏加载顺序：

- 入口 HTML 与主脚本并行请求登录状态 `GET /api/auth/me` 和公开团队名称 `GET /api/auth/team-name`。App 接管已发出的请求。宣传页 `/home` 两者都不发，手机扫码页 `/mobile-login` 只读团队名称。
- 新会话停留在登录页时，浏览器无需下载工作区脚本。开始输入账号或密码后，预取当前地址对应的页面和侧栏。手机扫码页、灵动岛、省流量模式和浏览器报告的 2G 网络跳过这一步。已有会话直接加载角色允许的落点。
- 鼠标悬停或键盘聚焦侧栏入口时预取目标页面。预取失败不提示，也不触发整页刷新。实际进入页面时，过期资源仍可触发一次刷新。
- 同一页面的预取与首次切换共用一次下载，模块就绪后即可替换骨架。开放社区进入撰写或编辑时加载编辑器，助手管理有趋势图需要显示时才加载图表，聊天表格的筛选和排序在放大时加载。
- 悬停或聚焦超级助理入口只预取代码，省流量和 2G 网络跳过预取。打开时并行请求工作区与聊天代码，首次 `open` 带 `includeRecent: true`，最多返回 40 条当前工作区的对话摘要。搜索和归档沿用 `conversations` 分页。切换会话时不重复附带列表。
- 数字员工在名册确认选中会话后立即请求最近 100 条消息。切换到已完成且没有新回复的会话时，只需一次交付物查询。新回复、状态变化、手动重试仍会刷新。切换账号或会话不复用旧快照。
- 登录页只带入口使用的图标。工作区跨页面复用的其余图标合入 `workspace-icons`，避免在高延迟网络上逐个请求。
- 运营看板的指标和图表可在下方广告表格就绪前使用，连接详情和编辑表单首次打开时加载。数字员工名册不依赖助手配置、快捷内容设置和富文本渲染。打开有回复的会话后，格式化完成前先显示纯文本。

## 可选的公网 HTTP 入口

Caddy 与后台共用网络命名空间，代理到 `127.0.0.1:3111`。后台可以识别代理转发的访客 IP，继续按访客做登录限流。公网只发布配置的 IPv4 和端口，默认 `8311`。HTTP 会明文传输登录和会话信息。

1. 确认公网 IP 已分配给服务器且目标端口空闲。将仓库的 `deploy/cloud/public/` 复制到服务器 `/opt/servicemanagerbot/public/`，并在该目录创建 `public.env`。设置 `SMBOT_PUBLIC_IP`，如需定制端口则设置 `SMBOT_PUBLIC_PORT`。代理容器需要能读取 `Caddyfile`。
2. 在服务器部署目录保留当前的 `compose.yaml` 为 `compose.backend.yaml`，然后把 `public/entry.yaml` 安装为新的 `compose.yaml`。使用 `deployed-image` 设置 `SMBOT_IMAGE`，核对 Compose 展开配置后执行 `docker compose -p smbot-cloud up -d --wait`。此后 Actions 继续使用同一个入口配置发布。
3. 从另一台机器打开公网地址，验证登录、数字员工回复和刷新后的会话。要撤下公网入口，先用当前配置停止本项目的 `smbot` 和 `edge`，再把 `compose.backend.yaml` 安装回 `compose.yaml`，执行 `docker compose -p smbot-cloud up -d --remove-orphans --wait`。

## 更新与恢复

- 超级助理的新附件和选页信息使用可选字段，旧空间可直接读取。上传后，老版本严格校验器不认识这些字段。如需回退，保留当前空间和历史分段的兼容读取代码，或停写并另存最新数据后成组恢复升级前的空间、历史分段、文件与密钥。

- 升级团队私聊摘要前备份超级助理个人工作空间与团队沟通数据库。聊天库自动新增摘要表、回复草稿表、拟稿重试表与清理触发器，旧聊天记录不变。重试表记录原消息编号、模型标识、版本和尝试状态，不复制正文。升级时为旧表补充手动重试次数和 HTTP 状态码两列，已读后保留失败入口。旧记录只显示原来保存的原因。旧版不会执行待重试任务，回退前若要清除待处理任务，可先关闭「自动拟回复」。旧版助理严格校验工作空间字段，回退到仅支持摘要的版本前用新版关闭已启用成员的「自动拟回复」。回退到更早版本前关闭「自动概括新私聊」并处理待发送预览，或停写后恢复对应的工作空间备份。已实际发出的私聊保留在团队沟通中。

- 优秀实践 v1 至 v4 首次升级至 v5 前自动生成 `smbot_community.db.pre-v5-*/backup.db`。回退须停写、保留新数据，再将快照与对应媒体目录、旧程序一同恢复，见[运行手册](runbook.md#优秀实践数据升级与回退)。

- 轻量应用 v1、v2 首次升级到 v3 前自动生成 `smbot_shared_apps.db.pre-v3-*/backup.db`。仅回退镜像无法恢复旧库。若要回退到不支持 v3 的版本，先停止应用，另存当前数据库及其 WAL、SHM 文件，移开原文件，再将本次升级前的完整快照复制为 `smbot_shared_apps.db`，保留原属主和权限，最后启动旧镜像。升级后的写入需另行处理。

- DeepSeek Harness 从 `state/agent/.dsh/cordis.patch.yml` 加载 MiniMax 的 OpenAI Chat Completions 接入地址和模型目录。`model.env` 指定默认模型，`secrets/minimax-api-key` 保存模型密钥。更新时同步修改目录与默认模型，用当前 `deployed-image` 对 `daemon` 执行 `docker compose -p smbot-cloud up -d --force-recreate daemon`。
- 配对身份、SQLite、日志和工作区分别保存在 `state/` 的子目录下。提示词和模板位于 Compose 的同名卷。升级前保护配置、密钥和运行数据的备份，数据库格式变更时按对应发布说明检查回退兼容性。
- 若候选容器启动检查失败，脚本会重新用上一版健康镜像启动同一个 Compose 项目。若首次部署失败，脚本会停止候选容器，便于检查日志后重试。`deployed-image` 记录最近通过检查的镜像。发布脚本和 Compose 定义由服务器管理员管理，仓库里的这两个文件有变更时，先在服务器上同步相应文件，再运行 Actions。

## 使用 DeepSeek 官方模型

从安装器默认的 MiniMax 配置切换时，在部署目录备份 `model.env`、`state/agent/.dsh/cordis.patch.yml`、`state/agent/.dsh/acp-standalone-model.json` 和已有的凭据存储。先确认没有执行中或等待输入的任务。通过容器内 `dsh-acp login --provider deepseek-official` 交互录入密钥，凭据文件保存在挂载的 DSH_HOME 下，属主为运行用户，权限为 600。不要把密钥写入模型列表或 Docker 构建参数。

将旧的单提供商补丁和缓存选择移到受保护的备份目录。Harness 0.4.44 官方路由使用 Anthropic 协议，`model.env` 采用以下非敏感配置。

```dotenv
DSH_PROVIDER=deepseek-official
DSH_MODEL=deepseek-flash
DSH_ACP_MODELS=deepseek-flash,deepseek-v4-pro
DEEPSEEK_BASE_URL=https://api.deepseek.com/anthropic
```

保持原 Compose 项目名和当前镜像，仅重建 daemon 服务并等待健康检查。原安装器入口仍依赖旧 MiniMax 密钥挂载，保留它以便回滚。使用成员账号在新会话验证默认模型与手动切换。指定过旧模型的会话需改选「助手默认」。如需回退，恢复备份的提供商补丁、缓存选择和环境文件，再用同一个镜像重建 daemon。

### 电脑在线但原会话提示模型不可用

使用安装器的 MiniMax 配置时，确认运行的 Daemon 已更新至 0.25.1 或后续包含该修复的版本。旧版生成隔离运行配置时会遗漏安装器写入的提供商。核对模型目录和默认模型一致，更新后台和 Daemon，在原会话刷新模型。若原模型仍未列出，选择可用模型或点「恢复助手默认」，再手动重试。只有一个模型时，适配器可能不返回模型选择列表。用合成提问验证实际回复，连接测试不检查额度。

## 多模型与知识治理

Linux 上使用安装器生成的单一 MiniMax 配置时，先用该账号逐个验证文本请求。备份部署目录中的 model.env 和 state/agent/.dsh/cordis.patch.yml，再运行 `bash deploy/cloud/models.sh 默认模型 其他模型…`，第一个参数须与当前默认值一致。脚本同步生成提供商配置与 DSH_ACP_MODELS，重建 Daemon 后生效。多台电脑各自维护独立的主目录和工作目录。回退时恢复两份文件并重建对应容器。

独立知识服务部署在同一主机的 knowledge 子目录，配置模板见 deploy/cloud/knowledge。先建立 smbot-cloud_default 网络，再在子目录运行以下步骤。

1. 将 Xenova/bge-small-zh-v1.5 的 onnx/model_quantized.onnx 和 tokenizer.json 存为 model.onnx 与 tokenizer.json。用 compose 中的 docreader 镜像运行 pip install --no-deps --target /model/lib tokenizers==0.21.4，将当前目录挂到 /model。模型与分词器 SHA256 分别为 `15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc`、`48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26`。
2. 在仅部署账号可读的 .env 中分别生成 DB_PASSWORD、REDIS_PASSWORD、JWT_SECRET、GRPC_AUTH_TOKEN 和 SYSTEM_SIGNING_KEY、SYSTEM_AES_KEY。运行 `docker compose up -d`，首次部署仅从内部网络创建一个平台专属工作区，然后设置 DISABLE_REGISTRATION=true 并重建 knowledge 服务。配置 OpenAI 兼容的 Embedding 模型 bge-small-zh-v1.5，地址为 `http://embed:8081/v1`，维度与截断长度均为 512。
3. 在上游配置生成模型。将具备 retrieve、ingest、manage_kbs 的工作区密钥、向量和生成模型 ID 写入受保护的 platform.env，分别设 SMBOT_WEKNORA_API_KEY、SMBOT_WEKNORA_EMBEDDING_MODEL_ID、SMBOT_WEKNORA_SUMMARY_MODEL_ID。旧双工作区实例保留原有变量和绑定，只补个人库的生成模型 ID。设置 SMBOT_WEKNORA_BASE_URL=http://127.0.0.1:18080。不要提交这些文件。
4. 在公网入口的 Compose include 路径列表末尾追加 knowledge/platform.yaml，项目目录沿用部署根目录。代理只监听 edge 网络命名空间的回环地址。更新平台后用普通成员上传、刷新和检索文档。回退时移除该覆盖文件并重新创建平台，单独停止知识栈，保留其数据库、缓存和文件卷。

## 主机空间维护

部署脚本在 Compose 健康检查通过后，用 `healthy-image-pair` 记录当前和上一次不同的健康镜像摘要。重复部署沿用原记录。缺少可验证的回滚版本时跳过清理。只删除本机指定 SMBot 仓库中无标签、无容器引用的旧摘要，保留停止的容器引用的镜像。清理失败会在 Actions 日志告警，不触发回滚。可运行 `bash scripts/test-cloud-retention.sh` 验证这些规则。

每周日北京时间 04:15，systemd 定时器在部署锁下清理主机共享的 default 构建器中至少 168 小时未使用的可回收缓存。关机错过时开机补跑。其他项目可能需要重新构建缓存。任务不清理容器、数据卷、业务目录或远端镜像。

首次安装自动启用定时器。已有主机需单独更新宿主机文件，推送 main 不会替换这些文件。在主机上以 root 从仓库根目录执行以下命令。

```sh
flock -w 120 /opt/servicemanagerbot/deploy.lock install -m 0755 deploy/cloud/deploy.sh /usr/local/sbin/smbot-cloud-deploy
install -m 0644 deploy/cloud/smbot-build-cache.service deploy/cloud/smbot-build-cache.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now smbot-build-cache.timer
systemctl list-timers smbot-build-cache.timer
journalctl -u smbot-build-cache.service -n 20
```
