# ServiceManagerBot 管理后台设计规范

> **给编码代理的说明。** 这份文件是本仓库界面外观与写法的唯一事实来源，面向 ZCode、Codex、Claude Code 等编码代理，也面向维护者。写界面之前读完它；拿不准时以它为准，而不是凭印象“做个好看的界面”。
>
> **入口在仓库根 `AGENTS.md`**：那里是每次会话都会加载的工作区指令（硬性规则、命令、读取地图）。本文件只在写界面或改样式时读取；两处同时提到某条界面约定时，以本文件的细则为准。
>
> **权威顺序**（与 `.agents/skills/reui/SKILL.md` 一致）：
> 1. 已安装的风格（`components.json` 的 `style: radix-nova`，固化在 `apps/web/src/components/ui` 与 `components/reui`）：它拥有圆角、高度、内边距、阴影与弹层动效。
> 2. 已安装组件的变体与参数（`variant`、`size`、`spacing`）。
> 3. ReUI 的规则文件（`.agents/skills/reui/rules/*.md`）。
> 4. 本文件：只在前三者留有余地处做项目级决定（品牌令牌、业务状态映射、中文文案）。
> 5. 其它设计技能与个人品味：与前四项冲突时一律让位。
>
> 需要改的是主题而非组件：改 `apps/web/src/index.css` 的令牌，或经用户确认后更换 `style` 并重装全部组件。**任何情况下都不手改安装产物。**

## 最高优先级约束

登记的例外包括第 2 条末尾的三处尺寸规则和下述轻量应用隔离容器，`apps/web/src/ui-conventions.test.ts` 与 `npm test` 会拦住违反它们的提交。

1. **组件只来自两个安装目录。** `@/components/reui/*`（ReUI 原语）与 `@/components/ui/*`（ReUI 风格下的 shadcn 组件）。没有手写面板、手写表格、手写弹窗、原生 `<button>` / `<input>` / `<select>` / `<table>`，没有第二套组件库。头像统一用 Avatar。只有团队成员的 Attachment.tsx 可以在消息气泡与大图弹窗中用 `<img>` 展示受鉴权保护的图片正文，保留原图比例、替代文本、懒加载与加载失败回退。
2. **尺寸由风格拥有。** 不在 `Button`、`Input`、`SelectTrigger`、`Card`、`Frame`、`Badge`、`Alert` 等部件上写 `h-*`、`rounded-*`（`rounded-full` 除外）、`px-*`、`py-*`、`shadow-*` 或字号类。密度只通过 `size`、`variant`、`Card size="sm"`、`Frame spacing` 表达；`className` 只写布局（位置、宽度、`gap`、`min-w-0`、`flex-1`）。登记过的例外只有三处：多行 `Textarea` 可写 `min-h-*`；**多行内容块按钮**（作战地图条目、详情里的链接片、数字员工的联系人行与历史会话行、团队成员的联系人行、个人笔记的白板导航行、项目总览的四个指标）可写 `h-auto` + `min-h-*` + `whitespace-normal`，高度随内容、最小高度与同尺寸按钮相当（链接片 24px，地图条目 34px），`h-auto` 与 `min-h-*` 成对出现；个人笔记白板导航行同时显示图标、节点名称和数量或时间，最小高度 48px；团队成员的联系人行与数字员工的两类内容行要同时容纳头像或图标、名称或标题与摘要，最小高度登记为 64px；项目总览指标把名称和数字分两行放入同一个按钮，整块可点，最小高度为 64px；**通栏表头的对话框**（作战地图详情）内容区写 `p-0`，内边距落在 `DialogHeader` 与正文上。不要为“对齐”沿用这种写法；确有新的内容块按钮时先在这里写明理由，再把文件加进守卫的白名单。
3. **颜色只来自语义令牌。** 页面里没有十六进制色值、没有 `bg-red-500` 这类裸调色板表示状态、没有 `text-white` / `bg-black`、没有页面私有的颜色变量、没有 `dark:` 覆盖（深浅色差异全部由 `index.css` 的 `.dark` 令牌承担）。状态色只通过 `@reui/badge` 与 `@reui/alert` 的变体表达。
4. **间距用父级 `gap-*`。** 不用 `space-x-*` / `space-y-*`，不用子元素 `mt-*` / `ml-*` 排版同级内容。
5. **字号不小于 `text-xs`。** 正文 `text-sm`（14px），辅助信息 `text-xs`（12px）；不出现 `text-[11px]`、`text-[13px]` 这类任意值（登录页标语等展示性大字除外，且只用于放大）。

## 先按用户任务检查入口

设计新页面或调整流程时，先用普通成员的口吻写出「我手上有什么、想做什么、点哪里、怎样知道完成了」。把答案放在该功能的方案和验收用例里。依次走下面三条路径，不适用的跳过。

| 场景 | 设计时先问 | 验收时实际操作 |
| --- | --- | --- |
| 第一次来 | 没有文件、数据或配置时，第一步是什么？做完后下一步在哪里？ | 从空账号开始，不预先准备成品。创建后离开再回来，确认能继续。 |
| 再次使用 | 用户最常做的事能否直接完成？哪些操作只有作者需要？ | 从列表和分享链接分别进入，完成核心任务，再返回原列表。用普通成员核对权限和可见入口。 |
| 后续维护 | 改的是哪一个对象？修改何时对别人可见？失败后怎样继续？ | 从原对象进入维护，试一次取消或失败，再成功保存、刷新复核。涉及共享时，用另一账号确认生效范围。 |

排版前给每个按钮指定使用人、出现时机和点击结果。创建放在列表，维护放在对应对象旁，使用界面只保留完成任务所需的操作。旧功能需要保留数据时，单独核对已有内容的访问路径。最后看桌面和窄屏首屏，删去导航已经表达的重复标题，按常用输入长度安排搜索框。

## 产品气质：安静、紧凑、可操作

这是一个每天使用的内部管理工作台，不是营销页。界面应当**安静**（一个区域一个焦点，靠层级而非装饰引导视线）、**紧凑**（信息密度高，行高与内边距克制）、**可操作**（操作入口明确，状态一眼可辨）。

- 留白服务于分组，不做营销式的大面积空隙；不使用入场式的逐项飞入。
- 品牌色用于主操作、选中态和标识。大面积区域保持中性，登录页插图和地图分区可使用淡色。
- 不用渐变（登录页横幅和背景网格除外）、不用彩色阴影、不给图标随意上色；图标默认继承文字颜色。外部集成的插件标识和市场分类图标使用既有色板的 `data-swatch`，插件标识放在 `IconTile` 内。颜色只区分插件和分类，不随启停或选中状态变化。状态图标使用 `Alert` / `Badge` 变体带来的状态色。
- 标题不抢戏：页面标题 18px、半粗，区块标题由 `FrameTitle` / `CardTitle` 自带，不额外加粗放大。
- 文案克制：标题 1 到 6 个字，描述一句话，按钮 1 到 4 个字。超预算就删字，不要缩小字号。

## 外观基线

| 项 | 取值 |
| --- | --- |
| 风格 | ReUI `radix-nova`（底座 Radix UI；`components.json`） |
| 图标 | Lucide（`components.json` 的 `iconLibrary`），同一屏只用这一个图标库 |
| 字体 | 管理后台本地加载 Inter，中文优先苹方、微软雅黑，灵动岛沿用系统字体 |
| 基准字号 | `body` 14px；控件、正文 `text-sm`，辅助信息 `text-xs` |
| 网格 | 4px；间距阶梯见下文 |
| 深色模式 | `.dark` 类策略，`<html class="dark">` 开启；令牌自动切换 |

### 控件尺寸（radix-nova 实际值）

真实数值以已安装文件为准（`apps/web/src/components/ui/button.tsx` 等），这里列出常用项供布局时对齐。**不要为了让某个元素“对齐”而给组件加高度类**；需要并排的自定义元素从这个表取值。

| 部件 | 尺寸 | 高度 | 用在哪 |
| --- | --- | --- | --- |
| `Button` | `size="xs"` | 24px | 表格内联操作、标签旁的小动作 |
| `Button` | `size="sm"` | 28px | 工具栏、表格行操作、密集面板、侧栏内动作 |
| `Button` | 默认 | 32px | 表单、对话框、页面主操作 |
| `Button` | `size="lg"` | 36px | 仅登录页等流程页的主操作 |
| `Button` | `icon-xs` / `icon-sm` / `icon` / `icon-lg` | 24 / 28 / 32 / 36px | 纯图标按钮，必须带 `aria-label`；与同行按钮等高 |
| `Input`、`InputGroup` | 默认 | 32px | 与默认 `Button` 同行 |
| `SelectTrigger` | 默认 | 与默认 `Button` 同行 | 由风格保证，不写高度 |
| `SidebarMenuButton` | 默认 / `sm` | 32px / 28px | 侧栏菜单项 |
| `Badge` | 默认 | 20px | 状态与标签；`size` 一律不写 |
| `Kbd` | 默认 | 20px | 快捷键提示 |
| `Spinner` | 默认 | 16px | 加载指示；行首用 `data-icon="inline-start"` |

### 圆角阶梯（后台随 `--radius: 0.75rem` 推导，灵动岛仍用 0.625rem）

| 层级 | 令牌 | 值 | 用在 |
| --- | --- | --- | --- |
| 控件 | `rounded-lg` | 12px | `Button`、`Input`、`Select`、`Alert`、`FramePanel` |
| 容器 | `rounded-xl` | 16px | `Card`、`Frame`、`Dialog`、弹层 |
| 小号控件 | `rounded-md` | 10px | `size="xs"` / `sm"` 的 `Button`、菜单项 |
| 徽章 | `rounded-sm` | 8px | `Badge` 默认；`radius="full"` 胶囊只用于计数与“新”标记 |

## 色板

全部定义在 `apps/web/src/index.css`。页面只使用 `bg-*` / `text-*` / `border-*` 形式的令牌工具类。

首次访问使用浅色和活力橙。另有品牌红、海洋蓝、孔雀青、紫罗兰、松林绿、玫瑰粉、琥珀金和石墨灰。明暗偏好与皮肤独立，原有显式选择保留。新增皮肤同步首屏脚本、`lib/theme.ts`、`index.css` 和首屏测试。

### 表面与文字

| 令牌 | 浅色 | 深色 | 用途 |
| --- | --- | --- | --- |
| `background` | `#ffffff` | `#141519` | 画布、工作区内嵌面板 |
| `card` | `#ffffff` | `#1b1c22` | `Card`、`FramePanel` 表面 |
| `popover` | `#ffffff` | `#202129` | 下拉、弹窗、菜单 |
| `muted` | `#f4f5f7` | `#23242b` | 次级底色：ghost 悬停、表头、`CardFooter`、`TabsList`、骨架屏 |
| `muted-foreground` | `#606978` | `#9298a6` | 说明文字、占位符、辅助标签 |
| `secondary` | `#eceff3` | `#26272f` | 次级按钮、次级徽章的底 |
| `foreground` | `#191d25` | `#e7e9ee` | 正文、标题、主文字 |
| `border` | `#e3e6eb` | `#2b2d36` | 分隔线、描边按钮、面板边 |
| `input` | `#cfd4dc` | `#34363f` | 输入框、选择框边框 |
| `ring` | 主色 | 提亮的标识色 | 键盘焦点 |
| `code` | `#f5f6f8` | `#111216` | 代码、密钥、日志块 |

白色画布和卡片用细边分隔，表头、工具区和地图模块使用中性底色。

### 品牌与侧栏

| 令牌 | 浅色 | 深色 | 用途 |
| --- | --- | --- | --- |
| `primary` | `#bf4900` | `#bf4900` | 主操作底色，白色文字 |
| `accent` | 12% 标识色混入卡片色 | 同左 | 高亮、发出的气泡、地图分区 |
| `accent-foreground` | 深色强调文字 | 浅色强调文字 | 选中导航和地图标题 |
| `sidebar` | `#edf0f5` | `#191c23` | 工作区外框与导航 |
| `sidebar-foreground` | `#242b36` | `#d9dfea` | 导航文字 |
| `sidebar-accent` | 卡片色 | 强调淡底 | 当前所在页 |
| `sidebar-hover` | `#dfe5ed` | `#2a303b` | 可点击导航项的悬停反馈 |
| `banner-*` | 深色渐变、浅色文字、双色光带 | 同左 | 登录页品牌区 |
| `mark-*` | 青蓝紫与深蓝圆心 | 冰蓝紫与亮色圆心 | 「合光」标志，登录页固定用深底版本 |

成员和管理员工作区的侧栏共用「合光」标志，展开时 30px，折叠时 28px。标志与登录页一样每 5 秒自动舒展、收拢并闪现四角星，系统减少动效时保持静止。

默认标识色为 `#f97316`，用于菜单色样。实色按钮使用更深的橙色，保证白字对比度。调整令牌时复核正文 ≥ 4.5:1，大字与图形 ≥ 3:1。

### 登录入口

- Web 登录页的「平台主页」与主题菜单并排，灵动岛不显示。宣传页导航和页脚复用登录页的「合光」标志。首屏标题与矢量动画分栏，窄屏改为上下排列。首屏的蓝紫光晕延伸到超级助理区，中段共用连续的主题背景，未来协作区逐渐过渡到深色页脚。顶部导航在首屏上方透明，滚动后使用主题底色。动画可手动暂停，离开可视区域、页面隐藏或系统减少动效时保持静止。交互演示标明模拟数据，未来构想注明尚未上线。
- 宣传页四张功能卡共用一处演示状态。指针悬停或键盘聚焦时，所在列通过外层布局的 `flex-grow` 平滑展开，桌面展开列与其余各列的可分配宽度之比为 5:1，收窄后仍保留功能名与简介。卡片本身沿用安装样式。触屏通过播放按钮切换，单列保持原宽度。卡片只加载当前功能的本地静音录屏，按 11:7 预留画面，展开时循环播放，移开即卸载。减少动效时显示静帧，播放失败时保留封面。展开卡片的「放大」按钮打开 Dialog，卡片暂停，放大窗口沿用当前进度并提供视频控件。关闭时交还焦点和播放位置。

- Web 登录页参照 ReUI Miro，使用「合光」标志、免费组件和本地矢量光带。桌面右栏宽 640px，团队名与账号密码表单居中，表单主操作使用前景色和背景色。左侧品牌区的能力卡片跟随主题，展示平台通用场景，不读取团队业务数据。低于 1024px 时改为顶部品牌横幅，隐藏轮播和消息渠道图标。灵动岛只显示紧凑表单。
- 品牌区以「企业智能协作平台」为主标题，标语排在下方。「合光」位于标题左侧，桌面端 56px，窄屏 48px。每 5 秒，四片弧面围绕固定的圆心舒展、收拢，圆点亮成四角星，高光随即扫过平台名。仅平台名使用渐变字。系统减少动效时标志和渐变字保持静止，强制颜色模式下用实色文字。
- 登录区的淡蓝紫色方格等距排列，向表单中心淡出。桌面端鼠标经过时，网线局部泛起涟漪，约一秒后恢复平直。窄屏、触屏操作和系统减少动效时保持静态，强制颜色模式下隐藏网格。
- 登录页的主题菜单仅显示「选模式」，登录后才提供「选配色」。卡片中的助手插画不加圆框。
- 两束光带分别以 11 秒和 14 秒为周期舒展起伏，离开可视区域时暂停。能力轮播每 10 秒前进一项，支持拖动、方向键和分页按钮。鼠标悬停、焦点进入轮播或页面不可见时暂停自动切换。系统减少动效时光带静止，轮播仅手动切换。

### 状态（ReUI 扩展令牌，取官方值）

裸色（`success`、`info`、`warning`）用于底、边、图标与圆点；同色底上的文字一律用对应的 `*-foreground`。

| 语义 | 裸色 | 文字色（浅 / 深） | 表达方式 |
| --- | --- | --- | --- |
| 成功 | `success` = emerald-500 | emerald-900 / emerald-600 | `Badge variant="success-light"`、`Alert variant="success"` |
| 信息 | `info` = violet-500 | violet-900 / violet-600 | `Badge variant="info-light"`、`Alert variant="info"` |
| 警告 | `warning` = yellow-500 | yellow-900 / yellow-600 | `Badge variant="warning-light"`、`Alert variant="warning"` |
| 危险 / 错误 | `destructive` = `#b42318`（深色 `#ff7b72`） | `destructive-foreground` = red-800 / red-600 | `Badge variant="destructive-light"`、`Alert variant="destructive"`、`Button variant="destructive"` |
| 反色 | `invert` = zinc-900 / zinc-700 | `invert-foreground` = zinc-50 | `Badge variant="invert"`，仅用于需要压住画布的计数 |

## 颜色用法规则

- **含义用语义令牌，身份才可用裸调色板。** 状态、强调、表面、文字都走令牌，并且尽量通过已经携带令牌的 `Badge` / `Alert` 变体。只有图表序列、头像、标签色这类“身份”允许裸调色板，且必须成对写深色（`text-violet-600 dark:text-violet-400`）。目前唯一的用例是通讯工作区的头像：身份色不写在页面里，而是登记为 `index.css` 中深浅色同值的 `identity-*` 令牌，这是“成对写深色”的唯一例外（见「通讯工作区」）；其余新页面不要引入。
- **浅色下不要用 `text-success`、`text-warning` 作正文。** 行内状态文字写 `text-success-foreground dark:text-success` 这类成对类。深色下 `info` 文字对比度不足 4.5:1：需要阅读的文字用 `text-foreground`，只给图标上色。
- **实色底上不用 `*-foreground` 以外的文字色，也不在实色 `bg-<state>` 上用 `text-<state>-foreground`。** 实色徽章与实色按钮自带正确的文字色。
- **状态色不外溢。** 不给 `Card`、`Frame`、图标底座随意加状态色；唯一的彩色块是徽章、提示条和对话框里的 `AlertDialogMedia`（红色淡底 + 垃圾桶图标）。
- 作战地图用 `map-soft` 分组，`map-title` 标识模块，条目悬停用淡底，选中用 `map-accent` 实色底。
- 安装版部件里写死的透明度带来三处对比度缺口，在 `index.css` 末尾按实测补齐，不改安装产物：浅色主按钮悬停改用实色的 `--primary-hover`，未激活标签页的前景提到 68%，深色 `--destructive` 提亮到 `#ff9f98`（静止 5.2:1，悬停态 4.1:1 仍记为遗留）。页面不要再覆盖这两类部件的颜色。
- 桌面端展开导航时，鼠标进入右边缘两侧各 20px 的范围即在中央显示一条中性色短竖线，移开即隐藏。拖动和双击复位仅在中央手柄生效。键盘聚焦时短线可见，可用左右方向键调整宽度。宽度偏好保存在本地，导航折叠和移动抽屉中不提供拖拽入口。
- 侧栏展开时，上一组末行到下一组标题区域之间留 12px，组内菜单间距 4px。侧栏导航隐藏滚动条，内容溢出时仍可滚动。展开时「运营看板」行末显示「待建设」徽章。侧栏当前页使用加粗文字、强调色图标和独立底色。悬停使用 `sidebar-hover`，展开和切页遵循减少动效偏好。
- **壳层的四样东西各在其位，不新增第二处入口。** 侧栏左上角是管理员配置的团队名称（默认「服务经理智能团队」）（`Brand` 的 `compact` 形态：单行标题与图标等高居中，不带副标题）；页面左下角是账户入口（`AccountMenu`，`SidebarMenuButton size="lg"`，头像和显示名单行居中，最右侧为横向三点。桌面菜单向右展开并对齐底边，移动侧栏内向上展开）；平台搜索独占工作区名称下方一行，侧栏收起时只显示搜索图标，管理员不显示平台搜索。启用超级助理的成员在账户上方看到常驻卡片，侧栏收起时显示猫咪头像。顶栏左侧是面包屑，右侧依次为作战地图和图文按钮「切换主题」。管理员仅显示主题切换。账户菜单顶部用头像、显示名和角色徽章标识身份，登录账号单独一行。登录页、检查登录态、首次改密门禁与浏览器标题使用同一个团队名称。
- **深色模式逐项检查。** 令牌会自动切换；任何手写颜色都要同时看两种主题的对比度（正文 ≥ 4.5:1）。
- **彩色底上的文字不用透明度。** 实色按钮、侧栏选中态、品牌横幅上的字一律不透明；需要弱化层级时换更小的字号或换成中性色文字，不要降低透明度。

### 超级助理

- 常驻入口使用紧凑的双层 `Frame`，强调淡底与导航区分。标题栏放成员自定义的名称、聊天入口与心情徽章，名称留空显示「超级助理」。下方为可互动的金渐层插画和近 28 天的个人对话热力图。热力图沿用当前皮肤色，悬停、触屏和键盘均可查阅轮次。插画使用固定的 `--cat-*` 身份色。仅小猫在空闲时播放洗脸、进食、跑跳和打盹的分段动画，任务开始时切换为思考，减少动态效果时静止。
- 心情徽章用小气泡做装饰，文字静止。对话使用非模态 `Dialog`，标题和细边跟随皮肤，正文用浅强调色与中性底色混合，输入区使用卡片底色。打开时从猫咪中心沿短弧展开至目标矩形，耗时 300ms。减少动态效果时气泡静止，窗口仅淡入。浮动时按用户设置的矩形定位，限制在视口内。拖动标题移动，四边和四角缩放，键盘焦点落在对应位置时用方向键操作。双击标题栏空白处切换全屏，操作按钮独立响应。全屏时对话窗取消圆角和外边距，铺满可视区域，背景工作区不可交互。全屏与最小化不覆盖浮窗偏好。
- 全屏会话栏使用侧栏双行按钮，主会话置顶，其他会话按最近对话排序。会话行与搜索框同宽，删除放在右键菜单内。搜索框用画布底色和放大镜区分，列表滚动到底部时继续加载，搜索范围包括标题和各段消息原文，匹配消息时显示对应摘要。助理正文和数字员工共用 Markdown 排版，用户消息保留原文。发送时输入区保持底色，停止按钮用实心方块和旋转进度环，减少动态效果时保留静态图标。临时只读在设置中开启，开启后输入区显示状态。

### 个人笔记

- 目录居中，最大宽度 1152px。搜索框最大宽度 288px，与类型筛选靠左，「归档库」和「新建笔记」依次靠右，窄屏收起默认筛选文字。目录使用单列小号 Card，整卡链接和右下角的「更多操作」按钮分别响应点击，窄屏使用简短日期，保留「更多操作」文字。笔记信息 Dialog 内可修改标题和简介、归档或恢复，删除通过 AlertDialog 再次确认。新建在目录上打开 Dialog，标题、模板搜索和关闭按钮在同一行垂直居中。分类页签和模板列表隐藏滚动条，保留横向和纵向滚动。分类下方使用预览卡片网格，宽屏四列，平板三列，手机两列。
- 文档标题和正文共用居中阅读列，沿用优秀实践正文排版。编辑时以插入光标指示焦点，选中文字时显示浮动格式栏，窄屏用图标代替段落类型名称。文字高亮使用五种固定荧光笔色，选色预览和正文共用主题样式。桌面悬停段落显示加号和六点手柄，拖动时淡化源块并标出落点。编辑表格时在表格上方提供行列操作。段首输入 `/` 展开跟随光标的分组命令菜单，使用 Command 和 IconTile 显示图标、说明及 Markdown 提示。键盘焦点保留在正文，方向键选择，回车插入，Esc 关闭。桌面右侧用短线标示可跳转的章节，悬停展开完整大纲。白板编辑区由 Excalidraw 处理图形、工具和缩放，明暗模式跟随平台。白板内部用局部样式适配绘图工具条和视口网格。导航、素材和最近修改位于右侧可收起面板，窄屏改为抽屉。模板图形的颜色属于可编辑的画布内容，预览按原图显示。除思维导图外，白板模板使用原生框架，卡片预览与编辑器共用图形坐标和连线。画布之外所有控件使用后台已有组件。

### 轻量应用工作区

- 目录页签与短搜索、分类、新建入口共用工具栏，内容区不重复顶栏标题。两个页签的工具栏与卡片共用居中的 1152px 最大宽度，最多三列，窄屏自动减少列数。分类放在右上角，类型、网页版本和更新时间放在用途下方。标题下在「我的应用」显示共享状态和草稿提示，在「应用市场」显示共享人。「我的应用」卡片底部仅放「进入应用」及紧邻右侧的「…」按钮。菜单提供编辑信息、开发应用、共享、复制链接和删除应用，按可用状态显示，删除须二次确认且不可撤销。只有存在未到期旧应用的作者才看到列表下方的「恢复旧应用」入口。市场卡片不展示编辑或开发入口。字段数量和提交状态不放在目录。新建与编辑基本信息共用图标选择、配色、上传预览和恢复默认操作。默认和预设图标通过图标底座的身份色展示作者选择的颜色，未指定时跟随主题。图片保留原色。未上传时提供下载模板和上传入口。网页开发弹窗集中管理文件、版本和基本信息，旧表单字段只在表单详情维护。进入网页后保留顶栏与侧栏，面包屑可回目录，主区域无内边距和宽度上限，网页自行滚动。
- 仅 `pages/admin/shared-apps/WebAppFrame.tsx` 可使用原生 iframe 作为浏览器隔离边界。只开放脚本权限，禁止同源访问，内容使用受限的 srcDoc。创作者交付的独立 HTML 及离线模板不依赖后台组件或登录状态。

### 通讯工作区

- 对话采用通栏布局：保留工作区顶栏和平台侧栏，联系人与消息使用独立滚动区，不重复叠加页面标题、宽度上限和面板外边距。
- 消息用 `Message` / `Bubble`，发送者用 `outgoing` 与 `outgoing-foreground` 区分，接收者用 `muted`。头像使用 `identity-*` 与 `identity-foreground` 识别联系人。头像为跨主题的身份配色，不用于操作或业务状态。
- 联系人头像身份色跨皮肤固定。发送气泡使用当前皮肤的淡底和正文色。
- 发送气泡使用 `variant="default" align="end"`，在主题层统一映射到 `outgoing` 与 `outgoing-foreground`。

- **名册按助手组织**（`pages/admin/digital-employee/EmployeeContacts.tsx`）：每位助手一行——`identity-*` 头像、名称、未读优先的回复摘要与跨会话最新回复时间；点行打开它最该处理的一段会话，中栏聊天，右栏显示当前助手全部会话，宽度不足 1280px 时由会话头打开 `Sheet`，会话行首行显示标题和时间，第二行显示摘要，右侧优先标记「进行中」或「出错」，其余未读会话显示「未读」。未读保留流光边框。会话列表隐藏滚动条，仍可滚动。左栏助手摘要旁显示「输入中」（`info-light`，同时待答时用 `outline`），异常原因仅在聊天区显示。右键菜单打开时高亮目标行。名册行高由内容决定（`h-auto` 加一个 `min-h-*`），不写固定高度、内边距与字号类。名册和名册搜索仅显示已启用的助手，电脑暂时离线时仍保留助手行。
- **分组与搜索**。个人分组使用 `Collapsible`，固定助手排在分组前。名册放大镜和会话操作菜单分别提供全局搜索与会话内搜索，复用同一个 `Dialog`。结果行沿用会话行的布局，突出匹配内容，选中后滚动到消息并短暂高亮。
- **消息操作**。引用和分支按钮放在已完成消息下方。引用摘要显示在输入框上方，允许单独移除，带箭头的引用可跳回原消息。会话分支弹窗用缩进显示父子层级，标记当前会话并提供分叉点定位。助手上报的执行过程默认收起，展开后按顺序列出动作、文件名与状态，已上报的差异可单独展开，用加减号和语义底色区分增删。会话菜单的「导出会话」子菜单可选 Markdown、PDF 和 JSON。
- **助手头像**使用身份色，内置图形随等待、思考和完成状态变化，离线或系统减少动效时停用内置动画。名册和当前对话的头像右下角用带描边的圆点表示连接状态。助手启用且电脑在线时显示绿色，离线、停用或状态未知时显示灰色，重新检测时灰点轻微呼吸。悬停显示原因。聊天区在助手回复旁显示头像，历史消息不附加连接状态，最终耗时放在正文上方。
- **状态标注**。名册行和会话头不再重复显示「在线」「离线」「已停用」徽章。保留「共享」、待答和运行等工作状态。输入区说明离线或停用原因，离线时已有的草稿仍然可见。
- **会话头**：头像、助手名、可选的工作状态徽章、会话标题（弱化的第二行），不把标题再作为大标题重复。标题行右侧依次放会话操作、模型、新建会话、会话侧栏开关。模型和新建会话按钮统一用 `secondary`、`sm`，模型菜单用强调底色和加粗文字标识当前模型。有多个来源时先选服务商，只有一个时直接列模型。选思考深度后一次保存，无档位时点「使用此模型」。发送按钮旁常驻上下文圆环，悬停预览、点击固定 Popover，未知用量保持空心。左侧提问刻度常驻加长当前轮，当前与悬停刻度跟随皮肤。数字员工工作区使用当前皮肤强调色、头像同色系的发送文字和后台统一字体，消息列表居中，桌面侧栏可拖动。重命名用 `Dialog` 加单行输入，删除走「危险确认」的 `AlertDialog`（`pages/admin/digital-employee/ConversationDialogs.tsx`）。
- **失败与停止后的重试**：只在会话最后一条助手回复是失败或被停止时，在该消息下给 `Button variant="ghost" size="xs"`（`RotateCcw` 图标）「重试」；点击把这一轮的用户原文按正常发送重发一轮（新的 `clientMessageId`），服务端的停用、离线、限额与幂等校验照旧生效。发送中、运行中、助手不可用时禁用；更早的失败回复留在记录里，不再提供重试。
- **复制可用且可导出对话**：单条回复的复制按钮与「会话操作 → 复制对话」都走 `copyText`（`apps/web/src/lib/clipboard.ts`），不直接使用 `navigator.clipboard`，内网 IP 的 http 页面也能复制，失败时提示手动选择文字；「复制对话」把当前会话导出为 Markdown（标题行，按时间的我 / 助手正文与已回答的提问），跳过运行中、失败占位与中断提示，没有可带的正文时不写剪贴板并提示。
- **跨会话进展提醒**：其它会话处于运行中或等待回答时，前台列表刷新从 30 秒缩到 5 秒（后台标签页不加速）；别的会话离开运行态时用 `sonner` 弹一条提示（「已回复」「在等你补充信息」「这一轮没有完成」）并带「查看」直达。按会话、状态与最后回复组成的键去重，当前正在看的会话不提醒。
- **开始使用清单**：没有任何助手且加载完成后，用 `EmptyState` 标题「开始使用数字员工」承载三步有序列表（接入你的电脑、准备 Agent、新建并启用助手），每步有编号、状态徽章（未开始 `outline`、待处理 `warning-light`、已完成 `success-light`）与直达按钮；清单只读一次现有工作区视图（`/api/admin/acp/workspace`），不触发环境检测或任何目标机 RPC，取不到时回退原有空态链接。已有可用共享助手时把对应步骤计为完成，不误导再建个人助手；加载中铺骨架。
- **助手管理**：三个页签最大宽度 1216px，沿用 Flowly、Mesh 的紧凑操作与状态分层，允许按任务组织多张卡片。小号按钮承载常用动作，纯图标操作带可访问名称，低频与破坏性操作放在菜单。环境检测使用独立 Dialog，关闭后恢复列表焦点。
- **我的助手**：Frame 和 DataGrid 按助手名称、助手描述、执行引擎、启用状态、模型列表、对话数量、操作总览排列，操作居中。左侧放搜索和筛选，右侧放新增助手。窄屏把同一行信息按名称和开关、描述、执行引擎和对话数量及模型入口、行内操作排列。执行引擎用官方图标与名称标识。已有模型目录显示「共 N 个模型」，待同步时显示「待读取」。右侧 Sheet 按供应商分组，默认模型排在最前。电脑异常和待答数量显示在对应助手旁。可管理的 ACP 助手提供「进行对话」「配置助手」「测试连接」「删除助手」，删除二次确认。同事共享的助手为只读。对话数量按本人保留的会话计数，含归档。列表下方有 7、30 天以及自选日期的对话统计，完成率标注样本数。
- **我的电脑**：连接异常且影响已启用助手的电脑排在前面。搜索与筛选靠左，「添加电脑」靠右。列标题为电脑名称、连接状态、关联助手和操作。居中的操作列直接提供环境检测、编辑信息和更多操作，默认、重新配对、升级和移除在更多操作内。连接异常从状态列排查；悬浮关联助手数可看名单、状态和电脑最近通信，点按可查看设备详情和七日在线率。空间不足时逐行纵向排版。
- **我的通道**：已配置来源优先排列当前连接异常，其次是最近一次处理失败或队列已满；「待关注」筛出这些通道。来源卡片在名称下优先显示持久化的最近处理结果和时间，运行状态和处理助手随后展示。仅有历史受理量时显示「暂无处理明细」，重启时尚未确认的处理显示「结果未确认」。底部的近七天受理量打开对应通道的 7 天消息量趋势。异常提供与原因对应的恢复入口，卡片直接提供配置和测试。筛选靠左，添加靠右，筛选前后保持卡片列宽。「添加通道」打开右侧来源抽屉，停用经 AlertDialog 确认。电脑和通道的历史图位于清单下方，可切换 7、30、90 天和单项资源，未观测日期留空。手机默认收起逐日图，从清单下钻时自动展开。
- **助手管理深链**：`/assistants`、`/assistants#computers` 和 `/assistants#channels` 分别打开三个页签，刷新保留当前页签。往返时保留各页签的筛选、统计周期和滚动位置。`/assistants#new` 打开「新增助手」后清掉锚点。自有助手离线时，聊天区的「查看电脑连接」用 `/assistants#computers/<设备标识>` 定位本人设备，刷新保留定位，「查看全部」清除定位。共享使用者看到联系所有者的提示。未知锚点不动作，深链只读取当前成员已有权限的电脑列表。
- **共享开关与后果提示**：`AcpShareControl` 在 `workspace.sharingEnabled` 为真或 `profile.canShare` 为真时显示；开启前在两步确认区说明：全体成员可以在「数字员工」里和这个助手对话，助手仍运行在你的电脑上、使用你的 Agent 登录，需要授权的操作照旧一律自动拒绝。管理员与纯 Bearer 不显示开关（一律「仅所有者可共享」）；共享的助手在「助手管理」列表标「已共享」，只读视角不出现「测试连接」。
- **只读态**：助手停用或已被所有者取消共享时，输入区换成一条 `Alert variant="warning"`（「这个会话只能查看」加原因），不放一个禁用的输入框；自己的助手附「去助手管理」。
- **排队发送**：输入区两侧按钮靠下，助手完成后一次展示正文，正常回复下方仅显示时间与复制。运行时 Enter 默认排队，菜单可选队首或立即插入，上方展示按顺序排列的多条待发消息（`Card size="sm"`，`role="status"`），可编辑、可移除；本轮正常结束后自动发出，被停止或失败的一轮不自动发，卡片里如实说明。
- **接续说明**：平台为新开的助手会话接续了此前的对话时，在那条回复下方用一条 `Marker`（`History` 图标，`text-xs`）标注「已为助手接续此前 N 轮对话的上下文」，不做成气泡。
- **刷新不丢上下文**：输入到一半的内容按会话存 `sessionStorage`，当前会话写进地址栏 `?c=<会话 id>`；刷新或从别的页面回来仍在同一段会话，窄屏下地址栏点名了会话就直接打开这段对话。再次点侧栏「数字员工」回到名册首页。

### 业务状态映射

同一业务含义在所有页面用同一个变体，不再各页自定。先看徽章出现在哪里：列表里逐行重复的状态，和页面上只出现一次的结果性提示，用的是两套规则。

| 业务含义 | 单处的结果性提示 | 列表里逐行重复的状态 |
| --- | --- | --- |
| 正常、在线、已上线、已启用、已通过、已完成、已回复 | `success-light` | `outline` |
| 信息、同步中、草稿 | `info-light` | `outline` |
| 待处理、降级、即将过期、已下线、待修改密码 | `warning-light` | `warning-light` |
| 失败、离线、已禁用、错误、异常、黑名单 | `destructive-light` | `destructive-light` |
| 管理员、当前用户 | `primary-light` | 角色是事实标签，用 `outline` |
| 来源、类型、范围、ID、版本、数量、环境 | `outline` | `outline` |

- 一列里十行有九行相同的状态不需要颜色：颜色只留给需要被看见的少数行（待处理、失败）。`success-light`、`primary-light`、`info-light` 因此不进入逐行重复的列表列，只用于“创建成功”“已检测到”这类只出现一次的结论。
- 映射函数集中放（会话页在 `sessions/sessionsFormat.ts`、`sessions/sessionsFlow.ts`），不在页面里各写一套三元表达式。
- 一行最多一个彩色徽章；其余用中性 `outline` 或直接写成文字。

## 排版

| 角色 | 写法 | 用在哪 |
| --- | --- | --- |
| 页面标题 | `<h1 className="text-lg font-semibold tracking-tight">` | 每页一个，位于页头左侧 |
| 页面描述 | `text-sm text-muted-foreground`，与标题 `gap-0.5` | 页头标题下，一句话 |
| 区块标题 | `FrameTitle` / `CardTitle`，**不写尺寸类** | 面板标题栏 |
| 卡内节标题 | `<h3 className="text-sm font-medium">`，所在 `<section>` 用 `aria-labelledby` 指向它 | 一张 `Card` 里的两节以上内容 |
| 区块描述 | `FrameDescription` / `CardDescription` | 面板标题下 |
| 正文 | `text-sm` | 表格内容、表单、说明 |
| 辅助信息 | `text-xs text-muted-foreground` | 时间戳、计数、字段说明 |
| 关键数值 | `text-2xl font-semibold tracking-tight tabular-nums` | 概览卡片里唯一的焦点数字 |
| 技术字段 | `font-mono` | ID、密钥、日志、代码；不用于普通正文 |
| 长文阅读区 | 正文 `text-base leading-7`，节标题 `text-xl` / `text-lg font-semibold tracking-tight`，文章标题 `text-2xl font-semibold tracking-tight` | 用于个人笔记文档与开放社区「优秀实践」的帖子正文与标题：阅读页与编辑器共用一份排版（`postContentStyle.ts`），不用于其它页面 |

字重只用 `font-medium`（控件、标签）与 `font-semibold`（标题、关键数值）；不用 `font-bold`、不用全大写、不给标题加字距。数字一律 `tabular-nums`，页面里统计数字用 `.font-numeric` 保持等宽对齐。

## 间距

4px 网格，间距写在父容器的 `gap-*` 上。

| 关系 | 取值 |
| --- | --- |
| 图标与文字、按钮与图标 | `gap-1` 到 `gap-1.5` |
| 同一行内的元素 | `gap-2` |
| 同一组内的元素 | `gap-3` 到 `gap-4` |
| 区块与区块之间 | `gap-6` |
| 标题到描述 | `gap-0.5` |
| 页面外边距 | 工作区内边距由壳层统一提供，页面自己不再加外边距 |

自定义并排元素（标签、触发器、装饰块）的高度与圆角取自同行的控件：与默认 `Button` 同行用 32px / 12px，与 `size="sm"` 同行用 28px / 10px。弹层与抽屉里的 `Frame` 用 `spacing="sm"`，密集数据面板也可用 `sm`；`xs` 与 `lg` 需要说明理由。

## 容器层级

| 容器 | 用途 | 结构 |
| --- | --- | --- |
| `Frame` | 数据与操作面：表格、列表、工具面板、需要标题栏与页脚的区块 | `FrameHeader`（标题、描述，右侧放动作）→ 一个或多个 `FramePanel` → 可选 `FrameFooter` |
| `Card` | 有界区块：概览指标、独立表单、登录卡、对话框里的分组 | `CardHeader` → `CardContent` → 可选 `CardFooter` |
| `Empty` | 空状态 | 标题、一句话、一个主操作 |

- 一屏尽量只用一种容器家族。既有指标又有表格时：指标用 `Card`、表格用 `Frame`。`Card` 与 `Frame` 不互相嵌套。
- 同一屏加框的块（`Card`、`Frame`、`Alert`）以两个为上限，弹出的提示条与对话框不计。运营看板使用 Signal 首页源码及其布局、图表、交互和示例数据，文案汉化，圆角采用 Tempo 的 0.625rem 基准。项目总览采用专用布局，顶部为项目指标、完成趋势、近期交付三张等高概况卡，下方是通栏项目进展清单。容器变窄时先将指标独占一行，再将图表改为单列。项目数只影响清单与分页，跟进、待办、风险、单日交付与更多统计在对话框中查看。一列里连续两张以上的 `Card` 合并成一张，用卡内节标题分隔；静态说明写成 `p.text-xs.text-muted-foreground`，不拿 `Alert` 当说明文字的容器。
- 「项目任务」桌面用两个等高的 `Frame`，左侧是可折叠、可搜索的项目清单，右侧将项目标题、摘要和任务工具栏分层。负责人、目标日期、里程碑和任务进度横排四列，空间不足时排成两列。详情用 Popover 展示，下方用 ReUI Data Grid 呈现两级任务。展开与完成控件共用首列，只有任务名一列按层级缩进。优先级、日期和状态居中，进度条等宽，百分比右对齐。视图切换居左，搜索、筛选和新建居右，列表在可用高度内滚动。「我的任务」保留截止时间分组和时间轴。窄屏将项目清单收进 `Sheet`，表格空间不足时把状态和日期等字段移到任务名下。
- 面板永远是 `Frame` 或 `Card`，不是带 `rounded-* border bg-card` 的 `div`。
- 槽位（`CardHeader`、`CardContent`、`FramePanel`、`DialogHeader`、`DialogFooter` 等）不写内边距类，密度由容器控制。通栏网格例外：`Frame` 里的 `data-grid`、甘特图、个人任务清单和项目日历外层写 `<FramePanel className="p-0">`。
- 密度：操作面默认用默认密度；筛选行里的控件一律默认尺寸（与输入框同高），只有表格行内的操作用 `size="sm"`；信息密度高的面板用 `Card size="sm"` 或 `Frame spacing="sm"`。

### 工具栏与筛选行

- 同一行的控件必须同高：`Input`、`InputGroup`、`SelectTrigger`、`ToggleGroup`、`Button` 并排时全部用默认尺寸（32px）。`Input` 没有 `size` 参数，所以一行里只要出现输入框，其余控件就不写 `size="sm"`。
- 筛选条件就地排布（搜索框、状态选择、类型切换），两三个条件不用 `@reui/filters`——官方文档明确它是给大量条件的场景用的。
- 分页用 `DataGridPagination` 的默认尺寸，不单独把每页行数与页码按钮改小。

## 组件规则

### 按钮

- 每个区域一个主操作（`variant="default"`），其余次要动作用 `variant="outline"`，行内与表格里的动作用 `variant="ghost"`，危险动作用 `variant="destructive"`。没有“第二个红色按钮”。
- 尺寸按位置选：与输入框、选择器同行的按钮用默认尺寸；表格行操作与整行只有按钮的工具行用 `size="sm"`；表单、对话框、页头主操作用默认；`size="lg"` 只用于登录等流程页。
- 图标放在按钮内不写 `size-*`（控件会定尺寸）；纯图标按钮用 `icon-sm` / `icon` 并写 `aria-label`。图标在文字左边：`data-icon="inline-start"`。
- 提交中把图标换成 `<Spinner data-icon="inline-start" />` 并 `disabled`，不要只变文字。
- 不存在实心红的危险按钮：危险确认按下面的 `AlertDialog` 范式表达。

### 徽章

- 状态徽章用 `<tone>-light`，中性标签用 `variant="outline"`，并且**总是显式写 `variant`**（省略会得到实色品牌底）。
- 不写 `size`（默认 20px），计数与“新”标记需要胶囊时写 `radius="full"`。
- 中性徽章紧跟标题或文字之后，不用 `ml-auto` 推到行尾。

### 提示条

- 页面级消息（登录失败、操作结果、不可恢复的错误）用 `@/components/reui/alert` 的 `Alert`，变体 `info` / `success` / `warning` / `destructive`，内部用 `AlertTitle` + `AlertDescription`；需要操作时放 `AlertAction`。
- 表单字段的错误用 `FieldError`，不要为单个字段弹 `Alert`。

### 危险确认

不可逆操作（删除、重置、撤销全部改动）必须用 `AlertDialog`：

```tsx
<AlertDialogContent size="sm">
  <AlertDialogHeader>
    <AlertDialogMedia className="bg-destructive/10 text-destructive">
      <Trash2Icon />
    </AlertDialogMedia>
    <AlertDialogTitle>删除助手？</AlertDialogTitle>
    <AlertDialogDescription>删除后无法恢复，正在运行的任务会立即中断。</AlertDialogDescription>
  </AlertDialogHeader>
  <AlertDialogFooter>
    <AlertDialogCancel variant="ghost">取消</AlertDialogCancel>
    <AlertDialogAction variant="destructive" disabled={pending} onClick={...}>
      {pending ? <Spinner data-icon="inline-start" /> : <Trash2Icon data-icon="inline-start" />}
      删除
    </AlertDialogAction>
  </AlertDialogFooter>
</AlertDialogContent>
```

`size="sm"` 时页脚是等宽的两列，只放两个按钮；进行中不可关闭。

### 表格

- 会排序、筛选、分页或勾选的表格用 `@reui/data-grid`（`useTable` + `dataGridFeatures` + `DataGridTable` + `DataGridPagination`，放在 `FramePanel className="p-0"` 里）；服务端分页设 `manualPagination` 并把总数同时传给 `rowCount` 与 `recordCount`。
- 成员知识库详情的文档表格直接放在目录旁的内容区，使用紧凑的 Data Grid 和行分隔线，省去外围 Frame。窄屏按文档逐行展示。
- 纯展示的短列表用 `Table`（`TableHeader` / `TableBody` / `TableRow` / `TableHead` / `TableCell`），放在 `Frame` 或 `Card` 里。
- 表头不写字号、颜色、字重覆盖类，也不加底色：`Table` 与 `data-grid` 各自的默认表头就是外观基线。
- 行操作用 `variant="ghost" size="sm"` 的文字按钮或 `size="icon-xs"` 的图标按钮，对齐行尾；超过两个操作收进 `DropdownMenu`。
- 状态列用徽章；ID、密钥列用 `font-mono text-xs`；数值列右对齐并 `tabular-nums`。
- 表格在 `Frame` 内横向滚动，永远不让整页横向滚动。账号列表在 1024px 以下逐行重排，同一组操作按钮只渲染一次。电脑与助手表无数据时隐藏表头与横滑提示。
- 助手管理、事件中枢和消息推送使用 `WorkspaceTabs`。首次加载跟随页面入场，切换时仅活动面板播放 200ms 过渡，遵循系统减少动效。
- 事件中枢与开放社区的顶部导航共用 `TabsList` 默认变体。窄屏优先保留完整的标签文字，空间不足时只在标签区域内横向滚动。

### 表单

- 结构固定为 `Field` → `FieldLabel` → 控件 → 可选 `FieldDescription` / `FieldError`；`FieldGroup` 负责间距。
- 标签在上，一句话说明在控件下方；必填项在标签后加 `RequiredMark`（红色星号），选填项不标，默认值写进说明；错误用 `FieldError` 就近表达。
- 一个表单一个主操作；按钮行放在 `DialogFooter` 或 `CardFooter`，取消在左（`variant="ghost"`），主操作在右。
- 弹层与筛选行里的表单控件都用默认尺寸。

### 弹层

- 表单与设置用 `Dialog`（点遮罩可关）；必须回答的确认用 `AlertDialog`；侧滑用 `Sheet`；轻量选择用 `DropdownMenu` / `Popover`。
- `DialogContent` 的宽度用 `className` 上的 `sm:max-w-*` 表达，不改圆角与内边距；登记过的例外只有作战地图详情（通栏表头、正文贴边滚动）。
- 没有 `DialogTrigger` 的受控对话框，`DialogContent` / `AlertDialogContent` 从 `@/components/dialog-content` 取：它在安装版之上补了“关闭后把焦点交还给打开它的元素”，即使首个字段带 `autoFocus` 也记得住触发元素。触发元素不可用时（深链直接打开，或触发它的那一行已经不在页面里）交给 `returnFocusTo` 返回的元素。只有要自己决定焦点去向时才直接用安装版，并写出 `onCloseAutoFocus`。
- 对话框默认限制在视口内（最高 `100dvh - 2rem`），内容超出时整体滚动。长表单需要固定标题和操作区时，`DialogContent` 用 `flex flex-col overflow-hidden`，头尾放在滚动区外，正文用 `min-h-0 flex-1 overflow-y-auto overscroll-contain`。
- 含表单控件的独立滚动正文给焦点环和错误环预留至少 4px。正文与标题、页脚同栏对齐时，在正文容器上用 `-mx-1 px-1 py-1`。用 `FieldGroup` 作正文时同时写 `w-auto`，让滚动区向两侧等量展开。已有足量内边距的正文沿用原间距。滚动容器会裁切越界的 3px 焦点环，控件的宽度、焦点和错误样式由原组件提供。
- `ui-conventions.test.ts` 会检查对话框和抽屉里的滚动表单，基本样式和响应式覆盖都要保留这 4px。`npm test` 和云端发布前都会运行这项检查。文本框自身的文字滚动不受这条约束。
- 在桌面和 390px 窄屏用 Tab 走到首尾控件，检查两侧、首尾的焦点环和错误环是否完整，底部操作是否可见。校验失败时焦点回到首个错误控件，错误文字与控件一同滚入视野。
- 所有可关闭的弹层支持 `Esc`；打开时焦点进入首个字段或标题，关闭后回到触发元素。

「新增助手」在视口内保持弹窗高度、标题与页脚稳定，正文和目录树可滚动并收起滚动条。已检测到的 Agent 显示「连接正常」，重检期间保留单选项位置。在线电脑只有一个可用 Agent 时自动选中。选中另一台电脑后，按该电脑重新推荐目录。点「浏览」或在工作目录输入框按 Enter 只读取目录，创建由页脚提交。

助手管理的详情抽屉顶部放对象和当前状态，正文独立滚动，操作固定在底部。助手先显示待答、失败会话和本人统计，电脑先显示影响范围和设备采样，通道按来源接入、消息处理分组。详情打开时聚焦标题，避免图表自动弹出提示或手机键盘遮挡。编辑有改动时，退出前允许返回继续填写。

### 三态

每个数据区域自己负责三态，不用整页一个转圈：

| 状态 | 写法 |
| --- | --- |
| 空态 | `Empty`：一句标题、一行说明、一个主操作；没有可做的操作时只留文字 |
| 加载 | 按真实布局铺 `Skeleton`（表格用骨架行，表单用骨架字段），首屏之外的小刷新可用 `Spinner` |
| 错误 | 就地的 `Alert variant="destructive"` 加一个“重试”按钮（`variant="outline" size="sm"`） |

按钮内的加载态用 `Spinner data-icon="inline-start"`。加载与错误消息通过 `role="status"` / `aria-live` 播报。

## 动效

- 安装好的组件自带动效，不要重复声明，也不要关掉。
- 自己写的交互只有两种：悬停与按下用 `transition-colors`；内容揭示用 `duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]`，只动 `transform` 与 `opacity`，最长 300ms。
- 不用 `transition-all`，不弹跳、不回弹过度、不做缩放到 0 的入场；每个视图最多一个入场动画（页面切换的淡入上移由壳层的 `.admin-page-enter` 提供，页面里不再加）。
- `prefers-reduced-motion` 已在全局样式里降级为无动画。

## 响应式

- 390px 宽度下不出现整页横向滚动：栅格降为单列、侧栏降为抽屉、侧列堆叠；所有会收缩的父级写 `min-w-0`，单行标签写 `truncate`。
- 页头与工具栏在窄屏保持可用：动作换行（`flex-wrap`）或收进菜单，不隐藏也不截断文字。
- 表格在 `Frame` 内部横向滚动；`KPI` 行用 `grid-cols-1 sm:grid-cols-2 xl:grid-cols-4`。
- 触屏下输入框字号保持 16px（全局样式已处理），避免聚焦时页面放大。

## 可访问性与中文文案

- 交互元素都可达且有可见焦点环（不要去掉 `outline` / `ring`）；图标按钮、仅数字按钮必须写 `aria-label`，装饰性图标写 `aria-hidden`。
- 当前路由链接写 `aria-current="page"`；异步播报用 `role="status"` 或 `aria-live="polite"`。
- 非提交按钮一律 `type="button"`。外链 `target="_blank"` 必须带 `rel="noopener noreferrer"`。
- 中文文案用全角标点，句末不加句号（完整说明句除外）；中英文与数字之间留一个空格（如“3 个助手”“ACP 主机”）；不用感叹号，不用“您”，语气平实。
- 错误与提示说明“发生了什么、接下来做什么”，不堆砌错误码；需要排查的细节放辅助信息或日志区。

## 实现指引

```bash
npm run reui -- add @reui/<name>     # 安装 ReUI 原语（自动归位到 apps/web/src/components/reui/）
npm run reui -- add <name>           # 安装 shadcn 标准组件（radix-nova 风格）
npm run reui -- add <name> --dry-run # 只看会写入哪些文件、增加哪些依赖
npm run typecheck && npm test && npm run build
```

- **安装只用项目命令。** 该命令绕开公司代理并保持证书校验，使用锁定的 CLI 版本，并把文件归位到 `apps/web/src/`；同名文件一律以注册表为准覆盖。不要直接运行 `npx shadcn add`，也不要 `npm install @reui/...`（那是他人的同名包）。根 `tsconfig.json` 的 `paths` 是 CLI 解析 `@/` 别名的依据，不能删除。
- **装之前先读真实 API。** 参数、变体和尺寸只认三处：已安装的组件源码、`.agents/skills/reui/` 的规则、官方文档的 Markdown 版。没有在源码或文档里读到的 prop、变体或 `@reui/` 名称一律不得凭印象编写。
- **该由谁承载就由谁承载。** 会排序、筛选、分页或勾选的表格用 `@reui/data-grid`，纯展示的短列表用 `table`；条件很多的筛选栏用 `@reui/filters`（两三个条件不用，见「工具栏与筛选行」）；弹窗用 `dialog`，不可逆操作必须用 `alert-dialog` 确认；消息提示用 `sonner`；面板用 `frame`（数据与操作面）或 `card`（有界区块）。不用 `div` 加圆角和边框手写面板，不手写表格、弹窗或 Tabs。
- **只用免费内容，底层不重复造。** 原语与 `c-*` 示例免费可用。唯一例外是用户指定的本地 Signal 首页，依赖随模板隔离在 `apps/web/signal/`，保留原许可，样式仅作用于看板和对应浮层。看板从指标卡开始，不显示环境选择和连接数据源按钮，侧栏与顶栏继续使用平台组件。其余页面不引入需要 License 的 Pro Blocks、Icons、Templates。图标沿用 Lucide（`components.json` 的 `iconLibrary`），底层原语沿用 Radix，消息提示沿用 Sonner。
- 写界面前的顺序：读 `.agents/skills/reui/SKILL.md` → 按其要求先写出七行计划（表面、原型、容器家族、密度、区域、三态、动效）→ 读已安装组件源码确认 API → 实现 → 跑检查。
- 官方文档的 Markdown 版：在组件页地址后加 `.md`（`https://reui.io/components/<name>.md`），每页都列出适用场景与全部示例。
- ReUI MCP（`https://mcp.reui.io`，免费但需 ReUI 账号登录授权）提供 `search`、`get_component`、`validate_usage`、`get_examples` 等工具；是否启用由维护者在 `.zcode/config.json` 的 `mcp.servers` 中配置，仓库不默认开启。
- 检查：`apps/web/src/ui-conventions.test.ts` 覆盖本文件“最高优先级约束”的全部条目；提交前它必须是绿的。

## 示例对照

**按钮与间距**

```tsx
// 错：手写尺寸、私有变体、space 工具类
<div className="space-y-3">
  <Button variant="destructive-solid" className="h-10 rounded-[10px] px-5 text-[13px]">删除</Button>
  <Button variant="accent" className="h-9 px-4">保存</Button>
</div>

// 对：密度用 size，层级用 variant，间距用 gap
<div className="flex gap-2">
  <Button variant="outline" size="sm">取消</Button>
  <Button size="sm">保存</Button>
</div>
```

**状态与面板**

```tsx
// 错：手写面板，用裸色表示状态
<div className="rounded-lg border bg-card p-4">
  <span className="text-green-600">在线</span>
  <span className="text-[11px] text-yellow-600">待处理</span>
</div>

// 对：Frame 承载操作面，状态交给徽章变体
<Frame>
  <FrameHeader>
    <FrameTitle>助手</FrameTitle>
    <FrameDescription>当前账号可用的助手</FrameDescription>
  </FrameHeader>
  <FramePanel>
    <Badge variant="success-light">在线</Badge>
    <Badge variant="warning-light">待处理</Badge>
  </FramePanel>
</Frame>
```

**行内状态文字**

```tsx
// 错：浅色下对比度不足
<span className="text-success">已同步</span>

// 对：成对写法
<span className="text-success-foreground dark:text-success">已同步</span>
```

## 附录：旧写法迁移对照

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
