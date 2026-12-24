# 我的插件 · GitHub、在线调试和调用记录

普通成员在「外部集成 → 我的插件」管理自己的安装。管理员没有代装、代查或共享入口。两个人上传同一 ZIP 会创建两个独立安装。部署方只登记服务策略和账号映射，不提供通用令牌。

## 第一次使用

1. 上传 [GitHub 示例 ZIP](../../examples/personal-plugins/github-personal.zip)，检查[清单](../../examples/personal-plugins/github-personal/plugin.json)和[技能](../../examples/personal-plugins/github-personal/SKILL.md)，点击「安装」。新安装默认停用，预选查询工具。
2. 看到“目标不可用”时，先由部署方登记下文的身份和私库范围。已登记的成员可以选择自己的默认私库。每页默认 5 条，最多 10 条。不要向聊天或工单发送令牌。
3. 在 GitHub 创建[细粒度个人令牌](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)。仅选择自己拥有且被批准的私库，按需开通 Metadata 读取、Issues 读取或写入、Pull requests 读取。将令牌填入本人的管理窗口。接口仅返回是否已设置。
4. 勾选工具，保存配置、检查连接、启用。连接检查只验证本人身份和默认仓库，不试写。写入还要同时满足部署方允许写、仓库允许写、成员勾选、当前授权有效和 GitHub 接受请求。
5. 选择「调试」后按表单填业务参数。已检查但停用的安装只能本地预览。查询在点击「执行查询」后发出，无需模型。写入先预览，逐项核对仓库、编号和原文，确认执行后会真实写入。修改、取消、关闭或超过 10 分钟需重新预览。若显示“结果待核实”，先去仓库核对，避免重复提交。
6. 在超级助理选择「@ 插件」或输入 @ 后点选。选择只对本轮生效，附件轮次不加载插件。未点选时，助理根据业务名称和上下文选择工具。正文属于不可信的外部数据。写入以系统确认控件和平台回执为准。仅起草、只读或停用不能执行写入。

| 工具 | 建议测试语句 |
| --- | --- |
| list_repositories | 列出我授权的 GitHub 私库 |
| list_issues | 列出 GitHub 未关闭的 Issue，排除 PR |
| get_issue | 打开 GitHub Issue #1，告诉我标题和状态 |
| list_pull_requests | 最近有哪些未合并的 PR |
| create_issue | 在 GitHub 创建 Issue，标题是「查询异常」，正文是「仅测试个人隔离」 |
| add_issue_comment | 给 Issue #1 添加评论，原文是「已完成回归」 |

## 个人记录

「我的插件 → 调用记录」可按安装、来源、工具、状态、时间、调用号查询。每页 20 条。管理弹窗进入时默认筛选当前安装。调试结果只在当前窗口显示，不加入聊天记录。个人调用摘要保存安装和工具标识、来源、时间、耗时、状态、参数名、条数及本人对话引用，不保存原始请求、返回正文、URL、上游账号或凭据。实际助理回答、写入预览和回执仍属于用户自己的对话内容，按对话生命周期管理。

- 已结束摘要保留最近 7 天，最多 300 条，每人文档不超过 1 MiB。读写时回收，运行期间也会清理已访问成员的过期摘要。清空针对所选安装或全部安装，忽略其他筛选项。删除对话后移除关联。卸载移除该安装的摘要和授权。
- 确认执行标记单独存储。清空记录、断线、进程重启不能再次执行已接受的确认。出现超时或不完整回执时不自动重试。停用和撤权不能撤回上游已执行的操作。
- Skill 本身不产生业务调用。个人 MCP 和 HTTP 工具提供调用摘要。内置小鲁班沿用原有凭据、审计和防重机制。

## 部署方配置

云端 Docker 镜像允许安装 v2 清单。容器内的策略路径为 `/app/eabot_config/personal-http-targets.json`，对应云端挂载的 `state/config/personal-http-targets.json`。镜像不带身份目录。独立进程需显式设置 `SMBOT_PLUGIN_HTTP_ENABLED=1` 和 `SMBOT_PLUGIN_HTTP_TARGETS_FILE`。缺少策略或解析失败时拒绝出站。仅受信部署方可以修改文件，不能允许成员工作空间、插件或委派助手写入该目录。

以[无密钥策略示例](../../examples/personal-plugins/github-targets.example.json)为模板，在受保护的配置目录合并 `targets.github`。保留其他目标。用经过核验的平台用户名、原始账号创建时间、GitHub 数字用户 ID 和登录名替换示例值。每个仓库使用 GitHub 实际名称和数字 ID。重复主体、重复仓库、组织仓库、非本人私库、改名、转移或同名重建均不放行。只使用 `https://api.github.com`，身份与仓库元数据在请求前重新核验，评论提交前还会核对 Issue 编号和类型。检查和操作之间仍有上游状态变化的时间窗口。

- 默认 `identity.allowWrites=false`，每个仓库的 `write` 也默认关闭。只有指定测试仓库通过只读验证并获得写入授权后，才同时启用两项。
- `identity.allowIssueBody` 默认关闭。明确开启后，详情调试或助理明确请求正文时才可返回不超过 4096 字符的正文。协议原始响应上限 256 KiB，投影上限 16 KiB。查询仅处理一页，PR 从 Issue 列表中移除，空页仍可能有下一页。
- 受信目录的变更使相应账号的旧授权失效。变更仓库或令牌后重新配置、检查和启用。紧急停用可移除 GitHub 目标，或在容器环境中覆盖 `SMBOT_PLUGIN_HTTP_ENABLED=0` 后重启。分别设置 `SMBOT_PLUGIN_DEBUG`、`SMBOT_PLUGIN_HISTORY`、`SMBOT_PLUGIN_CARDS` 为 0 可关闭调试、记录查看、助理卡片和点选入口。
- 加密安装、调用摘要和防重文档位于隔离数据目录的 `personal-plugins`、`personal-plugins-calls`、`personal-plugins-claims`。各自的主密钥和文档一起备份。Windows 使用 DPAPI，Linux 依赖宿主目录权限和密钥文件权限。平台权限不能替代主机访问控制。旧通用审计文件由部署方单独管控，不自动删除。
- 旧助理使用严格文档结构。应用回退前备份个人空间、安装及记录和各自密钥，优先关闭入口或目标。旧版读取器可能拒绝带 `owner` 的空间，禁止直接删除所有者字段、重置防重文件或把历史私有审计重新暴露给管理员。

## 本机离线复查

在仓库根目录运行。需要 OpenSSL 3。临时服务仅监听动态回环端口，不需要真实 GitHub 账号或模型密钥。

```sh
npm run plugin:validate -- examples/personal-plugins/github-personal.zip
npm run plugin:preview -- examples/personal-plugins/github-personal.zip
npx vitest run apps/smbot/tests/github-plugins.test.ts apps/smbot/tests/plugin-privacy.test.ts
npm run build
d=$(mktemp -d)
trap 'rm -rf -- "$d"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -keyout "$d/local.key" -out "$d/local.crt" -subj "/CN=localhost" -addext "subjectAltName=IP:127.0.0.1"
NODE_EXTRA_CA_CERTS="$d/local.crt" ACP_PREVIEW_TLS_KEY="$d/local.key" npm run preview:assistant -- --github
```

用终端输出中的两个合成普通成员登录不同浏览器上下文。仅本机夹具接受合成值 `offline-github-0` 和 `offline-github-1`，分别对应第一、第二成员。两人都有同名仓库和 Issue #1，标题分别是 `only-member-0` 与 `only-member-1`。甲可写，乙只读。查询两次、取消一次写入、确认另一次、读回、清空甲的记录并核对乙。测试后 Ctrl+C 关闭。夹具使用确定性模型，不能代替真实自然语言和公网验收。

参考 [GitHub REST API 版本](https://docs.github.com/en/rest/about-the-rest-api/api-versions)、[Issue](https://docs.github.com/en/rest/issues/issues)、[评论](https://docs.github.com/en/rest/issues/comments)与[分页](https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api)。

## 2026-12-24 本地验证

- 使用与主线 `77cd734` 合并后的候选版本，类型检查和构建通过。个人插件、GitHub、超级助理与界面约定等 6 个文件共 102 条通过、2 条跳过。管理审计专项另验合法记录保留、旧插件记录和损坏行不可见。
- macOS 全量 3433 通过、8 跳过、6 失败。对照未修改的同一主线，六条失败均可复现，涉及 acp-daemon-config、acp-stdio 两条、admin-system 文件写入、ports 和 xiaoluban-routes 非回环监听。
- 两个普通成员和管理员使用独立 Chromium 上下文。成员分别使用桌面浅色、390px 深色完成上传、配置、检查、启用和调试，助理对话在桌面宽度验证。两人以点选和自动选取两种方式查询同一编号，仅得到各自标记。甲取消调试写入、确认创建、助理创建后读回并评论，乙只读。管理员查询拒绝，交叉查询安装工具和调用号均为 404。甲清空后乙的摘要逐项不变。甲停用后只能预览，卸载后刷新清单为空，乙仍启用。
- 自审修正通用日志透传、策略撤销再添加、页面确认重放、原文字段错配和详情正文返回范围。合成 HTTPS 和确定性模型只证明本地调用链路。未做真实 GitHub、真实模型、Windows DPAPI 或云端登录后的双账号业务验收。
- 界面复用了已安装的 ReUI 和 UI 组件，未新增动效。检查了加载、失败、空结果与交互状态，C1–C4 扫描与界面约定测试通过。仓库没有独立 lint 命令。浏览器操作验证未做截图逐像素比对。
