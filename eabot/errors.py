# -*- coding: utf-8 -*-
"""统一异常分类与降级约定（T19 / DD-101，P3 异常策略）。

分类口径（与既有代码事实对齐，均为「可降级」边界）：
- 配置：ConfigError——配置缺失/非法/路径解析失败（启动 fail-fast 或拒绝该次操作）；
- IO/网络：磁盘读写（state.json / chat.jsonl / FAQ / zip 解压）、HTTP/WS
  （网关 4084 历史查询、CodeHub API、codeagent SDK）——**边界 try/except +
  一行 WARN/ERROR 日志（类型+消息）+ 返回既有降级值**（[]/""/None/False），
  不得向上抛、不得中断消息泵/启动序；
- 状态：STATE 并发写竞争——统一经 eabot/state.update 受控串行化（DD-003）。

降级日志风格与既有 `[补检]`/`[网关清理]`/`[恢复]` 系列一致：
`[{now}] [{标签}] {上下文}: {异常类型}: {消息}` 单行。

禁止事项（P3，codecheck + 人工核验）：
- 禁止裸 except（`except:`）——必须至少捕获 Exception 并记日志；
- 禁止吞错（except 后既不日志也不返回降级值）；
- 禁止把可降级异常直接抛给消息泵（`_safe_handle` 兜底仅作最后防线）。

本模块不承载运行时逻辑（无副作用）；类型仅作异常分类锚点，存量抛出点
签名/行为不变（ConfigError 被 eabot/config.py 与 earobot.py 既有
except 捕获，兼容关系不变）。
"""

__all__ = ["EAbotError", "ConfigError"]


class EAbotError(Exception):
    """服务经理Bot 异常分类基类（统一异常策略锚点；存量异常零改动）。"""


class ConfigError(EAbotError):
    """配置缺失/非法/路径解析失败。消息面向运维（含修复指引）。"""
