# 管理后台前端开发约定

## ReUI 单一组件来源

管理后台前端的全部界面统一使用 [ReUI](https://reui.io)。ReUI 不是 npm 包，而是建在 shadcn/ui 之上的一等注册表加一套设计规范：外观基线、语义令牌、家规和 Agent Skill 都来自它。写任何界面代码前，先读 [DESIGN.md](DESIGN.md) 和 `.agents/skills/reui/SKILL.md`。

- **组件只有两个来源，都是安装产物。** `apps/web/src/components/reui/` 放 ReUI 原语（`@reui/*`：`badge`、`alert`、`frame`、`icon-tile`、`data-grid` 等）；`apps/web/src/components/ui/` 放 ReUI `radix-nova` 风格下的 shadcn 标准组件（`button`、`dialog`、`input`、`table` 等）。两处都不得手改、不得写入业务逻辑；要调整外观只能改 `apps/web/src/index.css` 的令牌，或经确认后更换 `components.json` 的 `style` 并重装全部组件。
- **安装只用项目命令。** `npm run reui -- add @reui/<name>` 装 ReUI 原语，`npm run reui -- add <name>` 装 shadcn 标准组件（如 `button`）。该命令绕开公司代理并保持证书校验，使用锁定的 CLI 版本，并把文件归位到 `apps/web/src/`，同名文件一律以注册表为准覆盖。不要直接运行 `npx shadcn add`，也不要用 `npm install @reui/...`（那是他人的同名包）。根 `tsconfig.json` 的 `paths` 是 CLI 解析 `@/` 别名的依据，不能删除。
- **装之前先读真实 API。** 参数、变体和尺寸只认三处：已安装的组件源码、`.agents/skills/reui/` 的规则、官方文档的 Markdown 版（在组件页地址后加 `.md`，如 `https://reui.io/components/data-grid.md`）。没有在源码或文档里读到的 prop、变体或 `@reui/` 名称一律不得凭印象编写。
- **该由谁承载就由谁承载。** 会排序、筛选、分页或勾选的表格用 `@reui/data-grid`，纯展示的短列表用 `table`；筛选栏用 `@reui/filters`；弹窗用 `dialog`，不可逆操作必须用 `alert-dialog` 确认；消息提示用 `sonner`；面板用 `frame`（数据与操作面）或 `card`（有界区块）。不得用 `div` 加圆角和边框手写面板，不得手写表格、弹窗或 Tabs，不得引入第二套组件库。
- **颜色与状态只走语义令牌。** 表面、文字、边框使用 `index.css` 的令牌；状态色只通过 `@reui/badge` 的 `success-light`、`info-light`、`warning-light`、`destructive-light`、`primary-light` 变体或 `@reui/alert` 的 `info`、`success`、`warning`、`destructive` 变体表达。中性标签用 `variant="outline"`。不新增页面私有的颜色变量或按钮变体，不在页面写死色值，也不写 `dark:` 覆盖。
- **尺寸、圆角、内边距、阴影由风格拥有。** 不在 `Button`、`Input`、`SelectTrigger`、`Card`、`Frame` 等部件上写 `h-*`、`rounded-*`（`rounded-full` 除外）、`px-*`、`shadow-*` 或字号类，密度用 `size`、`variant`、`Card size="sm"`、`Frame spacing` 表达。`className` 只用于布局（位置、宽度、间距）。
- **只用免费内容。** 原语与 `c-*` 示例免费可用；需要 License 的 Pro Blocks、Icons、Templates 不引入。
- **图标沿用 Lucide**（`components.json` 的 `iconLibrary`），Radix 与 Sonner 沿用现有依赖，不重复实现底层原语或消息提示。
- **守卫测试会拦住违规。** `apps/web/src/ui-conventions.test.ts` 在 `npm test` 中扫描全部页面源码：原生控件、硬编码色值、`space-*`、手写面板、私有变体、`destructive-solid` 等旧写法、部件上的尺寸类都会失败。新写法的检查办法见该测试与 [DESIGN.md](DESIGN.md) 的实现指引。

### 旧写法迁移对照

基于旧版 Shadcn 定制组件的代码，合并到当前分支前按此表替换。

| 旧写法 | ReUI 写法 |
| --- | --- |
| `Button variant="destructive-solid"` | `variant="destructive"`；删除确认按 `AlertDialog` 范式：`AlertDialogMedia` 放红色垃圾桶图标，`AlertDialogCancel variant="ghost"`，`AlertDialogAction variant="destructive"` |
| 没有 `DialogTrigger` 的受控对话框直接用安装版 `DialogContent`（关闭后焦点掉回页面顶部） | `DialogContent` / `AlertDialogContent` 从 `@/components/dialog-content` 取，关闭后焦点交还给打开它的元素 |
| `Button variant="accent"` | `variant="outline"`（次要）或 `default`（主要）；需要表达状态时改用 `@reui/badge` |
| `@/components/ui/badge` 及其 `warning`、`info`、`destructive` 变体 | `@/components/reui/badge` 的 `warning-light`、`info-light`、`destructive-light`；中性信息用 `outline` |
| `@/components/ui/alert` | `@/components/reui/alert`，变体 `info`、`success`、`warning`、`destructive` |
| `CardTitle asChild`、`Card asChild` | 直接使用 `CardTitle`；标题里的交互元素另起一行或放进 `CardAction` |
| `CommandInput wrapperClassName` | 新版无此属性，输入区高度由风格决定 |
| 按钮上的 `h-9 h-10 rounded-[10px] px-5 text-[13px]` | 删除这些类，按密度选 `size`：工具栏与密集面用 `size="sm"`，表单与页面主操作用默认尺寸，小标签用 `size="xs"` |
| 手写分页、筛选行、`div` 面板 | `@reui/data-grid` 的 `DataGridPagination`、`@reui/filters`、`Frame` / `Card` |
| `text-success`、`text-warning`（浅色下对比度不足） | 行内状态文字用 `text-success-foreground dark:text-success` 这类成对写法，或改用 Badge / Alert 变体 |
| `--hot`、`--cold`、`--warm`、`--premium`、`--mint`、`--green-strong` 等令牌 | 已删除。对应 ReUI 状态令牌：`destructive`、`info`、`warning`；品牌强调用 `primary` |

# ServiceManagerBot 发布约定

## 单入口发布

- 后台的交付地址固定为 `http://127.0.0.1:3111`。接到更新或重新部署任务时，先核对 `3111` 的监听进程、运行目录和实际返回的前后端版本。目标是在原入口更新现有实例。
- 用独立工作树、运行目录和合成数据自测，显式指定空闲的回环地址与端口。构建产物先放在独立目录，验收结束后关闭自测实例。原入口更新受阻时，说明阻断项，并把发布状态标为待切换。
- `3111` 可能与 `4081`、`4082` 共用进程，并连接 `4080` 的 WeLink 网关。核实实际监听、连接和业务影响。涉及现网中断时，先约定维护窗口。原地替换目标进程，同一网关账号只保留一个连接实例。
- 切换前核实必要的数据迁移和回滚路径，确认旧版前后端产物、启动配置与受影响的数据可以恢复。运行进程的版本可能与磁盘上的 `dist` 不同，须核对回滚产物的版本和可用性。旧版产物作为回滚材料留档。

## 验收与回滚

- 发布前对同一份候选产物执行类型检查、全量测试和构建。在隔离环境实际登录后台，打开本次改动的页面，验证关键操作。权限配置至少覆盖策略读取、临时失败后的恢复，以及用测试数据保存后刷新仍可读取。
- 涉及权限规则或运行态格式变化时，切换前核实策略迁移、机器人私聊与群聊行为、存量调度的影响。策略缺失或无效会导致机器人入口静默。迁移和回滚细节见 [运行手册](docs/guides/runbook.md)。
- 在同一维护窗口把相互兼容的前端和后端一起发布。部署后用浏览器登录 `3111`，打开实际页面并验证授权接口。权限配置应能进入 `/users#users-people`，成功读取策略并显示人员表单。核对监听归属和实际资源版本。构建成功、健康接口 `200` 或登录成功都只是验收的一部分。
- 原入口验收失败时执行回滚，并复核原入口恢复。验收通过后关闭临时服务，交付时提供 `3111` 的实际链接、版本和已核对的功能。发布记录只写必要的状态与结果，凭据、会话和真实名单留在受保护的运行环境。
