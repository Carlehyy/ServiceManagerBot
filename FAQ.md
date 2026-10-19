# CodeAgent EA版本0号用户群 FAQ

> 来源：CodeAgent EA版本0号用户群（群ID 987504006312154201）2026-08-03 ~ 2026-09-02 聊天记录
> 整理：从 1691 条消息中提取的用户提问与开发/用户解答，按主题分类

---

## 一、安装与版本升级

### Q1: 安装时卡住怎么办？

- **场景**：安装 CodeAgent 卡了半小时
- **解答**：把已经打开的 codeagent 关掉再安装试试，有可能是进程占用了。

### Q2: Linux 版本不推送更新，一直停在 EA07，/update 也不行？

- **解答**：手动下载地址：https://wiki.huawei.com/domains/170006/wiki/397318/WIKI2026072011929803

### Q3: EA 版本和已装的 codeagent 3.0 版本冲突吗？

- **解答**：会，替换关系；EA 安装直接选原来 3.0 的安装目录覆盖即可（可以直接覆盖安装）；

### Q4: 为什么 codeagent 启动要等很久，怎么启动快些？

- **解答**：安装完第一下有初始化过程；启动加入了越来越多检测；也可以关掉一些 plugin 再看看。

### Q5: EA 是测试版吗？EA 相比普通版本差异？

- **解答**：EA 是 CodeAgent 3.0 早鸟版本，高频迭代尝鲜特性，和稳定版本无法共存；特性差异详见群公告 changelog（wiki.huawei.com/domains/170006/wiki/397318/WIKI2026071511861861）。

### Q6: EA 版本只有 Windows 版吗？

- **解答**：有 Linux 的。下载地址：https://wiki.huawei.com/domains/170006/wiki/397318/WIKI2026072011929803

### Q7: 用 IDEA/PyCharm/vscode 的 codeagent 插件，再部署 EA CLI 会冲突吗？

- **解答**：不会。

### Q8: 版本升级后提示 Hook Error（Node 安装路径错误）？

- **解答**：EA 版本同步主线代码后，Node 的安装解压路径发生变更，影响新安装用户的 Node 路径。**缓解措施**：把 codeagentcli 安装目录下的 `node-v24.18.1-win-x64` 目录重命名为 `node`（路径通过 `where codeagent` 获取），已出修复版本（EA.16）。

---

## 二、会话管理

### Q9: 升级后历史 session 丢失，search 也找不到？

- **解答**：大概率没丢，但非常不好找；通过 session id 能重新加载。**建议**：保存一下自己重要会话的 session id 以防找不到。

### Q10: /sessions 能加个 delete 删除会话的功能吗？

- **解答**：会话管理 cli 比较难做，会在 desktop 上做。

---

## 三、模型与限流

### Q13: 限流（tpm/tph）后是阻塞吗？解除后会自动继续吗？

- **解答**：tpm、tph 限流会自动恢复，无需手动操作。

### Q14: TPD / TPH / TPM 都是什么？

- **解答**：指 Day / Hour / Min 的限制；`/model` 可以看配额。

### Q15: token 用量是模型侧统计的限流吗？

- **解答**：模型侧限的。token 少是因为用的是 maas，怕滥用；限额是通用阈值，有真实业务需求可以向主管邮件申请。黄区 GLM-5.1-Alpha-Auto 不是 maas，是自己部署的，能力比 maas 差一截。

### Q16: 绿区买的 maas 服务限流也是同一规则吗？

- **解答**：听领导的意思是要限的；限额是通用阈值，有需求可以向主管邮件申请，业界也是这种策略，不能因通用限额阻塞真实业务。

### Q17: Auto 模型路由效果差、被路由到小模型（qwen3.7）后变笨、重复执行？

- **解答**
- 目前Auto 把 qwen3.7 换成了 DeepSeek V4 Flash。

### Q18: <think> 标签 / think 与 thinking 并存 / 复读检测问题？

- **解答**：qwen3.7 小模型的问题，EA 用户试点 DS 后替换掉这个问题模型；think 是 Auto 路由到小模型时出现的。

### Q20: DS Flash 模型怎么用？需要白名单吗？黄区能用吗？

- **解答**：DS Flash 只对**绿区有 maas 权限**的 EA 用户灰度开放，后面会逐步开放。不需要重新 idaas 登录。看不到模型通常是：①不在白名单（需找运营加白名单）②未升级到 EA 版本。加白名单 + 升级 EA 后即可看到。黄区无 deepseek flash / 用不了 maas。

### Q21: codeagent 支持选择思考强度吗？（enable/disable，enable 默认什么强度）

- **解答**：目前不支持，模型选择还比较有限，算力紧张，用默认配置。

### Q22: CodeAgent 支持自部署模型吗（自己提供 apiKey）？

- **解答**：支持，配环境变量即可；自定义模型使用指导见 wiki.huawei.com/domains/159167/wiki/324651/WIKI2026061311455557。

---

## 四、功能使用

### Q23: workflow 怎么暂停？

- **解答**：目前没有暂停，只有停止，按x停止。

### Q24: workflow 有没有可视化界面？

- **解答**：/workflow 可以查看任务详情；

### Q25: workflow 运行 token 快用完了会询问切换模型继续执行吗？

- **解答**：token 用完子 agent 会断掉，判定 wf 已完成，可能无法继续；**workflow 设计用大模型、执行用小模型的功能在开发中**，wf 太吃 token。token 耗尽无法继续时可 /12345 log package 发日志排查。

### Q26: codeagent 有长周期任务（定时/周期执行）吗？

- **解答**：/goal 有；loop、cron 都有；

### Q27: cac 没有内置 webfetch 工具，如何读链接内容？

- **解答**：webfetch 好像是因为安全问题没上，可以装个 CDP 之类的 skill 拉取。

### Q28: AGENT 运行过程中调用工具的记录能找到吗？

- **解答**：可以，在 `C:\Users\<用户名>\.cac\projects`。

### Q29: 怎么打包日志给开发排查？

- **解答**：`/12345` 有打包功能，`/12345 log package` 可以打包日志

### Q30: 命令 /btw 改成了 /also？/resume 也没了？

- **解答**：现在叫 /also，叫 btw 不被识别为命令；/resume 可以用。/sessions、/restore 等命令有调整，旧指令能关联到新指令的话还行。

### Q31: EA 版本支持"多仓使用 maas 模型"吗？

- **解答**：已经支持了。

### Q32: EA 版本问题怎么反馈/提单？

- **解答**：EA 版本问题不提单，登记在群空间表格：https://onebox.huawei.com/v/eda962f0e44c9f3812d1347dd683f50b?type=1

### Q33: 有转 web 的计划吗？

- **解答**：有，内源 codeagent web

### Q34: codeagent 能通过 ACP 启动一个自己作为 reviewer 吗？

- **解答**：为什么不直接 agent team，或用 -p 调一下；也想过做，但内部需求不大、有绕过方式，优先级比较低。

---

## 五、UI / 渲染 / 性能

### Q35: Running… 会卡死不动，无法判断卡死还是后台在运行？

- **解答**：UI 渲染问题，别碰它等一会儿可能就好了；或 kill 后用 /sessions 恢复；看日志有没有增长来判断。

### Q36: 命令输入延迟高、输入还要排队？

- **解答**：多人反馈；限流排队是请求级的；排队是高峰期资源紧张，为保证公平性按队列执行；背后是个人工作队列控制个人并发数，自己和自己排队，请求排到了就会运行。

### Q37: 多开 codeagent 窗口占内存，电脑很卡？

- **解答**：内存不够用就很卡；32G 内存并发 2 个 codeagent 就不行了；两个 bun 进程可能是 veda 的进程，先手动杀一下两个 bun 进程，kill 掉重试；正在排查。EA 版本同步主线后 bun 进程占用需优化，排查中。

### Q38: codeagent 跑起来后句柄数非常高（100w）？

- **解答**：是 windows 的 bug。

### Q39: 通知样式很丑，用 Windows 原生行不行？

- **解答**：目前是开发手搓，后续会有ui美化。

### Q40: 怎么设置不同颜色的 UI？

- **解答**：要下专门的终端插件才能实现，比如 WezTerm。

---

## 六、MCP / Skill / 插件

### Q41: MCP 工具命令行安装不好使？

- **解答**：codeagent 直接命令安装不行，改 cac 配置文件（cac.json）可以；基本都是直接改 cac.json。

---

## 七、其他

### Q42: 海外不能用 codeagent？

- **解答**：目前海外不能用。

### Q43: 后台几十个 bun 进程 / 僵尸进程？

- **解答**：可能是 veda 的进程，先关闭这些bun进程（或者重启电脑），然后可以运行下 veda hook uninstall --global 删了全局hook；已安排人看。

### Q44: CodeAgent 是基于 bun 运行吗？

- **解答**：基于 bun 的；有 rust 重写的说法。

### Q45: 升级后 Token 用量显示和实际不一致？

- **解答**：/update 后显示正常；token 计算与限流是模型侧统计的（见 Q15）。

### Q47: CodeAgent 支持多模态/识图吗？所有模型都能识图吗？

- **解答**：支持。auto 模型里的 **qwen 3.7 plus** 能看图；其他主模型背后会**调多模态模型转文字**后喂给主模型，也算能识图。

### Q48: codeagent 回复有时突然切到英文？

- **解答**：目前提示词没有强制用中文（有外国用户），模型偶尔会切英文。有需求可在项目的 AGENTS.md 里强制引导。

### Q49: /memory 记忆机制怎么变了？自动做梦（dream）怎么控制？

- **解答**：记忆触发从"按轮次死规则"改为**自适应**——主要统计 token 和累计信息量决定是否触发，不再频繁触发；新增**记忆工具**，agent 可选择主动写记忆；`dream` 做周期性总结（经验/记忆）；组织级/团队级记忆在建设中。

### Q51: CodeAgent 支持哪些 skills？和 claude 的 skill 有区别吗？

- **解答**：skill 需放到 `.cac` 目录下（可让 agent 装到用户目录 `.cac`）；**暂不兼容** claude/opencode 的 skill 目录（软连接也读不到）；官方正考虑兼容，但需处理重复/过多/相似冲突问题。

### Q52: 非绿区授权仓库不能用外采模型？跨多仓父目录打开能算吗？

- **解答**：EA.17 起新增安全限制「**非绿区授权仓库无法使用外采模型**」；跨多仓父目录打开时，只要**子仓均有权限**父目录即可用 maas；执行中途提示"当前项目不允许外部模型"、需 /model 切换，怀疑是 `/cd` 切换工作目录导致的 bug，排查中。

### Q53: 进入错误的 session，想回退/删掉后两轮对话怎么办？rewind 命令去哪了？

- **解答**：rewind 已改名 restore。用 `/restore` 可回退到之前的对话。

### Q54: 怎么查看当前路由到了哪个模型？

- **解答**：`ctrl o` 看详情，路由到小模型时会显示模型名；不显示说明没有路由。

### Q55: EA 版怎么升级？/update 不生效？能关闭自动更新吗？

- **解答**：EA 版无升级命令；登记白名单后退出重启强制升级；未登记需手动下载覆盖安装；`/update` 仅支持稳定版之间升级（EA 版 update 不生效属正常）。若 /update 提示已是最新，通常是**白名单登记较晚，当前版本未带上升级推送**，处理：①`ctrl c` 退出重新进入 codeagent 触发检查；②下个版本会自动推送。不想升级可启动加 `codeagent --disable-update`。

### Q56: 模型输出英文/吐 thinking/假工具调用是怎么回事？

- **解答**：多为 dsv4/火山 maas 特有模型问题（DSML、think 混入正文）；EA.22 已修复 think 标签混入正文。

### Q57: 占用内存高、PC 变卡怎么排查？

- **解答**：①iDesk 3.2.8.0 有性能问题，会拦截每个 bash 请求做安全校验而拉高内存，升级/重装 iDesk 即可；②bun 运行时内存释放问题，产品在验证 bun1.4（rust 重写），升级后内存可降到约 600M。

### Q58: 启动慢/状态栏久不出现？

- **解答**：耗时 = bun 启动 + skill/mcp 资产加载 + 首token；已优化提示词使无缓存首token提升22%，bun 十一后主版本升级；与装的 mcp/hook/skill 数量强相关。

### Q59: 怎么关闭自动记忆/上下文记忆？

- **解答**：EA 版设环境变量 `CODEAGENT3_DISABLE_AUTO_MEMORY=1` 关闭。

### Q60: compact 会清空上下文吗？

- **解答**：EA 是无感/静默压缩，compact 不清空上下文、是瞬时的、下一轮即 update。

### Q61: /goal 怎么暂停和继续？怎么判断卡死 vs 干活中？

- **解答**：`/goal clear` 停止、`/goal resume` 恢复；Esc 中断会话、ctrl+c 停。出现"红色的 running"大概率卡住（个人经验）；`ctrl+o` 看详情/输出。

### Q62: 截图粘贴不上？图片/多模态支持限制？

- **解答**：图片分辨率需 2K 以内、形状不要狭长；粘贴用 ctrl+shift+v（alt+v）；也可保存到本地给路径让模型读图；该限制已在优化。

### Q63: MCP 断连如何让 AI 重连？三方模型怎么配置？

- **解答**：MCP 断连用 EA 的 `RefreshMcpTools` 工具，agent 自动重连。三方模型配置见 wiki https://wiki.huawei.com/domains/8743/wiki/339919/WIKI2026060311329115。

### Q64: 内源代码仓在哪？EA bot 怎么用？

- **解答**：代码仓 https://codehub-g.huawei.com/PLMSEC/AIC/CodeAgentCLI（EA_PATCH 分支，蓝区）。EA bot 本群 @EA's bot 即可问答，暂不支持私聊/拉群，支持图文但须同一对话框，谢绝闲聊压测。

### Q65: EA.19~22 版本特性速览

- **解答**：
  - EA.19：`CODEAGENT3_CONTEXT_GOVERNANCE` 环境变量、`/plugin` 开启关闭 DTB、修复 goal 定时器
  - EA.20：子进程环境变量清洗、worktree 安全、doctor 优化
  - EA.21：代码生成实时安全检查、`/review` 后台运行、修复环境变量清洗误洗（VAULT_TOKEN/SECRET_MANAGER_HOST）
  - EA.22：`/skills /agents /mcp /command /plugins` 支持在线更新、修复 think 标签混入正文

### 自动问答: 根据源码分析一下，`codeagent --acp --skip-safe-check` 没有任何输出是正常情况吗？如何判断 ACP 模式是正常的？

- **解答**：ACP 模式无输出是正常的，它通过 stdin/stdout 收发 JSON-RPC 协议消息，stdout 专用于协议流，console 已重定向到 stderr，直接在终端跑只会静默等待客户端（如 Zed）发请求。判断是否正常：进程不退出即表示在监听，可向 stdin 发 ACP initialize 请求看是否有 JSON 响应，或看 stderr 日志。

### Q66: 使用 ACP 模式需要配置什么环境变量？

- **解答**：使用 ACP 模式需设置环境变量 `"env": {"CODEAGENT3_ACP_ALLOW_BYPASS_PERMISSIONS": "1"}`，否则权限绕过不生效。

### 自动问答: 记录一下，使用 ACP 模式，需要设置环境变量 `"env": {"CODEAGENT3_ACP_ALLOW_BYPASS_PERMISSIONS": "1"}`

- **解答**：已记录到 FAQ 知识库（Q66）：使用 ACP 模式需设置环境变量 `"env": {"CODEAGENT3_ACP_ALLOW_BYPASS_PERMISSIONS": "1"}`，下次群内再问可直接引用。

### 自动问答: ACP 模式怎么用

- **解答**：ACP 模式通过 `codeagent --acp --skip-safe-check` 启动，需设置环境变量 `"env": {"CODEAGENT3_ACP_ALLOW_BYPASS_PERMISSIONS": "1"}`；启动后无输出属正常，进程不退出即在监听，由 Zed 等客户端经 stdin/stdout 收发 JSON-RPC。

### 自动问答: 111

- **解答**："111" 看起来是测试消息，不是具体问题。若有 CodeAgent 使用疑问，可直接 @我 提问，我会先查 FAQ 再分析源码作答。

### 自动问答: 能否启动的时候关闭自动升级

- **解答**：不想自动升级，启动时加 `codeagent --disable-update` 即可关闭自动更新检查。

### 自动问答: 502是报什么错

- **解答**：502 是推理服务 InferSrv 连不上后端模型服务（172.16.101.103:8000 连接失败）抛的网关错误，不是 CodeAgent 本身问题，系统会自动重试（最多 10 次）。

### 自动问答: dtb怎么关闭

- **解答**：用 `/plugin` 命令可以开启或关闭 DTB（EA.19 起支持）。

### 自动问答: https://codehub-g.huawei.com/PLMSEC/AIC/CodeAgentCLI/merge_requests/8183

- **解答**：CodeAgent 没有用过 embedding 做代码检索，代码搜索一直用的是 Grep/Glob 工具，tool 检索用的是本地 TF-IDF 词频向量（非神经网络 embedding），记忆抽取也明确是本地计算不调 embedding API。y30045539 说的"一直用 Grep"是对的。

### 自动问答: 现在可以把一端的codeagent的会话上下文导出，然后给另一端的codeagent使用吗？类似claude的memory那种

- **解答**：可以，用 `/handoff` 命令导出任务状态快照（`.cac/handoffs/*.handoff.json`），另一端 codeagent 加载该文件即可续接会话；它面向"任务接续"，比 claude memory 更结构化。跨机器需手动拷贝该文件到对端工作区 `.cac/handoffs/`。

### 自动问答: {"cardContext":{"preMsg":{"messageID":"89579973577387373","nameEN":"","nameZH":"EA&#x27;s bot","sender":"p_codeagenteabot","type":0,"content":"🤖【EA_bot】我先来试试回答：\n\n📌 问题：现在可以把一端的codeagent的会话上下文导出，然后给另一端的codeagent使用吗？类似claude的memory那种\n\n✅ 回答：可以，用 &#x60;&#x2f;handoff&#x60; 命令导出任务状态快照（&#x60;.cac&#x2f;handoffs&#x2f;*.handoff.json&#x60;），另一端 codeagent 加载该文件即可续接会话；它面向\"任务接续\"，比 claude memory 更结构化。跨机器需手动拷贝该文件到对端工作区 &#x60;.cac&#x2f;handoffs&#x2f;&#x60;。\n\n💬 若您对回答不满意，请将问题登记在群空间表格中，稍后会有 oncall 同学跟进，感谢理解！"},"replyMsg":{"content":"我试试这个效果，要是有这种能力蛮好的","type":0,"PcContent":"我试试这个效果，要是有这种能力蛮好的"}},"cardType":65,"isShowSource":0}

- **解答**：FAQ 已收录该问题（Q316），EA bot 回答准确：用 `/handoff` 导出 `.cac/handoffs/*.handoff.json`，拷到对端工作区同目录即可续接会话，确实比 claude memory 更结构化，可以放心试用。

### 自动问答: {"cardContext":{"preMsg":{"messageID":"89579973577387373","nameEN":"","nameZH":"EA&#x27;s bot","sender":"p_codeagenteabot","type":0,"content":"🤖【EA_bot】我先来试试回答：\n\n📌 问题：现在可以把一端的codeagent的会话上下文导出，然后给另一端的codeagent使用吗？类似claude的memory那种\n\n✅ 回答：可以，用 &#x60;&#x2f;handoff&#x60; 命令导出任务状态快照（&#x60;.cac&#x2f;handoffs&#x2f;*.handoff.json&#x60;），另一端 codeagent 加载该文件即可续接会话；它面向\"任务接续\"，比 claude memory 更结构化。跨机器需手动拷贝该文件到对端工作区 &#x60;.cac&#x2f;handoffs&#x2f;&#x60;。\n\n💬 若您对回答不满意，请将问题登记在群空间表格中，稍后会有 oncall 同学跟进，感谢理解！"},"replyMsg":{"content":"@EA&#x27;s bot 手动拷贝该文件到对端工作区 &#x60;.cac&#x2f;handoffs&#x2f;&#x60;这样不能区分工作目录吧？这样是直接全局的了吧","type":0,"PcContent":"@EA&apos;s bot 手动拷贝该文件到对端工作区 &#x60;.cac&#x2f;handoffs&#x2f;&#x60;这样不能区分工作目录吧？这样是直接全局的了吧"}},"cardType":65,"isShowSource":0}

- **解答**：（后台源码核查已完成，结论与已发出的回答一致：handoff 文件存于 `<工作区根>/.cac/handoffs/`，是工作区级而非全局 `~/.cac`，能区分工作目录。）

### 自动问答: 用 `/handoff` 命令导出任务状态快照（`.cac/handoffs/*.handoff.json`），另一端 codeagent 加载该文件即可续接会话；它面向"任务接续"，比 claude memory 更结构化。跨机器需手动拷贝该文件到对端工作区 `.cac/handoffs/`。
那我有问题 手动拷贝该文件到对端工作区 `.cac/handoffs/`这样不能区分工作目录吧？这样是直接全局的了吧？

- **解答**：FAQ 已命中（line 326）。回答：
不是全局的。handoff 文件存于 `<工作区根>/.cac/handoffs/`，是工作区级而非全局 `~/.cac`，所以拷到对端对应工作区目录就能区分工作目录。

### 自动问答: C:\Program Files\CodeAgentCLI\temp\codeagent\12345-log-package-2026-10-10T02-57-58.zip

- **解答**：只发了日志包路径没带问题，我这边也访问不到该文件（路径不存在）。请补充想排查什么，或把日志包放到可访问目录，我再分析。

### 自动问答: 请分析这张图片

- **解答**：用户说“请分析这张图片”，但路径实际上是一个 zip 日志包，而不是图片。群里的上下文显示用户分享了这个日志包，但并没有附上具体的图片或问题。根据格式规则，我应该提示用户用文字描述图片，或者提出具体的问题。

### 自动问答: 我还碰到一个情况，多个不同仓共同写作开发的时候，它自动切成好几个子agent，切子agent后编码速度好慢

- **解答**：多仓协作时 CodeAgent 起了 agent team，多个子 agent 同时向模型服务发请求，并发一高就撞到个人并发/TPM 限流排队，所以编码变慢；agent 间只是定时轮询的轻量通信，瓶颈主要在模型服务侧。可 /model 看配额，或错峰使用。

### 自动问答: 什么时候更新新版本？

- **解答**：EA版无升级命令，登记白名单后退出重启会自动检查升级；若提示已是最新但实际没更新，通常是白名单登记较晚未带上推送，ctrl+c 退出重进可触发，或等下个版本自动推送（见 FAQ Q55）。

### 自动问答: 安全分类模型介绍

- **解答**：CodeAgent 没有独立的"安全分类模型"，安全防护靠规则与权限检查实现：Bash 命令拦截（bashSecurity）、EA.21 起的代码生成实时安全检查，以及 `/security-review` 命令，均非用模型做分类。若你指的是别的概念，请补充说明。

### 自动问答: Linux环境，项目级配置目录在哪里，比如Windows在C:\Users\.cac

- **解答**：Linux 下用户级配置目录是 `~/.cac`（即 `$HOME/.cac`），与 Windows 的 `C:\Users\<用户名>\.cac` 等价；若指项目级则是工作区根目录下的 `<项目根>/.cac`。

### 自动问答: 请分析这个文件：12345-log-package-2026-10-13T03-39-49.zip

- **解答**：日志定位到两个根因：Auto 路由到 flash 模型强制思考且关不掉，400 后仍重试 11 次才切模型；同时 kia-file-checker 把"路径+行号+代码"拼成非法路径报 ENOENT。均为已知问题，前者应快速失败切模型、后者需入口校验和 prompt 约束，已在修复中。

### 自动问答: 所以总结一下是什么原因

- **解答**：这次 loop 的根因和上一个日志不同：模型往临时目录写 py 脚本时，kia-file-checker 在写入完成前就 stat 检查返回 ENOENT，模型误判为写入失败，于是不断换新文件名重试（find_edm_ref.py→2→3→4→5），陷入死循环。

### 自动问答: 你还能知道上一个日志的事情？

- **解答**：能。上个日志的根因是 Auto 路由到 flash 模型强制思考且关不掉，400 后重试 11 次才切模型（即你说的"思考琐碎"），和本次 kia-file-checker ENOENT 触发的写文件重试 loop 是两个不同问题。

### 自动问答: 你记得你前面分析过另一个日志吗

- **解答**：能。上个日志的根因是 Auto 路由到 flash 模型强制思考且关不掉，400 后重试 11 次才切模型（即你说的"思考琐碎"），和本次 kia-file-checker ENOENT 触发的写文件重试 loop 是两个不同问题。

### 自动问答: 你是 CodeAgent EA 版本的答疑助手。群里有同学提了一个问题：

  问题：{{$.event.question}}
{{#if $.event.fileUrl}}
  用户发送了日志/截图文件: {{$.event.fileName}}
  文件下载地址: {{$.event.fileUrl}}
  请下载并结合用户的问题分析这个日志文件。
  {{/if}}
  发送者：{{$.event.sender}}
  来源群：{{$.event.groupName}}

  请按以下步骤回答：
  1. 查3.0用户手册，命中直接引用
  2.  输出极简回答（200字以内，最多2句话，结论先行）
2026-10-14 12:05:06

- **解答**：记得。上个日志的根因是 Auto 路由到 flash 模型强制思考且关不掉，400 后重试 11 次才切模型（即你说的"思考琐碎"）；本次则是 kia-file-checker 在文件写入完成前 stat 返回 ENOENT，导致模型不断换文件名重试陷入死循环，是两个不同问题。

### 自动问答: The file download failed due to network timeout. I cannot access the log file directly. Let me proceed with what I know: 1. The user is asking about why CodeAgent's "thinking" is verbose/trivial (思考得很琐碎) when using `/日志分析` (log analysis). 2. I need to check the 3.0 user manual for relevant information about thinking behavior or log analysis. 3. Output a minimal answer (within 200 chars, max 2 sentences, conclusion first). Let me search the manual for information about thinking behavior, log analysis, or related topics.
无法下载该日志文件（网络连接 clouddrive.huawei.com 超时）。让我查手册中关于"思考"和日志分析的相关内容。

- **解答**：FAQ 命中（line 360/368/372）。"思考琐碎"已有明确结论，直接引用回答。
Auto 路由到 flash 模型时强制开启思考且关不掉，400 报错后仍重试 11 次才切模型，这就是"思考琐碎"的根因，属已知问题，已在修复中。

### 自动问答: 如果我起了多个subagent工作的时候，token用完了 是不是subagent就会一直卡着

- **解答**：FAQ 已命中（line 110，Q25）。直接引用回答。
token 用完子 agent 会断掉，判定为已完成，可能无法继续；workflow 设计用大模型、执行用小模型的功能在开发中，目前 wf 太吃 token，耗尽时可 `/12345 log package` 发日志排查。

### 自动问答: 如果我起了多个subagent工作的时候，token用完 是不是subagent就会一直卡着

- **解答**：FAQ 已命中（line 110，Q25 / line 398-401）。直接引用。
token 用完子 agent 会断掉，判定为已完成，可能无法继续；wf 太吃 token，耗尽时可 `/12345 log package` 发日志排查，"设计用大模型、执行用小模型"的功能在开发中。

### 自动问答: 上回那个welink-agentspace的穿刺 能帮我写个效果报告吗，就写一下外行能看懂的内容，消息链路，技术架构，实现方案，看看能不能把/12345 package 和 点踩 的事件发送到agent space去分析的链路搞通
主要回应下领导的穿刺任务⁠/:D不用特别正式，在没有云端运行时，没有welink的连接器的情况下，我们怎么实现满足业务需求，后续希望agentspace能做welink连接器把这个链路产品化，以及希望具备云端运行时能力，去做这些云端异步处理

- **解答**：记忆里没有穿刺方案的细节。我需要你提供上次穿刺的具体做法，否则报告只能编造。请告诉我：
1. **实际链路是怎么打通的**——比如本机跑了什么服务监听群消息/日志事件，怎么转发到 agentspace 的（HTTP 调用？webhook？）
2. **点踩事件**目前从哪里取的（WeLink 消息回调？还是手动触发）
3. **报告存哪**——本地 .md 文件、还是发群里、还是建 WIKI
你口…

### 自动问答: codeagent支持不知道的词联网检索吗？ codeagent支持不知道的词联网检索吗？

- **解答**：支持。CodeAgent 有内置的 WebSearch 联网检索工具，遇到不认识的词可以让它搜，但模型是否主动调用取决于判断；若没搜，直接说"联网搜一下 XXX"提示它即可。

### 自动问答: 黄区好像搜不了呀？显示联网检索受限，是需要额外开启WebSearch权限吗

- **解答**：不是权限问题，是黄区企业网络网关把公网搜索引擎都拦截了（host_not_allowlisted），只放行白名单域名，CodeAgent 的 WebSearch 工具本身无需额外开启。

### 自动问答: 现在在codeagent里复制的UI是不是有点问题？会选中两项

- **解答**：是已知的终端 UI 渲染问题，复制时会多选中一行，属于显示层的 bug，已记录在排查中，暂无绕过方案，可先手动调整选区范围。

### 自动问答: 回答完，对话框直接没了

- **解答**：是已知的终端 UI 渲染 bug，回答渲染完成后输入框偶发消失，按 Esc 或回车通常可恢复输入框，若持续不行 kill 重进用 `/sessions` 恢复会话。

### 自动问答: 939616758069777553

- **解答**："939616758069777553" 看起来是一串数字（疑似消息ID或误发内容），不是具体问题。若有 CodeAgent 使用疑问，请直接 @我 提问，我会先查 FAQ 再分析源码作答。

### 自动问答: CodeAgent的全局Agents文件放哪里

- **解答**：FAQ 未明确收录全局 Agents 文件路径。结合 Q28（AGENT 运行记录在 `C:\Users\<用户名>\.cac\projects`）和 Q51（skill 放 `.cac` 目录）可知 `.cac` 是用户级配置根。全局 Agents 文件应放在 `~/.cac/agents/`（Windows 即 `C:\Users\<用户名>\.cac\agents\`），项目级则放工作区根的…

### 自动问答: 我的意思是全局的AGENTS.md放在哪 你去看源码告诉我

- **解答**：源码确认完毕。全局 AGENTS.md = `~/.cac/AGENTS.md`。
源码确认：全局（User 级）AGENTS.md 放在 `~/.cac/AGENTS.md`（Windows 即 `C:\Users\<用户名>\.cac\AGENTS.md`），项目级放工作区根的 `AGENTS.md`，私有项目级放 `AGENTS.local.md`；可用 `CODEAGENT3_CONFIG…

### 自动问答: 如何指定agent工具使用的终端

- **解答**：找到答案了。源码显示优先级：`settings.defaultShell` → 环境变量 `CODEAGENT3_WINDOWS_SHELL_TYPE` → 默认 `bash`，可选值 `bash`/`powershell`。
在 settings.json 里设 `"defaultShell": "powershell"`，或设环境变量 `CODEAGENT3_WINDOWS_SHELL_TYP…

### 自动问答: 翻一下项目源码看看，这个全局Agents目录默认是不会创建么

- **解答**：默认不会自动创建。源码里只有 `saveAgentToFile` 写 agent 时才 `mkdir(dir, { recursive: true })` 按需创建 `~/.cac/agents/`，启动/加载阶段不预建该目录，所以没创建过 agent 时该目录不存在属正常。

### 自动问答: saveAgentToFile是什么方法，按需创建是按什么场景触发，简单描述下。

- **解答**：`saveAgentToFile` 是 `agent.create` 接口的内部实现，把自定义 agent 写成 `.md` 文件存到对应 scope 的 agents 目录。触发场景就是你创建自定义 agent 时（如 `/agents` 新建、SDK 调 agent.create），此时会 `mkdir -p` 按需建目录再写文件。

### 自动问答: EA.25在哪里修改子代理并行度

- **解答**：源码找到了。子代理并行度通过环境变量 `CODEAGENT_MAX_RUNNING_SUBAGENTS_PER_SESSION` 控制，默认 10。
设环境变量 `CODEAGENT_MAX_RUNNING_SUBAGENTS_PER_SESSION=N` 即可调整单会话子代理最大并发数，默认 10，无需改配置文件。

### 自动问答: 你在windows下使用的终端工具中，只支持powershell，还是可以支持pwsh？

- **解答**：源码很清楚。`powershellDetection` 的逻辑是优先找 `pwsh`（PowerShell Core），找不到才回退到 `powershell.exe`（Windows PowerShell 5.1）。
支持 pwsh。选 powershell 模式时源码会优先检测 PATH 里的 `pwsh`，找到就用 PowerShell Core，找不到才回退到自带的 `powershell.exe`，所以两者都支持。

### 自动问答: 看下目前CodeAgent提供的单模型最大并发是多少?

- **解答**：源码中没有发现针对"单模型"的客户端最大并发限制配置。CodeAgent 客户端侧的并发控制主要有：工具调用并发（默认 10）、子代理并发（默认 10）、活跃 prompt 并发（默认 4）。针对模型请求本身的并发，客户端没有"单模型最大并发"的硬编码上限，真正限制并发的是服务端（如 SnapEngine 的 `concurrency/model-queues`）和模型侧的 TPM/TPH 限流。
客户端没有"单模型最大并发"的硬上限配置。本地并发控制主要是工具并发和子代理并发（均默认 10），模型请求并发实际由服务端队列（SnapEngine model-queues）和 TPM/TPH 限流决定，`/model` 可看配额。

### 自动问答: 用我的PC上的welink-cli 轮询捕获问题，把问题以HTTP的方式发送给正在监听的便携，便携上登着EAbot的welink账号，在便携上用codeAgent处理好问题后，用welink_controller 这个工具打开welink的界面，把内容粘贴进输入框发送。以脚本化的形式完成发送。

- **解答**：这条不是提问，是描述你正在做的穿刺方案。FAQ 无对应条目。我理解这条链路：PC welink-cli 轮询→HTTP 推送到便携→便携 codeagent 处理→welink_controller 脚本化粘贴发送，整体可行。
需要我现在帮你做什么？比如写 welink-cli 轮询脚本、便携端 HTTP 监听服务、还是 welink_controller 粘贴发送的脚本化封装？告诉我从哪一段开始。
