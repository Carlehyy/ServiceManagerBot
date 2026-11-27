# -*- coding: utf-8 -*-
"""agent 调用层（T16 步序⑦b / DD-002）：codeagent 子进程调用与统一 agent 出口。

自 earobot.py 原位搬迁（行为不变，日志文案不变）：
- run_cmd：子进程执行（codeagentcli 特判 cwd/CA 证书/去代理）；
- extract_final_reply：codeagent stdout 噪声过滤，提取最终回复；
- ask_agent_result / ask_agent：统一 agent 出口（完整 AgentResult / 纯文本）。

依赖方向：agent_client（顶层层支撑模块，不反向依赖 eabot）；base_dir /
codeagent_cwd / codeagent_ca_cert / answer_timeout / group_id / skey 经
init() 装配注入；AGENT 经 agent_getter 晚绑定（main() 构建后生效）；
禁止 import earobot（DTC-701/702）。
"""
import os
import re
import subprocess
from datetime import datetime

from eabot import agent_client

# ── 装配点（earobot.py import 时注入；eabot 不反向依赖 earobot） ──
_BASE_DIR = None
_CODEAGENT_CWD = ""
_CODEAGENT_CA_CERT = ""
_ANSWER_TIMEOUT = 600
_GROUP_ID = ""
_SKEY = None           # earobot.skey（会话 key 构造）
_AGENT_GETTER = None   # lambda: earobot.AGENT（晚绑定）


def init(*, base_dir, codeagent_cwd, codeagent_ca_cert, answer_timeout,
         group_id, skey, agent_getter) -> None:
    """入口装配点：注入路径/超时/会话 key 构造与 agent 晚绑定取值器。"""
    global _BASE_DIR, _CODEAGENT_CWD, _CODEAGENT_CA_CERT, _ANSWER_TIMEOUT
    global _GROUP_ID, _SKEY, _AGENT_GETTER
    _BASE_DIR = base_dir
    _CODEAGENT_CWD = codeagent_cwd
    _CODEAGENT_CA_CERT = codeagent_ca_cert
    _ANSWER_TIMEOUT = answer_timeout
    _GROUP_ID = group_id
    _SKEY = skey
    _AGENT_GETTER = agent_getter


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def run_cmd(cmd: list[str], timeout: int = 30, cwd: str | None = None) -> str:
    is_codeagent = bool(cmd) and "codeagentcli.exe" in cmd[0].replace("\\", "/")
    try:
        effective_cwd = cwd
        if not effective_cwd:
            effective_cwd = _CODEAGENT_CWD if (is_codeagent and _CODEAGENT_CWD) else str(_BASE_DIR)
        env = None
        if is_codeagent:
            env = dict(os.environ)
            if _CODEAGENT_CA_CERT:
                env["NODE_EXTRA_CA_CERTS"] = _CODEAGENT_CA_CERT
            for k in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"):
                env.pop(k, None)
        proc = subprocess.run(
            cmd, capture_output=True, stdin=subprocess.DEVNULL,
            cwd=effective_cwd, env=env, encoding="utf-8", errors="ignore", timeout=timeout,
        )
        if not proc.stdout and proc.stderr:
            print(f"[{now()}] 命令无 stdout，stderr: {proc.stderr[:300]}")
        return proc.stdout or ""
    except Exception as e:
        print(f"[{now()}] 命令失败: {cmd[:2]}... err={e}")
        return ""


def extract_final_reply(stdout: str) -> str:
    text = stdout.strip()
    if not text:
        return ""
    text = re.sub(r"\x1b\[[0-9;]*m", "", text)
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    NOISE_PREFIXES = (
        "Admin panel already running", "Model:", "Session:", "Thinking",
        "Hi! I'm ready", "Hi there!", "What would you like to work on",
        "Web admin panel listening", "Admin panel started",
    )
    NOISE_PATTERNS = (
        re.compile(r"^Admin panel started \(in-process\):\s*pid=\d+,\s*url="),
    )
    clean = []
    for ln in lines:
        if re.match(r"^(\[|INFO|WARN|DEBUG|Error|✓|✗|Loading|Retriev)", ln):
            continue
        if ln.startswith(NOISE_PREFIXES):
            continue
        if any(p.match(ln) for p in NOISE_PATTERNS):
            continue
        clean.append(ln)
    return "\n".join(clean).strip() if clean else ""


def ask_agent_result(prompt: str, chat_key: str = "", timeout: int | None = None,
                     kind: str = "chat", scene: "object | None" = None):
    """统一 agent 出口，返回完整 AgentResult（需要 session_id 等元信息时用）。

    AGENT 未初始化时返回一个明确的失败结果，调用方不用各写一遍 None 判断。
    MR ② 阶段 B：scene 非空时会话 key 走 ROUTER（namespace 化）；
    scene 为 None 保持原样（chat_key 直传——watch/sched 已自行构造）。
    timeout 为 None 时用装配注入的 ANSWER_TIMEOUT（与旧默认参数等值）。
    """
    agent = _AGENT_GETTER() if _AGENT_GETTER else None
    if agent is None:
        print(f"[{now()}] [agent] 调用发生在初始化之前，已跳过: chat={chat_key}")
        return agent_client.AgentResult(ok=False, error="agent_not_ready")
    if timeout is None:
        timeout = _ANSWER_TIMEOUT
    key = _SKEY(chat_key, scene) if scene is not None else (chat_key or f"g:{_GROUP_ID}")
    try:
        res = agent.ask(prompt, chat_key=key,
                        timeout=timeout, kind=kind)
    except Exception as e:
        # 迁移前 subprocess 失败一律被吞掉返回 ""，各 handler 走兜底文案。
        # 这里保持同样语义：异常不往上冒，转成失败结果。
        print(f"[{now()}] [agent] 调用异常({type(e).__name__}: {e}): chat={chat_key}")
        return agent_client.AgentResult(ok=False, error=f"{type(e).__name__}")
    if res.meta.get("degraded"):
        print(f"[{now()}] [agent] 本次降级到 -p: {chat_key}")
    if not res.ok and res.error:
        # 失败日志补打 error_detail（设计 Fix 5）：detail 已在 _prompt 截断
        # 300 字，且来自 SDK 异常文案，不含凭据；帮助定位 serve 僵死类故障。
        detail = res.meta.get("detail") or res.meta.get("error_detail") or ""
        print(f"[{now()}] [agent] 失败({res.error}"
              f"{'|' + detail if detail else ''}): chat={chat_key}")
    return res


def ask_agent(prompt: str, chat_key: str = "", timeout: int | None = None,
              kind: str = "chat", scene: "object | None" = None) -> str:
    """只要文本的调用方用这个（兼容旧的 str 返回值）。

    失败时返回空串，与迁移前 subprocess 超时/崩溃返回 "" 的行为一致：
    各 handler 会因此走到自己的兜底文案，而不是把半截回答发进群。
    MR ②：scene 参数同 ask_agent_result。
    """
    res = ask_agent_result(prompt, chat_key=chat_key, timeout=timeout,
                           kind=kind, scene=scene)
    return res.text if res.ok else ""
