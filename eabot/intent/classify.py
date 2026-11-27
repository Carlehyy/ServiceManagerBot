# -*- coding: utf-8 -*-
"""intent / classify 子模块（T12 / DD-002，步序⑤）：意图分类。

自 earobot.py 原位搬迁（行为不变，分发标签集合不变——UC002 规则 4）：
- match_command / match_chitchat / classify_intent / _parse_router_label
  （含 _strip_quote_prefix / _QUOTE_PREFIX_RES / CHITCHAT_PATTERNS /
  LLM_ROUTABLE_LABELS 纯规则常量）；
- 路由与配置加载解耦（向下仅依赖支撑域；AGENT 句柄经装配注入的
  晚绑定 getter 读取，ROUTER_TIMEOUT/ROUTER_PROMPT_TEMPLATE 沿用
  earobot import 时快照——冻结时点与迁移前一致）。

依赖方向：仅标准库；禁止 import earobot（DTC-701）。
"""
import re

# ── 装配点（earobot.py import 时注入；eabot 不反向依赖 earobot） ──
_COMMAND_RULES = []            # earobot.COMMAND_RULES（command-rules.json 解析产物）
_ROUTER_PROMPT_TEMPLATE = ""   # earobot.ROUTER_PROMPT_TEMPLATE（prompts/router.md）
_AGENT_GETTER = None           # 晚绑定：earobot.AGENT（main() 中构建）
_ROUTER_TIMEOUT = 60           # earobot.ROUTER_TIMEOUT（import 时快照，行为不变）


def init(*, command_rules, router_prompt_template, agent_getter,
         router_timeout) -> None:
    """入口装配点：注入命令规则/路由模板/agent 句柄等 earobot 侧依赖。"""
    global _COMMAND_RULES, _ROUTER_PROMPT_TEMPLATE, _AGENT_GETTER, _ROUTER_TIMEOUT
    _COMMAND_RULES = command_rules
    _ROUTER_PROMPT_TEMPLATE = router_prompt_template
    _AGENT_GETTER = agent_getter
    _ROUTER_TIMEOUT = router_timeout


# 引用/转述前缀：WeLink 引用他人消息时会拼成「姓名 工号：原文」，
# 转述命令时写成「曹俊 00949692：/监听删除 xxx」。不剥掉的话命令会被
# 当成普通问题丢给 codeagent，整条鉴权流程被绕过。
_QUOTE_PREFIX_RES = (
    re.compile(r"^回复\s*[【\[]\s*[^】\]]*\s*[】\]]\s*[:：]\s*"),
    re.compile(r"^[^\s:：]{1,24}\s+[a-zA-Z]?(?:wx)?\d{6,10}\s*[:：]\s*"),
    # @ 提及：账号里可能带空格（如 @Service Bot），WeLink 用 U+2005 作分隔
    re.compile(r"^@[^/\n]{1,30}?[\s\u2005\u00a0]+(?=/)"),
    re.compile(r"^[^\s:：]{1,24}\s*[:：]\s*"),
)


def _strip_quote_prefix(text: str) -> str:
    """剥掉引用/转述前缀，露出真正的命令文本。"""
    t = text.strip()
    for _ in range(3):
        changed = False
        for pat in _QUOTE_PREFIX_RES:
            new = pat.sub("", t, count=1).strip()
            if new and new != t:
                t, changed = new, True
                break
        if not changed:
            break
    return t


def match_command(text: str) -> str | None:
    """规则匹配命令前缀，命中返回标签，未命中返回 None。

    两种命中方式：整句以命令开头，或任意一行以命令开头
    （引用前缀、多行消息里夹带命令都能识别）。
    """
    candidates = [text.strip(), _strip_quote_prefix(text)]
    for line in text.splitlines():
        line = line.strip()
        if line:
            candidates.append(line)
            candidates.append(_strip_quote_prefix(line))
    for cand in candidates:
        for pattern, label in _COMMAND_RULES:
            if re.search(pattern, cand, re.IGNORECASE):
                return label
    return None

# 明显问候/闲聊短句，命中直接走 chitchat。
# 注意：中文后不能加 \b——"你好呀" 中 好/呀 都是 \w，无词边界，加了 \b 规则会失效。
CHITCHAT_PATTERNS = (
    r"^(你好|您好|hi|hello|hey|哈喽|嗨|早上好|下午好|晚上好|在吗|在不在|谢谢|多谢|辛苦|感谢|好的|好滴|收到|拜拜|再见)",
    r"^(吃了吗|吃饭没|忙不忙|在忙吗|怎么样|最近咋样|最近怎么样|干嘛呢|干啥呢)",
)


def match_chitchat(text: str) -> bool:
    """规则匹配明显问候/闲聊短句，命中返回 True。"""
    t = text.strip()
    # 去掉 @bot 前缀后判断，避免 "Service Bot 你好" 匹配失败
    t = re.sub(r"^@[^\s]+", "", t).strip()
    for pat in CHITCHAT_PATTERNS:
        if re.search(pat, t, re.IGNORECASE):
            return True
    return False


def classify_intent(question: str, context: str = "") -> str:
    """LLM 路由：轻量分类，返回标签。失败默认 qa。

    走 ask_once（独立临时会话，用完即删）：既不污染群会话上下文，
    也不再每消息起一个 -p 进程。
    """
    prompt = _ROUTER_PROMPT_TEMPLATE.format(question=question[:300], context=context[:200])
    agent = _AGENT_GETTER() if _AGENT_GETTER else None
    if agent is None:
        return "qa"
    res = agent.ask_once(prompt, timeout=_ROUTER_TIMEOUT)
    return _parse_router_label(res.text if res.ok else "")


# LLM 分类器允许输出的标签。help/teamwork/autofix 只能由显式命令触发，
# 自然语言（"你都能干什么"）一律落到 qa，由实际回答内容解决。
LLM_ROUTABLE_LABELS = {"qa", "chitchat", "codehub", "onebox", "wiki", "log_analysis"}


def _parse_router_label(stdout: str) -> str:
    """从路由输出中提取第一个有效标签，失败返回 qa。

    必须带下划线匹配：log_analysis 若按 [A-Za-z]+ 切分会变成 log/analysis，
    永远命不中，日志分析类消息会一直落到 qa。
    """
    text = re.sub(r"\x1b\[[0-9;]*m", "", stdout or "")
    for tok in re.findall(r"[A-Za-z_]+", text):
        low = tok.lower()
        if low in LLM_ROUTABLE_LABELS:
            return low
    return "qa"
