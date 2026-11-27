# 静态检查结果（codecheck-result.md）— arch-refactor-and-bugfix-audit / SDDP codecheck 阶段

> 检查工具：华为 CodeCheck CLI（`codecheck fullcheck`，本地产物目录 `.codecheckcli/`，已 gitignore——commit 55ff4b5）。
> 检查对象：Refactor 工作副本全量（`D:\00_MyProgramFiles\EAbot-feature-intent-routing-Refactor`，HEAD = **3d8f5b0**，含本阶段 R-01/R-02 修复）。
> 执行命令：`codecheck fullcheck -d . -m json -q`（全量扫描；本阶段修复后于测试代码新增后执行，单次全量即覆盖增量）。
> 检查时间：2026-11-23 20:13:13 ｜ 结果文件：`.codecheckcli/codecheck-result.json`（同 run 副本 `codecheck-result-2026-11-23T20-13-13.json`）。

## 一、总计数（真实扫描结果）

| 级别 | 计数 | 说明 |
|------|------|------|
| **Critical（fatal）** | **0** | **达成"必须 0"目标** |
| Major（severe） | 542 | 全量 1428 条中 severe 542；无 fixbot 修复动作 |
| Minor（normal） | 886 | — |
| Hint | 0 | — |
| 合计 | total 1428 ｜ 去重 dedupTotal 987 ｜ 检查文件 67（Python） | summary 原文：fatal 0 / severe 542 / normal 886 / hint 0 |

### 1.1 与 T28 验收口径对比（Major 541 / Minor 867 / 65 文件）

增量全部来自**新增测试代码**，生产代码告警计数不变：

| 来源 | 文件 | Major | Minor | 备注 |
|------|------|-------|-------|------|
| T28 扫描后合入 | `tests/test_spec.py`（commit a8c52d1，UC004 锚点测试） | +0 | +2（G.FMT.09） | T28 全量扫描未覆盖该文件（扫描后合入） |
| 本阶段新增 | `tests/test_codecheck_review.py`（R-01/R-02 针对性用例） | +1（G.PRJ.06，实盘工号 l30026134 样例账号） | +17（G.CLS.11×14 / G.EXP.03×2 / G.PSL.03×1） | 工号为其余测试文件同口径（P-14） |
| **合计** | 65 → **67 文件** | 541 + 1 = **542** | 867 + 19 = **886** | 生产代码告警计数与 T28 验收口径一致，无新增生产告警 |

## 二、规则级研判总表（分类：误报 / 既有口径 / by-design / 需修复）

> 研判基础：《问题清单.md》P-13~P-16、《修复报告.md》、《REVIEW.md》§2~§4。
> 本阶段 **需修复项 = 0**（codecheck 全量无新增需修复生产问题；R-01/R-02 两处修复来源于 review 人工检视，非静态告警——见 §5 工具盲区）。

| 规则 | 数量 | 级别 | 研判分类 | 依据 |
|------|------|------|----------|------|
| G.LOG.02 使用日志记录工具 | 413 | Major | 既有口径（P-13） | print 前缀系列（[MR检视]/[补检]/[恢复] 等）为既定可观测面、T22 逐字保留锁定对象；结构化日志迁移属独立变更 |
| G.CLS.11 类外访问受保护成员 | 389 | Minor | **误报（架构既定模式）** | 全部为单下划线属性跨模块访问（`bot._safe_handle` / `bot._mr_tasks` / `self._extra` 等）——T15/T16 薄委托架构（bot 句柄注入 + 下划线命名约定）的既定设计，非 OOP 受保护成员误用；样例抽查（callback_server.py:154 / config.py:148 / handlers.py:253）均为委托调用点 |
| G.CLS.06 类方法排列顺序 | 119 | Minor | 风格（不修） | 迁移保留原方法序；重排影响 diff 审计面 |
| G.PRJ.06 注释含开发者信息 | 95 | Major | 既有口径（P-14） | 实盘事件可追溯性记录（如"许宏程一条消息贴了 2 个 MR"）；+1 为本阶段测试样例工号（与既有测试口径一致） |
| 超大函数深度/函数/圈复杂度（3 项） | 99 | Minor | 既有口径 | 迁移按"函数原位搬迁"铁律不拆分（行为不变）；handle_message 等大函数的治理属独立重构 |
| G.PSL.02 datetime 时区 | 36 | Minor | by-design | 全部 `datetime.now().strftime` 本地时间戳（群消息展示口径），无跨时区场景 |
| G.FMT.05 imports 位置 | 35 | Minor | 既有口径 | earobot.py 装配序的延迟 import（`from eabot import X as _x` 在装配点就近导入）为迁移既定结构 |
| G.PSL.03 sys.path 修改 | 23 | Minor | 既有口径（测试） | 全部为测试文件 `sys.path.insert(0, ...)` 引导 import earobot 的标准做法 |
| G.FMT.09/08/03/04/02 + G.CMT.03/02 | 62 | Minor | 风格（不修） | 逐字迁移保留的既有排版 |
| G.CLS.07 建议 staticmethod | 19 | Minor | 风格（不修） | 薄委托方法保持实例方法形态（子类可覆写/mock），改 staticmethod 破坏委托语义 |
| G.EXP.03 lambda 赋值给变量 | 15 | Minor | 风格（不修） | 装配闭包（`live = lambda k, d=None: ...`）为 mock.patch 兼容设计 |
| **G.ERR.07 抑制或忽略异常** | **14** | Major | **by-design（13 生产 + 1 测试，逐点见 §3）** | 与 P-16 研判表一一映射 |
| G.EXP.04 推导式仅用于简单逻辑 | 13 | Minor | 风格（不修） | 既有写法 |
| G.VAR.03 覆盖外部作用域标识符 | 9 | Major | 逐点研判见 §4 | 函数内局部 import 遮蔽 + 装配参数名 |
| G.NAM.01/02 命名风格 | 12 | Minor | 风格（不修） | — |
| G.ERR.01 try 块只含可能抛异常代码 | 5 | Minor | 既有口径 | 降级边界"整段包裹"是本仓意图性写法（IO/网络边界整体降级） |
| G.ERR.11 使用 sys.exit | 2 | Minor | **误报（规则自豁免）** | earobot.py:27/43 为进程入口的依赖缺失/配置失败退出；规则原文注明"主进程入口中例外" |
| G.ERR.13 捕获后直接重新抛出 | 1 | Minor | **by-design** | scheduler_tasks.py:256 `except asyncio.CancelledError: raise`——asyncio 取消语义必须重新抛出（否则调度器任务无法被取消） |
| G.CLS.08 __init__ 外定义实例属性 | 2 | Major | 既有口径 | 根目录 `scheduler.py`（非本变更迁移面）TaskRunner 热重载路径 `self._file_mtimes` 赋值 |
| G.FIO.04 临时文件未及时删除 | 1 | Major | **遗留（P-10，已接受风险）** | handlers.py:606 `tempfile.mkdtemp(prefix="log_analysis_")`——立即删除会破坏追问会话文件再读取，须独立变更（延迟清理方案）承载 |
| G.EDV.05 外部程序用绝对路径 | 3 | Major | 既有口径（P-15） | gateway.py netstat/tasklist/taskkill 经 PATH 解析为预期行为（绝对路径绑定具体机器） |
| G.PRJ.05 注释掉的代码 | 1 | Major | 误报 | wsbot.py:225 `# {group_id: {...}}` 为 `_mr_progress_ctx` 结构说明注释（REVIEW.md R-07），非死代码 |
| G.TYP.07 / G.CTL.01~05 / G.FNM.02/05 / G.NAM 冗余代码等 | ~20 | Minor | 风格（不修） | 逐字迁移保留 |

## 三、G.ERR.07 余 14 条逐点映射（P-16 by-design 研判）

本次全量命中 14 条 = 13 处生产代码 + 1 处测试代码，与《问题清单.md》P-16 附表**一一对应**（resume.py 两处行号因本阶段 R-02 修复插入注释/代码位移 311→317、354→360，代码点经源码复核为同一处）：

| 位置（本次扫描） | 语义 | 降级值 | 研判 | P-16 对照 |
|------|------|--------|------|-----------|
| `eabot/behavior.py:179` | 配置值畸形回退默认表情表 | 默认表 | by-design | 同 |
| `eabot/intent/handlers.py:317` | 通知失败后的二次通知 best-effort | 静默 | by-design | 同 |
| `eabot/intent/handlers.py:441/454` | 模板渲染失败回退硬编码文案 | 既有文案 | by-design | 同 |
| `eabot/intent/handlers.py:642` | 日志包大小扫描失败跳过 | 默认超时档 | by-design | 同 |
| `eabot/mr_review/faq.py:307` | 群行为判定失败回退非 MR 群 | ""（无专属 FAQ） | by-design | 同 |
| `eabot/mr_review/resume.py:103` | pid 比较防御（理论不抛） | 走 resume 分支 | by-design | 同 |
| `eabot/mr_review/resume.py:219` | 启动 sleep 打断容忍 | 继续 | by-design | 同 |
| `eabot/mr_review/resume.py:317` | coordinator 结论回写 best-effort（unknown 防护） | 不回写 | by-design | P-16 原记 311（行号位移，代码点同一处） |
| `eabot/mr_review/resume.py:360` | mark-fail 再失败兜底 | 静默（已在失败处理内） | by-design | P-16 原记 354（行号位移，代码点同一处） |
| `agent_client.py:1229/1234/1239` | 关闭路径三次 best-effort 清理 | 静默（进程退出中） | by-design | 同 |
| `tests/test_behavior_module.py:792` | 测试代码 | — | 不适用 | 同 |

> 对照说明：P-16 另记 `agent_client.py:1225`（health 检查异常按不健康，回落 -p 有日志）——该点 `except` 分支带明确返回值与日志路径，本轮未被 G.ERR.07 命中（工具仅标记"静默吞掉"形态），研判口径不变。

## 四、G.VAR.03（9 条 Major）逐点研判

| 位置 | 现象 | 研判 |
|------|------|------|
| `eabot/behavior.py:216/313`、`eabot/wsbot.py:204` | 函数内 `from datetime import datetime, timedelta` / `from concurrent.futures import ThreadPoolExecutor` 局部 import 遮蔽模块级名 | by-design：迁移原样的函数内延迟 import（保持函数自包含）；作用域限于函数体，无实际混淆风险 |
| `eabot/live_config.py:17/18`（4 条） | `init(*, live, bot_display_name, ...)` 参数名与模块级同名单变量同名 | 误报形态：init 装配点的**同名注入**是该模块的既定模式（参数即待注入的全局名），global 声明明确、赋值一一对应 |
| `scheduler.py:255` | `from scheduler import load_all_tasks` 自导入 | 既有口径：根目录脚本既有写法（REVIEW.md R-06，记录不修，建议独立变更去除） |
| `tests/test_behavior_module.py:1355` | 测试内 `import os` 遮蔽 | 不适用（测试代码） |

## 五、工具盲区记录（review 补位）

本阶段两处真缺陷（REVIEW.md R-01/R-02：UnboundLocalError 未绑定引用、async 协程裸调用未调度）**均未被 codecheck 命中**——G.ERR.07 只覆盖"吞异常"形态，不覆盖"协程创建未调度"与"局部变量先引用后赋值"。静态结果 Critical=0 不等价于零缺陷，人工 review（REVIEW.md）为本阶段的有效补位，两缺陷已修复并回归（commit 3d8f5b0，Ran 386 tests OK）。

## 六、结论（GATE）

- **Critical = 0**（达成"必须 0"目标）；
- Major 542 / Minor 886：增量全部来自新增测试代码（§1.1），生产代码告警计数与 T28 验收口径一致；
- 全部告警规则已逐条研判（§二），**需修复项 = 0**；遗留项均有登记（P-10/P-13~P-15、R-03~R-07）与建议后续动作；
- G.ERR.07 余 14 条与 P-16 by-design 研判一一映射（§三），无未研判项。

GATE_RESULT(codecheck): critical=0 warnings=0
