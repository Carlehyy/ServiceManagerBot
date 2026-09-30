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
