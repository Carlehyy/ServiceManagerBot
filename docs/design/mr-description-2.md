# MR 描述：服务经理Bot 配置化增强（第十二章 + 第十三章）——问题回显截断 + 配置目录改名

> 分支：`feature/intent-routing-configuration-driven` → 目标：`feature/intent-routing`
> 建议范围：`abfd987..9ffd787`（4 个 commit，可作为第二个 MR 单独评审——与首段 MR `9c499d1..abfd987` 衔接）
> 净 diff：**16 files changed, +682 / -48**
> 测试：**215 个单元测试全绿**（首段 MR 交付 200 个，本段新增 15 个）
> 设计依据：`docs/config-driven-design.md` v1.7 十二/十三章（评审记录全留痕）

---

## 一、这个 MR 做了什么

首段 MR（配置化六阶段 + 多群 memory 三阶段）之后的两个增量，均来自**真实运维事件**：

### 第十二章：问题回显截断 reply_question_max_chars

**起因**：用户在群里发现回复的「📌 问题：{原文}」把原始提问全文回填（含粘贴的大段代码/配置文件），挤占消息空间、群聊视觉噪音大。bot 自己诊断正确（`format_group_reply` 的 `{{q}}` 由程序拼装、不归 LLM 记忆管），但 agent 试图改代码被 bot 的 `_PROTECTED_FILES` 保护清单拒绝（**安全设计按预期工作**——`earobot.py` 在保护清单里，防 agent 自我提权），最终降级为"人工改代码"指引。本章把这个截断**参数化**，同类诉求以后改配置即可。

| 项 | 内容 |
|---|---|
| 新配置项 | `reply_question_max_chars`（L1 热加载，**默认 100**，`0=不截断`逃生门） |
| 代码改动 | `format_group_reply` 截断 4 行走 `_live()`——与答案侧 `max_reply_len` 模式**对称**（截断在数据注入前，模板 `{{q}}` 零改动） |
| 效果 | 长提问回显截为前 100 字 + `…`；被引用的原始消息卡片（IM 层）不受影响 |

### 第十三章：配置目录改名 config/ → eabot_config/

**起因**：服务经理Bot 与 WeLinkBot 分开部署，各自有 `config/` 目录。**若有人图省事把 WeLinkBot.exe 拷进 服务经理Bot 项目目录启动**，WeLinkBot 以 exe 所在目录为工作目录，启动瞬间把自己的 `config/config.json`（含 `robot_api_key`/`ws_port`）写进 服务经理Bot 的 config 目录——同名目录**结构性冲突**，轻则 服务经理Bot 配置被覆盖/混杂，重则密钥字段被误提交泄漏。

| 项 | 内容 |
|---|---|
| 方案 | 目录改名 `eabot_config/`——目录名带进程身份，命名空间根治（WeLinkBot 只认 `config/`，两边永不再相遇） |
| 核心改动 | `eabot/config.py` `CONFIG_DIR_NAME` 常量（MR ① 已把目录定义收口到这一处，改名只动一个字符串） |
| 存量迁移 | 启动时自动迁移 `config/*` → `eabot_config/`（幂等无感；**防误伤**：旧配置含 WeLinkBot 标记字段则拒迁 + 人工恢复指引） |
| 顺带收益 | `.gitignore` 不再忽略 `config/`——WeLinkBot 再被拷进来跑，写入的文件**显式出现在 git status**（污染探测器） |

---

## 二、代码清单

### 新增（3 文件，~250 行）

| 文件 | 行数 | 职责 |
|---|---|---|
| `tests/test_reply_question_truncation.py` | 114 | 十二章 7 用例：默认值 / 短问 golden 零漂移 / 长问截断 / 0 回退 / 热加载 `_live` / CJK 计数 / schema 区间拒绝 |
| `tests/test_ch13_dir_rename.py` | ~140 | 十三章 8 用例：新目录读取 / 自动迁移 / 幂等 / **污染拒迁** / 新旧并存 / **WeLinkBot 写入免疫模拟** / 真实仓库加载 / 全仓残留扫描断言 |
| （`eabot_config/` 目录） | — | 由 `config/` git mv 而来（5 个文件，schema/example 保留 git rename 历史） |

### 修改（13 文件）

| 文件 | 变化要点 |
|---|---|
| `eabot/config.py` | `CONFIG_DIR_NAME = "eabot_config"` 模块级常量；`_migrate_legacy_config_dir()`（自动迁移 + `_WELINKBOT_MARKERS` 防误伤 + 旧目录保留）；`_L1_POLICY` 加 `reply_question_max_chars` |
| `earobot.py` | `format_group_reply` 截断 4 行（`_live` 热加载，0=不截断） |
| `config.schema.json` → `eabot_config/config.schema.json` | 目录迁移 + `reply_question_max_chars` 字段定义（integer 0~2000 default 100） |
| `config.example.json` → `eabot_config/config.example.json` | 目录迁移 + 新字段示例 |
| `scripts/migrate_config.py` | 迁移目标同步 `eabot_config/`；docstring 更新 |
| `.gitignore` | 3 条规则改名；`config/` 不再忽略（污染可见性） |
| `tests/test_config.py` 等 5 个测试文件 | 目录构造批量 `config` → `eabot_config`（34 处 fixture 路径）；`/config` 命令意图标签回滚（防批量替换误伤） |
| `README.md` / `docs/configuration.md` / `docs/config-driven-design.md` | 全部 `config/` 路径引用更新（约 20 处）；configuration.md 新增「为什么叫 eabot_config」警示块；设计文档 v1.7 |

### 有意不改的

- `templates/reply-formats.json` 的 `{{q}}` ——截断是数据准备不是模板职责（模板管排版、配置管长度，与 `watcher_usage_example` 的 L1/L2 分离原则一致）
- `_PROTECTED_FILES` 保护清单**不动**（含 `earobot.py`）——第十二章的触发事件正是它拦下了 agent 的越权写入，这是特性不是缺陷
- WeLinkBot 侧任何东西——闭源 exe，改不了它，所以改自己的目录名

---

## 三、测试证据

**215 个单测全绿**（本段新增 15 个）：

| 新增测试文件 | 用例数 | 关键断言 |
|---|---|---|
| `test_reply_question_truncation.py` | 7 | 短问渲染与历史行为**逐字节一致**（零漂移）；250 字长问截为 100+`…`；`0` 配置回退现状；schema 负数/超 2000 拒绝 |
| `test_ch13_dir_rename.py` | 8 | 自动迁移后文件在新目录、旧目录保留；**模拟 WeLinkBot 往 `config/` 写 `robot_api_key` → 服务经理Bot 照常加载**（免疫验证）；被污染旧配置拒迁；全仓 grep 无裸 `config` 目录拼接残留 |

**本机真实环境验证**：
- 本机 `eabot_config/` 迁移完成（`config.json`/`secrets.json`/`schema`/`example` 四文件就位）
- 真实配置从新目录加载成功（`group_id=490481024`）
- 残留扫描：`eabot/*.py`、`scripts/*.py` 中 `/ "config"` 路径拼接 **0 命中**

---

## 四、部署说明（评审人/合入者须知）

1. **bot 进程重启后生效**：第十二章截断（新字段需初始 load）+ 第十三章新目录（本机已迁移就位，无需手动操作）
2. **其他部署机**：拉取后重启即可——首次启动自动迁移 `config/*` → `eabot_config/`（日志打 `[十三章] 旧 config/ 目录已自动迁移（N 个文件；旧目录保留）`），用户无感
3. **特殊情况**：若某部署机的旧 `config/config.json` 已被 WeLinkBot 污染（含 `robot_api_key` 等字段），自动迁移会**拒绝执行**并打印人工恢复指引——需人工比对恢复后重启
4. **新增运维入口**：
   - 长回显想关截断：`eabot_config/config.json` 改 `reply_question_max_chars: 0`（5 秒热生效，无需重启）
   - 看到 git status 冒出未跟踪的 `config/` 目录 = WeLinkBot.exe 被人拷进了项目目录，移走即可
5. **回滚**：两个 commit 独立（`b1d3db0` 十二章 / `9ffd787` 十三章），可分别 revert；目录回滚 = 把 `eabot_config/` 改回 `config/`

---

## 五、评审定案索引（设计文档 v1.7 留痕）

| 章 | 讨论点 | 结论 |
|---|---|---|
| 十二 | 默认值 / 省略号 / agent 知识滞后 | 100、`…`、用户让 bot 读最新 docs 刷新认知 |
| 十三 | 目录名 / 迁移时机 / 旧目录去留 | `eabot_config`、启动时自动、保留不删 |

---

*MR 描述完。建议与首段 MR（`docs/mr-description.md`，配置化 + 多群 memory，200→215 单测演进）连续评审；本段 4 commit 净 +682/-48，风险集中在目录改名（有自动迁移 + 防误伤 + 免疫测试三重保障）。*
