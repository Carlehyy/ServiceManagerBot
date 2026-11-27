"""CodeAgent 调用层：统一封装 SDK（常驻 serve）与 `-p`（一次性进程）两种后端。

业务代码只依赖 `ask()` / `ask_once()`，不关心底层实现。

关键设计（均已在本机实测验证）：
  1. handler 在线程池里同步执行，SDK 是 async + SSE。
     SdkAgent 自带一条**全局 SSE 订阅线程**。
     不能每轮 prompt 各开一条 `/event`：那是全局单流，会互相挤掉。
  2. 最终答案取 `message.updated` 中 `info.type == "result"` 的 `info.result`，
     比拼接 `message.part.delta` 可靠（不混思考内容、不含工具摘要）。
  3. 会话 ID 由我们生成：
     - SDK：`session.create` 返回 id
     - `-p`：首次 `--session-id <uuid>` 建，之后 `--sessions <uuid>` 续
     两者都不再扫 `~/.cac/projects` 的 mtime（原 `_find_latest_session_id` 竞态根源）。
  4. 权限：SDK 会话默认 `default`（不是 acceptEdits —— 实测 acceptEdits 下
     Write/Edit 根本不发 permission.asked，受保护文件守卫会完全失效）。
  5. 并发：每 chat_key 串行 + 全局 slot 上限 N。调用方都是线程，用 threading 原语。
"""

from __future__ import annotations

import json
import os
import queue
import re
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol


# ══════════════════════════════════════════════════════════
# 结果对象
# ══════════════════════════════════════════════════════════

@dataclass
class AgentResult:
    text: str = ""
    session_id: str = ""
    ok: bool = True
    error: str = ""
    meta: dict = field(default_factory=dict)
    # 请求是否已被 agent 受理（开始执行）。一旦为 True，就**绝对不能**换个后端
    # 重发：agent 可能已经发了消息、提了 MR、改了文件，重跑就是重复副作用。
    accepted: bool = False

    def __bool__(self) -> bool:
        return self.ok and bool(self.text)


class AgentClient(Protocol):
    backend: str

    def ask(self, prompt: str, *, chat_key: str, timeout: float,
            kind: str = "chat") -> AgentResult:
        """有会话语义：按 chat_key 复用或新建会话。"""

    def ask_once(self, prompt: str, *, timeout: float) -> AgentResult:
        """无会话：用完即弃。"""

    def has_session(self, key: str) -> bool:
        """该逻辑键当前是否有可用会话（调用方不用关心 sdk:/print: 前缀）。"""

    def session_age(self, key: str) -> float:
        """会话距上次使用/创建的秒数；无会话返回 inf。"""

    def drop_session(self, key: str) -> None:
        """丢弃会话：持久化与内存缓存都要清，否则下次仍会复用。"""

    def close(self) -> None: ...

    def health(self) -> bool: ...


def _strip_thinking(text: str) -> str:
    if "<thinking>" in text:
        text = re.sub(r"<thinking>[\s\S]*?</thinking>", "", text)
    return text.strip()


# ══════════════════════════════════════════════════════════
# 并发控制
# ══════════════════════════════════════════════════════════

class ConcurrencyGate:
    """每 chat_key 串行 + 全局 slot 上限。固定「先 chat 锁、后 slot」避免死锁。"""

    def __init__(self, slots: int = 3):
        self._chat_locks: dict[str, list] = {}     # key -> [lock, refcount]
        self._guard = threading.Lock()
        self._slots = threading.BoundedSemaphore(max(1, slots))

    def _acquire_chat(self, key: str, timeout: float) -> threading.Lock:
        with self._guard:
            entry = self._chat_locks.get(key)
            if entry is None:
                entry = [threading.Lock(), 0]
                self._chat_locks[key] = entry
            entry[1] += 1          # 引用计数：排队者也算持有，避免被别人回收
            lock = entry[0]
        if not lock.acquire(timeout=timeout):
            self._release_ref(key)
            raise TimeoutError(f"会话排队超时: {key}")
        return lock

    def _release_ref(self, key: str) -> None:
        with self._guard:
            entry = self._chat_locks.get(key)
            if entry is None:
                return
            entry[1] -= 1
            if entry[1] <= 0:
                self._chat_locks.pop(key, None)

    def run(self, key: str, fn, *, timeout: float):
        # 排队与执行共享同一个 deadline，避免「排队等 T + 执行再等 T」变 2T。
        deadline = time.monotonic() + timeout
        chat_lock = self._acquire_chat(key, timeout)
        try:
            remain = deadline - time.monotonic()
            if remain <= 0 or not self._slots.acquire(timeout=max(0.01, remain)):
                raise TimeoutError(f"全局 slot 排队超时: {key}")
            try:
                return fn()
            finally:
                self._slots.release()
        finally:
            chat_lock.release()
            self._release_ref(key)      # 最后一个使用者退出时回收 lock 对象


# ══════════════════════════════════════════════════════════
# 错误分类
# ══════════════════════════════════════════════════════════

# 会话失效特征：serve 重启/会话被删时的报错文案不固定，统一按关键词归类
_SESSION_LOST_HINTS = (
    "session runtime is closed",
    "session not found",
    "no conversation found",
    "unknown session",
    "session is closed",
    "resource_gone",
)

# 这些是「服务端还在重试」的中间态错误，不能当终态唤醒等待者
_TRANSIENT_HINTS = ("rate limit", "429", "overloaded", "temporarily unavailable")


def _classify_error(raw: str) -> str:
    """把各种错误文案归成稳定标签。

    404 单独归为 http_404（POST 阶段明确未被受理，可安全重建后重试一次），
    与「已受理后 runtime 关闭」(session_lost) 严格区分。
    """
    low = (raw or "").lower()
    if "404" in low:
        return "http_404"
    if any(h in low for h in _SESSION_LOST_HINTS):
        return "session_lost"
    if any(h in low for h in _TRANSIENT_HINTS):
        return "transient"
    if "abort" in low or "cancel" in low:
        return "aborted"
    if "timeout" in low or "timed out" in low:
        return "timeout"
    return "agent_error"


# 连接阶段异常（请求体尚未写出 socket，服务端不可能已受理）：
# 守卫式 isinstance——httpx 可用则用其精确语义；不可用则空元组永不匹配，
# 一切按 transport_uncertain 保守处理（失效方向安全，见设计文档评审点 1）。
# 注意：httpx.ConnectTimeout 并非 ConnectError 的子类（本机实测 MRO：
# ConnectTimeout → TimeoutException → TransportError），两者须显式并列；
# 都属于 TCP 连接阶段失败，ReadTimeout 不在名单（请求已发出）。
try:  # pragma: no cover - 分支取决于环境是否装了 httpx
    import httpx as _httpx

    _CONNECT_PHASE_ERRORS = (_httpx.ConnectError, _httpx.ConnectTimeout)
except Exception:
    _CONNECT_PHASE_ERRORS = ()


def _is_connect_phase_error(e: Exception) -> bool:
    """异常是否发生在连接阶段（请求未发出，降级 -p 重发安全）。

    ReadTimeout/RemoteProtocolError 等发生在请求已发出之后，不在名单内，
    仍按 transport_uncertain 保守处理。SDK 若在中间包一层自己的异常类型，
    此处认不出 → 落到保守分支，失效方向同样是安全侧。
    """
    return bool(_CONNECT_PHASE_ERRORS) and isinstance(e, _CONNECT_PHASE_ERRORS)


# ══════════════════════════════════════════════════════════
# 权限判定
# ══════════════════════════════════════════════════════════

# shell 类工具（含 Windows 常见形态；漏掉 PowerShell 等于黑名单失效）
_SHELL_TOOLS = {
    "bash", "shell", "sh", "zsh", "powershell", "pwsh", "cmd",
    "runcommand", "execute", "shell_execute", "terminal",
}

# 写文件类工具
_WRITE_TOOLS = {
    "write", "edit", "multiedit", "notebookedit",
    "apply_patch", "str_replace_editor", "create_file",
}

# 明确只读/无副作用的工具，直接放行
_SAFE_TOOLS = {
    "read", "grep", "glob", "ls", "list", "webfetch", "websearch",
    "todoread", "todowrite", "codesearch", "skill", "task", "agent",
    "bashoutput", "killshell", "notebookread", "glob",
}

# 破坏性命令黑名单（全部大小写不敏感）。只拦真正不可逆的操作。
_DANGEROUS_SHELL = (
    # 递归删除：覆盖 -rf / -fr / -r -f / -f -r 各种写法
    # 删除族：无人值守场景下删除文件几乎没有正当需求，一律拒绝。
    # 用 `-[a-z]*r[a-z]*` 覆盖 -rf / -fr / -r / -R 等合并写法（`-rf` 里 r 与 f 之间没有词边界）。
    re.compile(r"\brm\b[^\n;&|]*-[a-z]*[rf][a-z]*"),
    re.compile(r"\brm\b[^\n;&|]*--(recursive|force)\b"),
    re.compile(r"\b(rmdir|rd)\b"),
    re.compile(r"\b(del|erase)\b"),
    re.compile(r"\bdeltree\b"),
    re.compile(r"\bremove-item\b"),
    # 移动/重命名：可能覆盖或抹掉目标，无人值守一律拒绝
    re.compile(r"\b(move-item|move|mv|rename|ren)\b"),
    # 复制仅在强制覆盖时拒绝（普通复制是常见正当操作）
    re.compile(r"\b(copy-item|copy|cp)\b[^\n;&|]*-force\b"),
    # 磁盘/系统级破坏
    re.compile(r"\bformat\s+[a-z]:"),
    re.compile(r"\bdiskpart\b"),
    re.compile(r"\bmkfs(\.[a-z0-9]+)?\b"),
    re.compile(r"\bdd\s+if="),
    re.compile(r"\b(bcdedit|vssadmin|wevtutil|cipher\s+/w|fsutil)\b"),
    re.compile(r"\bgpupdate\b[^\n;&|]*/force"),
    re.compile(r"\breg\s+delete\b"),
    re.compile(r"\bsc\s+delete\b"),
    re.compile(r"\bschtasks\b[^\n;&|]*/delete"),
    re.compile(r"\bwmic\b[^\n;&|]*\b(delete|call\s+uninstall)"),
    re.compile(r"\btakeown\b|\bicacls\b[^\n;&|]*/reset"),
    re.compile(r"\b(bitsadmin|mshta|certutil\s+-urlcache)\b"),
    # git 破坏性操作（含丢弃工作区改动）
    re.compile(r"\bgit\s+reset\s+--hard\b"),
    re.compile(r"\bgit\s+clean\s+-[a-z]*[fdx]"),
    re.compile(r"\bgit\s+push\b[^\n;&|]*(\s--force\b|\s-f\b|\s\+\w)"),
    re.compile(r"\bgit\s+branch\s+-d\b"),
    re.compile(r"\bgit\s+update-ref\s+-d\b"),
    re.compile(r"\bgit\s+worktree\s+remove\b[^\n;&|]*--force"),
    re.compile(r"\bgit\s+stash\s+(clear|drop)\b"),
    re.compile(r"\bgit\s+(checkout\s+--\s+\.|restore\s+\.?(\s|$)|checkout\s+\.\s*$)"),
    # 进程/电源（任何形式，不再要求 /f）
    re.compile(r"\btaskkill\b"),
    re.compile(r"\bstop-process\b"),
    re.compile(r"\b(shutdown|reboot|poweroff)\b"),
    # 远程代码执行 / 混淆执行
    re.compile(r"\b(curl|wget|iwr|invoke-webrequest)\b[^\n;&|]*\|\s*(bash|sh|iex|powershell|pwsh)\b"),
    re.compile(r"\b(invoke-expression|iex)\b"),
    re.compile(r"-encodedcommand\b"),
    # 批量权限/所有权变更
    re.compile(r"\bchmod\s+(-r|777)\b"),
    re.compile(r"\bchown\s+-r\b"),
)

_DANGEROUS_SHELL = tuple(
    re.compile(p.pattern, re.IGNORECASE) for p in _DANGEROUS_SHELL
)

# 只读命令前缀：命中这些且不含写重定向时，即使提到受保护文件也放行。
# 否则 `cat FAQ.md`（答疑正常流程）会被误杀。
_READONLY_CMD = re.compile(
    r"^\s*(cat|type|more|less|head|tail|grep|egrep|findstr|"
    r"get-content|gc|select-string|sls|"
    r"git\s+(diff|show|log|status|blame|grep)|"
    r"dir|ls|find|where|stat|wc|file|du)\b",
    re.IGNORECASE,
)

# 写重定向 / 就地写：即使命令前缀是只读，只要出现这些就按写处理
_WRITE_REDIRECT = re.compile(
    r"(>>?|\|\s*(tee|out-file|set-content|add-content))", re.IGNORECASE
)

# 机器人自身的业务文件：被 agent 改掉会直接影响线上行为
_PROTECTED_FILES = (
    "faq.md",
    "faq_pending.md",
    "faq_review.json",
    "tasks.json",
    "tasks_user.json",
    "watchers.json",
    "state.json",
    "config.json",
    "secrets.json",
    "earobot.py",
    "agent_client.py",
    "send_msg.py",
    "scheduler.py",
    "watcher.py",
    "schedule_user.py",
)

# metadata 键名归一化：SDK 不同版本/不同工具用 camelCase、下划线或别的名字
_CMD_KEYS = ("command", "cmd", "script", "command_line", "commandline")
_PATH_KEYS = ("filepath", "file_path", "filePath", "path", "target",
              "notebook_path", "notebookPath", "target_file", "uri")


def _as_bool(v) -> bool:
    """is_danger 可能是 bool，也可能是字符串 "false"。"""
    if isinstance(v, bool):
        return v
    if isinstance(v, str):
        return v.strip().lower() in ("1", "true", "yes", "y", "on")
    return bool(v)


def _first(meta: dict, keys) -> str:
    for k in keys:
        v = meta.get(k)
        if isinstance(v, str) and v.strip():
            return v
    return ""


def _shell_text(meta: dict) -> str:
    """把命令与 patterns 合并成一段待检查文本。

    SDK 事件里 `patterns` 与 `command` 是并列字段，只读 command 会漏。
    """
    parts = [_first(meta, _CMD_KEYS)]
    pats = meta.get("patterns")
    if isinstance(pats, (list, tuple)):
        parts.extend(str(p) for p in pats if p)
    elif isinstance(pats, str) and pats:
        parts.append(pats)
    return "\n".join(p for p in parts if p)


def _judge_permission(props: dict) -> tuple[str, str]:
    """返回 ("allow"|"reject", 原因)。

    默认拒绝（deny-by-default）：只有明确识别的只读/安全工具放行；
    未知工具名一律拒绝，避免 SDK 新增工具或 MCP 工具绕过安全网。
    """
    permission = (props.get("permission") or "").strip()
    tool = permission.lower().replace("-", "").replace("_", "")
    meta = props.get("metadata") or {}
    if not isinstance(meta, dict):
        meta = {}

    # 1) 服务端自带危险标记——最权威，优先采信
    if _as_bool(meta.get("is_danger")):
        return "reject", "server_marked_danger"

    # 2) shell 类
    if tool in {t.replace("_", "") for t in _SHELL_TOOLS}:
        text = _shell_text(meta)
        low = text.lower()

        for pat in _DANGEROUS_SHELL:
            if pat.search(text):
                return "reject", "dangerous_command"

        # 受保护文件：只读命令放行；写/重定向才拒绝
        hits = [n for n in _PROTECTED_FILES if n in low]
        if hits:
            readonly = bool(_READONLY_CMD.match(text)) and \
                not _WRITE_REDIRECT.search(text)
            if not readonly:
                return "reject", f"touches_protected_file:{hits[0]}"

        return "allow", f"{tool}_non_destructive"

    # 3) 写文件类
    if tool in {t.replace("_", "") for t in _WRITE_TOOLS}:
        path = _first(meta, _PATH_KEYS).replace("\\", "/")
        name = path.rsplit("/", 1)[-1].lower().rstrip(". ")
        if name in _PROTECTED_FILES:
            return "reject", f"protected_file:{name}"
        return "allow", "normal_file_write"

    # 4) 明确只读/无副作用的工具
    if tool in {t.replace("_", "") for t in _SAFE_TOOLS}:
        return "allow", f"safe_tool:{tool}"

    # 5) 未知工具：默认拒绝（宁可让模型换只读方式，也不放行未知副作用）
    return "reject", f"unknown_tool:{permission or '?'}"


_SECRET_RE = re.compile(
    r"(?i)(token|password|passwd|secret|apikey|api_key|authorization)"
    r"([=:\s]+)([^\s\"']+)")
# Authorization: Bearer <token> / -H "X-Api-Key: <token>" 这类两段式
_BEARER_RE = re.compile(r"(?i)\b(bearer)\s+([^\s\"']+)")


def _permission_summary(props: dict) -> str:
    """审计日志用的一行摘要：不含 prompt 正文，且对凭据做脱敏。"""
    permission = props.get("permission") or "?"
    meta = props.get("metadata") or {}
    if not isinstance(meta, dict):
        meta = {}
    detail = _first(meta, _CMD_KEYS) or _first(meta, _PATH_KEYS)
    detail = str(detail).replace("\n", " ")
    detail = _BEARER_RE.sub(r"\1 ***", detail)      # 先处理 Bearer <token>
    detail = _SECRET_RE.sub(r"\1\2***", detail)
    return f"{permission} {detail[:120]}".strip()


# ══════════════════════════════════════════════════════════
# 后端一：`-p`（批处理 + 降级兜底）
# ══════════════════════════════════════════════════════════

class PrintAgent:
    """复用 earobot 的 run_cmd / extract_final_reply，行为与迁移前一致。

    会话由本类自己生成 UUID 并持久化，首次 `--session-id` 建、之后 `--sessions` 续。
    """

    backend = "print"

    def __init__(self, *, codeagent: str, cwd: str, ca_cert: str = "",
                 runner=None, cleaner=None,
                 gate: ConcurrencyGate | None = None,
                 session_store=None):
        self._codeagent = codeagent
        self._cwd = cwd
        self._runner = runner
        self._cleaner = cleaner
        self._gate = gate or ConcurrencyGate(3)
        self._store = session_store
        self._sessions: dict[str, str] = {}
        self._lock = threading.Lock()

    def _session_for(self, chat_key: str, kind: str) -> tuple[str, bool]:
        """返回 (session_id, 是否复用已有会话)。

        会话 id 两边通用（同一个 projects 目录、同为 uuid）：
        SDK 建的会话 -p 也能用 --sessions 续上，反之亦然。
        因此这里会依次尝试 print: / 裸键 / sdk: 三个槽位，
        保证降级只换传输方式、不换会话。
        """
        skey = f"print:{chat_key}"
        with self._lock:
            sess = self._sessions.get(skey)
        if sess:
            return sess, True
        if self._store is not None:
            sess = self._store.get(skey) or ""
            if not sess:
                # 裸键 = 升级前只有 -p 时的老槽位；sdk: = SDK 后端建的。
                for alt in (chat_key, f"sdk:{chat_key}"):
                    cand = self._store.get(alt) or ""
                    if cand:
                        self._store.set(skey, cand, kind)
                        print(f"[agent] 续用已有会话: {alt} → print:{chat_key} "
                              f"({cand[:8]})")
                        sess = cand
                        break
            if sess:
                with self._lock:
                    self._sessions[skey] = sess
                return sess, True
        sess = str(uuid.uuid4())
        with self._lock:
            self._sessions[skey] = sess
        if self._store is not None:
            self._store.set(skey, sess, kind)
        return sess, False

    def _forget(self, chat_key: str) -> None:
        skey = f"print:{chat_key}"
        with self._lock:
            self._sessions.pop(skey, None)
        if self._store is not None:
            self._store.drop(skey)

    # -- 逻辑键 API（调用方不感知 print: 前缀） --
    def has_session(self, key: str) -> bool:
        skey = f"print:{key}"
        with self._lock:
            if self._sessions.get(skey):
                return True
        return bool(self._store and self._store.get(skey))

    def session_age(self, key: str) -> float:
        skey = f"print:{key}"
        with self._lock:
            in_memory = bool(self._sessions.get(skey))
        if self._store is None:
            return 0.0 if in_memory else float("inf")
        if not (in_memory or self._store.get(skey)):
            return float("inf")
        return self._store.age(skey)

    def drop_session(self, key: str) -> None:
        self._forget(key)

    def ask(self, prompt: str, *, chat_key: str, timeout: float,
            kind: str = "chat") -> AgentResult:
        started = time.time()
        state: dict[str, Any] = {}

        def _once() -> str:
            # 会话解析放在 chat 锁内：否则并发请求会各建一个会话并互相覆盖
            sess, reused = self._session_for(chat_key, kind)
            state["sess"] = sess
            state["reused"] = reused
            flag = "--sessions" if reused else "--session-id"
            return self._runner(
                [self._codeagent, "-p", flag, sess, prompt],
                timeout=int(timeout))

        try:
            out = self._gate.run(chat_key, _once, timeout=timeout)
        except TimeoutError as e:
            return AgentResult(session_id=state.get("sess", ""), ok=False,
                               error="queue_timeout",
                               meta={"backend": "print", "detail": str(e)})

        sess = state.get("sess", "")
        reused = state.get("reused", False)
        text = self._cleaner(out) if self._cleaner else out
        if reused and not text:
            # 空输出无法区分「会话失效」与「超时/合法空答案」：run_cmd 会把
            # 超时异常吞掉并返回 ""。这里只重建会话、**不重发 prompt**，
            # 否则子进程在被杀前已发过消息/提过 MR 的情况下会重复执行。
            print(f"[agent] -p 会话可能失效，已丢弃会话（不重发）: {chat_key}")
            self._forget(chat_key)
        return AgentResult(
            text=text, session_id=sess, ok=bool(text),
            error="" if text else "empty_output",
            meta={"backend": "print",
                  "elapsed_ms": int((time.time() - started) * 1000),
                  "resumed": reused},
        )

    def ask_once(self, prompt: str, *, timeout: float) -> AgentResult:
        started = time.time()
        try:
            out = self._gate.run(
                f"once:{uuid.uuid4().hex[:8]}",
                lambda: self._runner(
                    [self._codeagent, "-p", "--no-session-persistence", prompt],
                    timeout=int(timeout)),
                timeout=timeout)
            text = self._cleaner(out) if self._cleaner else out
            return AgentResult(text=text, ok=bool(text),
                               error="" if text else "empty_output",
                               meta={"backend": "print",
                                     "elapsed_ms": int((time.time() - started) * 1000)})
        except TimeoutError as e:
            return AgentResult(ok=False, error="queue_timeout",
                               meta={"backend": "print", "detail": str(e)})

    def health(self) -> bool:
        return bool(self._codeagent) and Path(self._codeagent).exists()

    def close(self) -> None:
        return


# ══════════════════════════════════════════════════════════
# 后端二：SDK（常驻 serve + 单条 SSE）
# ══════════════════════════════════════════════════════════

class SdkAgent:
    backend = "sdk"

    def __init__(self, *, cwd: str, config_dir: str, app_id: str, api_key: str,
                 default_permission_mode: str = "default",
                 slots: int = 3, gate: ConcurrencyGate | None = None,
                 session_store=None,
                 binary_path: str = "", ca_cert: str = ""):
        self._cwd = cwd
        self._config_dir = config_dir
        self._app_id = app_id
        self._api_key = api_key
        # 用配置里的 CLI 与 CA，而不是 SDK 自带的那份：
        # 否则降级到 -p 时两边行为/会话格式可能不一致，企业 CA 也可能缺失。
        self._binary_path = binary_path
        self._ca_cert = ca_cert
        self._perm = default_permission_mode
        self._gate = gate or ConcurrencyGate(slots)
        self._store = session_store
        self._server = None
        self._client = None
        self._sessions: dict[str, str] = {}
        self._sess_lock = threading.Lock()
        self._waiters: dict[str, threading.Event] = {}
        self._results: dict[str, dict] = {}
        self._results_lock = threading.Lock()
        self._pending_perms: set[str] = set()
        self._answered: dict[str, float] = {}      # req_id -> ts，短 TTL 去重
        self._permission_q: queue.Queue = queue.Queue()
        self._stream_ready = threading.Event()
        self._stream_alive = False
        self._closed = False
        self._start()

    # ── 生命周期 ─────────────────────────────────────
    def _start(self):
        from codeagent_sdk import create_code_agent_server

        # 必须“追加”而不是 setdefault：企业机器常已预置 NO_PROXY 且不含 localhost，
        # 那样 SDK 对本地 serve 的请求会走代理，表现为 SSE 静默断开。
        for var in ("NO_PROXY", "no_proxy"):
            cur = os.environ.get(var, "")
            parts = [p.strip() for p in cur.split(",") if p.strip()]
            for need in ("127.0.0.1", "localhost"):
                if need not in parts:
                    parts.append(need)
            os.environ[var] = ",".join(parts)

        if os.environ.get("CODEAGENT3_REMOTE"):
            raise RuntimeError(
                "SDK 不得以 remote 模式运行：远程模式会拒绝 bypassPermissions，"
                "导致无人值守任务卡在权限询问")

        srv_kwargs: dict[str, Any] = {
            "cwd": self._cwd,
            "config_dir": self._config_dir,
            "timeout": 60,
        }
        # 仅在配置的二进制真实存在时才指定，避免把路径写错变成启动失败
        binary = (self._binary_path or "")
        if binary and Path(binary).exists():
            srv_kwargs["binary_path"] = binary
        if self._ca_cert and Path(self._ca_cert).exists():
            srv_kwargs["env"] = {"NODE_EXTRA_CA_CERTS": self._ca_cert}

        # 初始化失败必须自己收尸：create_code_agent_server 已经 Popen 了子进程，
        # 若后续 client() 建失败（凭据无效/网络异常），不 close 就会留下孤儿 serve。
        try:
            self._server = create_code_agent_server(**srv_kwargs)
            self._client = self._server.client(
                "v2", app_id=self._app_id, api_key=self._api_key)
        except Exception:
            self._close_server_only()
            raise

        # SDK 的 httpx client 默认 timeout=None，等于禁用所有超时：
        # POST/健康检查/权限回复可能无限阻塞，使外层 timeout 形同虚设。
        # connect=2.0（设计 Fix 2）：serve 是本机回环连接，健康时握手 <10ms；
        # serve 死亡时每跳 5s → 2s，事故场景整条链路少烧 ~9s。
        try:
            import httpx
            self._client.get_httpx_client().timeout = httpx.Timeout(
                30.0, connect=2.0, read=60.0)
        except Exception as e:
            print(f"[agent] 设置 HTTP 超时失败: {e}")

        threading.Thread(target=self._stream_events,
                         name="agent-sdk-events", daemon=True).start()
        # 权限/提问回复放独立线程：否则会在 SSE 读线程里做同步 HTTP，
        # 服务端慢时整条事件流停摆，其他会话被误判超时。
        threading.Thread(target=self._permission_worker,
                         name="agent-sdk-perm", daemon=True).start()
        if not self._stream_ready.wait(timeout=15):
            print("[agent] SSE 流在 15s 内未就绪，继续启动（health 会反映）")

    def _close_server_only(self):
        """初始化失败时清理已经拉起的 serve 子进程。"""
        try:
            if self._server is not None:
                self._server.close()
        except Exception as e:
            print(f"[agent] serve 子进程清理失败: {type(e).__name__}: {e}")
        self._server = None

    def _stream_events(self):
        """常驻订阅 `/event`。断线必须重连：否则所有请求只能等到超时。"""
        backoff = 1
        while not self._closed:
            try:
                with self._client.get_httpx_client().stream(
                        "GET", "/event", params={"directory": self._cwd},
                        timeout=None) as resp:
                    self._stream_alive = True
                    self._stream_ready.set()
                    backoff = 1
                    for line in resp.iter_lines():
                        if self._closed:
                            return
                        if not line.startswith("data: "):
                            continue
                        try:
                            evt = json.loads(line[6:])
                        except json.JSONDecodeError:
                            continue
                        self._dispatch(evt)
                if self._closed:
                    return
                print("[agent] SSE 流结束，准备重连")
            except Exception as e:
                if self._closed:
                    return
                print(f"[agent] SSE 订阅断开({type(e).__name__}: {e})，{backoff}s 后重连")
            finally:
                self._stream_alive = False
                self._stream_ready.set()

            # 断流期间在途请求不会再有事件到达，直接以失败唤醒，
            # 避免它们空等满超时后触发降级重放。
            self._fail_all_waiters("stream_lost")
            time.sleep(backoff)
            backoff = min(backoff * 2, 30)

    def _fail_all_waiters(self, error: str) -> None:
        with self._results_lock:
            slots = list(self._results.values())
        for slot in slots:
            if not slot.get("error"):
                slot["error"] = error
        for sid in list(self._waiters.keys()):
            self._wake(sid)

    def _dispatch(self, evt: dict):
        etype = evt.get("type")
        props = evt.get("properties") or {}

        # 权限/提问事件即便没有匹配的 slot（子 agent、后台续轮）也必须应答，
        # 因此先处理，再对需要 slot 的事件提前返回。
        if etype == "permission.asked":
            self._enqueue_permission(props)
            return
        if etype == "question.asked":
            self._enqueue_answer(props)
            return

        sid = props.get("sessionID")
        if not sid:
            return
        # 子 agent 的事件用 parent_session_id 归到父会话
        with self._results_lock:
            slot = self._results.get(sid)
            if slot is None:
                parent = props.get("parent_session_id") or props.get("parentSessionID")
                if parent:
                    slot = self._results.get(parent)
                    sid = parent
        if slot is None:
            return

        if etype == "message.part.delta":
            # 只收正文。thinking 是思考过程，tool_input 是工具入参 JSON 片段，
            # 拼进来会在「result 消息缺失」时产出垃圾答案且仍被判成功。
            if props.get("field") == "text":
                slot["deltas"].append(props.get("delta", ""))
        elif etype == "message.updated":
            info = props.get("info") or {}
            if info.get("type") == "result":
                if info.get("is_error"):
                    # 内核错误结果（如 max_turns / error_during_execution）
                    # 不能当成正常回答返回。
                    slot["error"] = "agent_result_error"
                    slot["error_detail"] = str(info.get("result"))[:500]
                    self._wake(sid)
                else:
                    slot["text"] = info.get("result") or slot.get("text")
                    slot["stop_reason"] = info.get("stop_reason")
        elif etype == "session.error":
            # 不覆盖已置位的终止原因：超时后 _cancel 会触发一条 aborted 错误，
            # 若覆盖成 agent_error，上层会误判成「可重试」而重复执行。
            raw = str(props.get("error") or props)
            kind = _classify_error(raw)
            if kind == "transient" or props.get("final") is False:
                # 服务端还在重试，不能提前结束等待
                print(f"[agent] 会话瞬时错误，继续等待: {raw[:120]}")
                return
            if not slot.get("error"):
                slot["error"] = kind
                slot["error_detail"] = raw[:500]
            self._wake(sid)
        elif etype == "session.idle":
            if not props.get("runningSubagents"):
                self._wake(sid)

    def _wake(self, sid: str):
        ev = self._waiters.get(sid)
        if ev:
            ev.set()

    def _enqueue_permission(self, props: dict):
        req_id = props.get("id")
        if not req_id:
            return
        with self._results_lock:
            if req_id in self._answered:
                return
            self._answered[req_id] = time.time()
        self._permission_q.put(("permission", props))

    def _enqueue_answer(self, props: dict):
        req_id = props.get("id")
        if not req_id:
            return
        with self._results_lock:
            if req_id in self._answered:
                return
            self._answered[req_id] = time.time()
        self._permission_q.put(("question", props))

    def _permission_worker(self):
        while not self._closed:
            try:
                kind, props = self._permission_q.get(timeout=1)
            except queue.Empty:
                self._expire_answered()
                continue
            try:
                if kind == "permission":
                    self._auto_permission(props)
                else:
                    self._auto_answer(props)
            except Exception as e:
                print(f"[agent] 回复{kind}失败: {e}")

    def _expire_answered(self):
        """req_id 去重集合保留 10 分钟，避免服务端重推导致重复回复。"""
        cutoff = time.time() - 600
        with self._results_lock:
            for k, ts in list(self._answered.items()):
                if ts < cutoff:
                    self._answered.pop(k, None)

    def _auto_permission(self, props: dict):
        """无人值守时自动回复权限询问：安全操作放行，危险操作拒绝。

        实测事件结构（字段名与 wiki 文档不一致，以此为准）：
          Write: permission="Write", metadata={filepath, diff, is_danger}
          Bash:  permission="Bash",  metadata={command, description, is_danger}
        """
        decision, reason = _judge_permission(props)
        if decision == "reject":
            print(f"[agent] 拒绝危险操作({reason}): {_permission_summary(props)}")
        else:
            print(f"[agent] 自动放行({reason}): {_permission_summary(props)}")
        try:
            from codeagent_sdk.v2.api.permission import permission_reply
            from codeagent_sdk.v2.models.permission_reply_request import (
                PermissionReplyRequest,
            )
            from codeagent_sdk.v2.models.permission_reply_request_reply import (
                PermissionReplyRequestReply,
            )
            # 必须用 ONCE：ALWAYS 会把这次判断写成会话级永久规则，
            # 一旦本层漏判，后续同类操作不再产生 permission.asked，
            # 自动审批的安全网就彻底失效了。
            reply = (PermissionReplyRequestReply.REJECT if decision == "reject"
                     else PermissionReplyRequestReply.ONCE)
            permission_reply.sync_detailed(
                props.get("id"), client=self._client,
                body=PermissionReplyRequest(reply=reply),
                directory=self._cwd)
        except Exception as e:
            print(f"[agent] 自动回复权限失败: {e}")

    def _auto_answer(self, props: dict):
        req_id = props.get("id")
        questions = props.get("questions") or []
        if not req_id or not questions:
            return
        # 不再盲选第一项：模型提问常是「是否覆盖/是否强制删除/是否继续」，
        # 第一项通常是 Yes，无人值守时等于自动批准危险操作。
        # 优先选明确的否定项；没有否定项则取最后一项（UI 里通常是 Cancel/Other）。
        answers = []
        for q in questions:
            opts = q.get("options") or []
            labels = [str(o.get("label", "")) for o in opts]
            neg = next((l for l in labels
                        if l.strip().lower() in
                        ("否", "no", "取消", "cancel", "跳过", "skip",
                         "reject", "拒绝", "不", "n")), None)
            if neg is None and labels:
                neg = labels[-1]
            if neg is None:
                print(f"[agent] 提问无可选项，跳过回复: {str(q)[:120]}")
                return
            answers.append([neg])
        print(f"[agent] 自动回答提问（保守选择）: {answers}")
        try:
            from codeagent_sdk.v2.api.question import question_reply
            from codeagent_sdk.v2.models.question_reply_request import (
                QuestionReplyRequest,
            )
            question_reply.sync_detailed(
                req_id, client=self._client,
                body=QuestionReplyRequest(answers=answers),
                directory=self._cwd)
        except Exception as e:
            print(f"[agent] 自动回复提问失败: {e}")

    # ── 会话 ─────────────────────────────────────────
    def _perm_mode(self):
        from codeagent_sdk.v2.models.permission_mode_input import (
            PermissionModeInput as PM,
        )
        return {
            "acceptEdits": PM.ACCEPTEDITS,
            "auto": PM.AUTO,
            "bypassPermissions": PM.BYPASSPERMISSIONS,
            "dontAsk": PM.DONTASK,
            "plan": PM.PLAN,
            "default": PM.DEFAULT,
        }.get(self._perm, PM.DEFAULT)

    def _create_session(self, kind: str) -> str:
        from codeagent_sdk.v2.api.session import session_create
        from codeagent_sdk.v2.models.session_create_request import (
            SessionCreateRequest,
        )
        try:
            r = session_create.sync_detailed(
                client=self._client, directory=self._cwd,
                body=SessionCreateRequest(title=f"eabot-{kind}",
                                          permission_mode=self._perm_mode()))
        except Exception as e:
            print(f"[agent] 建会话异常({type(e).__name__}: {e})")
            return ""
        if r.status_code.value >= 400:
            print(f"[agent] 建会话失败: HTTP {r.status_code.value}")
            return ""
        return getattr(r.parsed, "id", "") or ""

    @staticmethod
    def _ns(chat_key: str) -> str:
        """存储槽位名。命名空间只用于「谁创建的槽位」，不代表 id 不通用。

        实测 SDK 与 -p 的 session 都存在同一个 projects 目录、同为 uuid，
        可以互相续上（session_get 返回 200、prompt 能正常受理并沿用历史），
        所以降级切换时不应换会话，只换传输方式。
        """
        return f"sdk:{chat_key}"

    def _session_exists(self, sid: str) -> bool:
        """只读校验会话是否仍在服务端。

        查不到就按「已消失」处理（返回 False），因为调用方只在失败路径上
        用它做清理决策；误判为存在只是多留一轮旧会话，不会造成重复执行。
        """
        if not sid:
            return False
        try:
            from codeagent_sdk.v2.api.session import session_get
            r = session_get.sync_detailed(
                sid, client=self._client, directory=self._cwd)
            return r.status_code.value < 400 and getattr(r, "parsed", None) is not None
        except Exception:
            return False

    def _get_session(self, chat_key: str, kind: str) -> str:
        key = self._ns(chat_key)
        with self._sess_lock:
            sess = self._sessions.get(key)
        if sess:
            return sess
        if self._store is not None:
            sess = self._store.get(key) or ""
            if not sess:
                # 会话 id 两边通用：优先复用 -p 时代的裸键 / print: 槽位里的 id，
                # 这样从 -p 切到 SDK（或反向降级）不会换会话、上下文不中断。
                for alt in (chat_key, f"print:{chat_key}"):
                    cand = self._store.get(alt) or ""
                    if cand and self._session_exists(cand):
                        print(f"[agent] 续用已有会话: {alt} → sdk:{chat_key} "
                              f"({cand[:8]})")
                        self._store.set(key, cand, kind)
                        sess = cand
                        break
            if sess:
                with self._sess_lock:
                    self._sessions[key] = sess
                return sess
        sess = self._create_session(kind)
        if sess:
            with self._sess_lock:
                self._sessions[key] = sess
            if self._store is not None:
                self._store.set(key, sess, kind)
        return sess

    def _drop_session(self, chat_key: str):
        key = self._ns(chat_key)
        with self._sess_lock:
            self._sessions.pop(key, None)
        if self._store is not None:
            self._store.drop(key)

    # -- 逻辑键 API（调用方不感知 sdk: 前缀） --
    def has_session(self, key: str) -> bool:
        nkey = self._ns(key)
        with self._sess_lock:
            if self._sessions.get(nkey):
                return True
        return bool(self._store and self._store.get(nkey))

    def session_age(self, key: str) -> float:
        nkey = self._ns(key)
        with self._sess_lock:
            in_memory = bool(self._sessions.get(nkey))
        if self._store is None:
            return 0.0 if in_memory else float("inf")
        if not (in_memory or self._store.get(nkey)):
            return float("inf")
        return self._store.age(nkey)

    def drop_session(self, key: str) -> None:
        self._drop_session(key)

    # ── 执行 ─────────────────────────────────────────
    def _prompt(self, sid: str, prompt: str, timeout: float) -> dict:
        from codeagent_sdk.v2.api.prompt import session_prompt_async
        from codeagent_sdk.v2.models.prompt_async_request import PromptAsyncRequest
        from codeagent_sdk.v2.models.prompt_async_request_parts_item_type_0 import (
            PromptAsyncRequestPartsItemType0,
        )

        # SSE 断了就别发了：发了也只能空等满超时，且 accepted 后不允许降级。
        # 标签用 stream_down（pre-check 命中 = POST 从未发出，可安全降级），
        # 与「在途请求被断流唤醒」的 stream_lost（可能已在服务端执行，
        # 不允许降级）严格区分——见设计文档评审点 3。
        if not self._stream_alive:
            return {"error": "stream_down", "accepted": False,
                    "text": None, "deltas": []}

        ev = threading.Event()
        slot: dict[str, Any] = {"text": None, "deltas": [], "error": None,
                                "accepted": False, "timed_out": False}
        with self._results_lock:
            self._results[sid] = slot
            self._waiters[sid] = ev

        # POST 阶段可能「服务端已收下并开始执行」但我们这边抛异常（读超时、
        # 连接重置、202 响应体解析失败）。这种情况必须按「已受理」处理，
        # 否则降级层会用 -p 重跑同一条指令，造成重复副作用。
        try:
            r = session_prompt_async.sync_detailed(
                client=self._client, session_id=sid, directory=self._cwd,
                body=PromptAsyncRequest(
                    parts=[PromptAsyncRequestPartsItemType0(type_="text", text=prompt)],
                    permission_mode=self._perm_mode()))
        except Exception as e:
            # 分级（设计 Fix 1）：ConnectError/ConnectTimeout 发生在 TCP 握手
            # 阶段，请求体尚未写出，服务端不可能受理 → accepted=False，
            # 降级层据此安全重发。其余（ReadTimeout 等）请求已发出、结果
            # 未知，维持 accepted=True 保守处理，防止重复副作用。
            if _is_connect_phase_error(e):
                slot["accepted"] = False
                slot["error"] = "connect_failed"
            else:
                slot["accepted"] = True
                slot["error"] = "transport_uncertain"
            slot["error_detail"] = f"{type(e).__name__}: {e}"[:300]
            with self._results_lock:
                self._waiters.pop(sid, None)
                self._results.pop(sid, None)
            return slot

        try:
            if r.status_code.value >= 400:
                # 404 = 会话不存在，POST 明确未被受理，可安全重建重试
                slot["error"] = _classify_error(
                    f"{r.status_code.value} {str(getattr(r, 'content', ''))[:200]}")
                return slot

            # 202 但 prompt_id/message_id 为空 = 服务端容量拒绝（未执行、也不会发事件）。
            # 必须立刻返回，否则会一直等到超时，再触发危险的重发。
            parsed = getattr(r, "parsed", None)
            prompt_id = getattr(parsed, "prompt_id", None) if parsed else None
            if parsed is not None and hasattr(parsed, "prompt_id") and not prompt_id:
                slot["error"] = "session_busy"
                return slot

            slot["accepted"] = True          # 从这里开始，服务端可能已经产生副作用
            if not ev.wait(timeout=timeout):
                slot["timed_out"] = True
                slot["error"] = "timeout"
                self._cancel(sid)
            return slot
        finally:
            with self._results_lock:
                self._waiters.pop(sid, None)
                self._results.pop(sid, None)

    def _cancel(self, sid: str):
        try:
            from codeagent_sdk.v2.api.prompt import session_abort
            session_abort.sync_detailed(
                client=self._client, session_id=sid, directory=self._cwd)
        except Exception as e:
            print(f"[agent] 取消会话失败: {e}")

    def _finalize(self, slot: dict) -> str:
        text = (slot.get("text") or "").strip()
        if not text:
            text = "".join(slot.get("deltas") or []).strip()
        return _strip_thinking(text)

    def ask(self, prompt: str, *, chat_key: str, timeout: float,
            kind: str = "chat") -> AgentResult:
        if self._closed:
            return AgentResult(ok=False, error="closed",
                               meta={"backend": "sdk"})
        started = time.time()
        attempts = 0
        while True:
            attempts += 1
            holder: dict[str, str] = {}

            def _once() -> dict:
                # 会话解析/创建放进 chat 锁内：否则两个线程会各建一个会话，
                # 后写覆盖先写，先到的线程拿着被覆盖的 sid 继续跑（上下文分裂）。
                sid = holder.get("sid") or self._get_session(chat_key, kind)
                holder["sid"] = sid
                if not sid:
                    return {"error": "session_create_failed", "accepted": False}
                return self._prompt(sid, prompt, timeout)

            try:
                slot = self._gate.run(chat_key, _once, timeout=timeout)
            except TimeoutError as e:
                return AgentResult(session_id=holder.get("sid", ""), ok=False,
                                   error="queue_timeout",
                                   meta={"backend": "sdk", "detail": str(e)})
            sid = holder.get("sid", "")
            if slot.get("error") == "session_create_failed":
                return AgentResult(ok=False, error="session_create_failed",
                                   meta={"backend": "sdk"})

            # 只有「未被受理」的 404 才允许重建重发。
            # session_lost 表示 prompt 已被受理但 runtime 关闭，重发会造成
            # 重复副作用（重复发消息/提 MR/改文件），因此只重建会话、返回失败，
            # 由用户下一轮重新开始。
            if slot.get("error") == "http_404" and not slot.get("accepted") \
                    and attempts == 1:
                print(f"[agent] 会话不存在，重建后重试: {chat_key}")
                self._drop_session(chat_key)
                continue
            if slot.get("error") == "session_lost":
                print(f"[agent] 会话运行态已关闭，重建但不重发: {chat_key}")
                self._drop_session(chat_key)
            elif slot.get("error") in (None, "empty_output") and slot.get("accepted") \
                    and not self._session_exists(sid):
                # 会话在服务端已不存在（被删/重启），但错误被识别成空输出。
                # 丢弃它，让下一轮直接重建；本轮不重发，避免重复副作用。
                print(f"[agent] 会话已不存在，丢弃以便下一轮重建: {chat_key}")
                self._drop_session(chat_key)

            text = self._finalize(slot)
            ok = bool(text) and not slot.get("error")
            return AgentResult(
                text=text, session_id=sid, ok=ok,
                error="" if ok else (slot.get("error") or "empty_output"),
                meta={"backend": "sdk",
                      "elapsed_ms": int((time.time() - started) * 1000),
                      "attempts": attempts},
                accepted=bool(slot.get("accepted")),
            )

    def ask_once(self, prompt: str, *, timeout: float) -> AgentResult:
        if self._closed:
            return AgentResult(ok=False, error="closed",
                               meta={"backend": "sdk"})
        started = time.time()
        sid = self._create_session("once")
        if not sid:
            return AgentResult(ok=False, error="session_create_failed",
                               meta={"backend": "sdk"})
        slot: dict = {}
        try:
            key = f"once:{uuid.uuid4().hex[:8]}"
            slot = self._gate.run(key, lambda: self._prompt(sid, prompt, timeout),
                                  timeout=timeout)
            text = self._finalize(slot)
            ok = bool(text) and not slot.get("error")
            return AgentResult(text=text, session_id=sid, ok=ok,
                               error="" if ok else (slot.get("error") or "empty_output"),
                               meta={"backend": "sdk",
                                     "elapsed_ms": int((time.time() - started) * 1000)},
                               accepted=bool(slot.get("accepted")))
        except TimeoutError as e:
            return AgentResult(ok=False, error="queue_timeout",
                               meta={"backend": "sdk", "detail": str(e)})
        finally:
            # 超时/中止后 abort 未必生效，服务端可能仍在执行并产生副作用。
            # 此时删会话会让后续事件失去落点、也无法审计，因此只在
            # 状态明确时清理（正常结束，或明确失败但未超时）。
            unknown_state = bool(
                slot and (slot.get("timed_out")
                          or slot.get("error") in ("timeout", "stream_lost",
                                                   "closed", "transport_uncertain")))
            if not unknown_state:
                try:
                    from codeagent_sdk.v2.api.session import session_delete
                    session_delete.sync_detailed(
                        sid, client=self._client, directory=self._cwd)
                except Exception as e:
                    print(f"[agent] 清理一次性会话失败: {e}")
            else:
                print(f"[agent] 一次性会话状态未知，暂不删除: {sid[:8]}")

    def health(self) -> bool:
        if self._closed or self._server is None:
            return False
        # SSE 断了等价于后端不可用：事件到不了，所有请求只能等超时。
        if not self._stream_alive:
            return False
        try:
            from codeagent_sdk.v2.api.global_ import global_health
            r = global_health.sync_detailed(client=self._client)
            return bool(getattr(r.parsed, "healthy", False))
        except Exception:
            return False

    def close(self):
        # 先标记关闭，并给在途请求一个明确的终止原因：
        # 否则它们会以 empty_output 收场，被 FallbackAgent 判成“可重试”
        # 而在退出过程中再拉起一个 -p 子进程。
        self._closed = True
        self._fail_all_waiters("closed")
        try:
            self._permission_q.put(("stop", {}))
        except Exception:
            pass
        try:
            if self._client is not None:
                self._client.get_httpx_client().close()
        except Exception:
            pass
        try:
            if self._server is not None:
                self._server.close()
        except Exception:
            pass


# ══════════════════════════════════════════════════════════
# 工厂 + 自动降级
# ══════════════════════════════════════════════════════════

class FallbackAgent:
    """SDK 优先，只在「请求未被受理」时降级到 `-p`。

    两条后端共用一把 chat 锁：否则同一 chat_key 的请求在 SDK 侧和 -p 侧
    各拿一把锁，会并发跑同一个会话（上下文互相覆盖）。
    """

    backend = "sdk+print"

    def __init__(self, primary: AgentClient, fallback: AgentClient, *,
                 enabled: bool = True, gate: ConcurrencyGate | None = None):
        self._primary = primary
        self._fallback = fallback
        self._enabled = enabled
        self._gate = gate or ConcurrencyGate(1)
        # 跨后端串行：内层两个 agent 各有一把 chat 锁，但它们是不同对象，
        # 同一 chat_key 在「SDK 跑着、紧接着降级到 -p」时会并发写同一个会话。
        # 这里再加一层独立锁（不复用内层 gate，避免同线程二次加锁死锁）。
        self._chat_locks: dict[str, list] = {}
        self._guard = threading.Lock()

    def _lock_for(self, key: str):
        with self._guard:
            entry = self._chat_locks.get(key)
            if entry is None:
                entry = [threading.Lock(), 0]
                self._chat_locks[key] = entry
            entry[1] += 1
            return entry[0]

    def _unlock_for(self, key: str, lock, held: bool = False) -> None:
        """held=True 表示锁已成功获取，需要释放；否则只减引用计数。"""
        if held:
            lock.release()
        with self._guard:
            entry = self._chat_locks.get(key)
            if entry is None:
                return
            entry[1] -= 1
            if entry[1] <= 0:
                self._chat_locks.pop(key, None)

    def _run_serialized(self, key: str, primary_call, fallback_call,
                        label: str, timeout: float) -> AgentResult:
        lock = self._lock_for(key)
        # 排队超时沿用调用方给的 timeout：写死短值会把 600s 的答疑压成 30s。
        if not lock.acquire(timeout=max(1.0, timeout)):
            self._unlock_for(key, lock)     # 只减引用计数，不 release
            return AgentResult(ok=False, error="queue_timeout",
                               meta={"backend": self.backend,
                                     "detail": "跨后端排队超时"})
        try:
            # 每轮都先试 SDK：会话 id 两边通用，降级不会丢上下文，
            # 因此无需粘滞，SDK 恢复后自然回到快路径。
            return self._retry_on_fallback(primary_call, fallback_call,
                                           key, label)
        finally:
            self._unlock_for(key, lock, held=True)

    def ask(self, prompt: str, *, chat_key: str, timeout: float,
            kind: str = "chat") -> AgentResult:
        return self._run_serialized(
            chat_key,
            lambda: self._primary.ask(prompt, chat_key=chat_key,
                                      timeout=timeout, kind=kind),
            lambda: self._fallback.ask(prompt, chat_key=chat_key,
                                       timeout=timeout, kind=kind),
            "ask", timeout)

    def ask_once(self, prompt: str, *, timeout: float) -> AgentResult:
        return self._retry_on_fallback(
            lambda: self._primary.ask_once(prompt, timeout=timeout),
            lambda: self._fallback.ask_once(prompt, timeout=timeout),
            "once", "ask_once")

    def _retry_on_fallback(self, primary_call, fallback_call,
                           key: str, label: str) -> AgentResult:
        """只在「请求未被受理」时降级重发。

        一旦 accepted=True，agent 可能已经发了消息/提了 MR/改了文件。
        此时换后端再跑一次 = 重复副作用，绝对不能做。
        """
        try:
            res = primary_call()
        except Exception as e:
            # 未知异常无法确认是否已受理：按「可能已受理」保守处理，不降级。
            print(f"[agent] {label} 异常({type(e).__name__}: {e})，按已受理保守处理")
            return AgentResult(ok=False, error="transport_uncertain",
                               meta={"no_retry_reason": "unknown_exception"},
                               accepted=True)

        if res.ok or not self._enabled:
            return res
        if res.accepted:
            print(f"[agent] SDK 已受理但失败({res.error})，拒绝降级以免重复执行: {key}")
            res.meta["degraded"] = False
            res.meta["no_retry_reason"] = "already_accepted"
            return res
        if res.error in ("queue_timeout", "session_busy", "agent_not_ready"):
            return res          # 尚未执行，不是后端故障
        if res.error in ("stream_lost", "closed"):
            # 在途请求被断流唤醒（或已关闭）：请求可能已在服务端执行，
            # 重发同样危险，不降级。
            return res
        # stream_down（pre-check 命中，POST 未发出）/ connect_failed（TCP
        # 连接阶段失败）/ session_create_failed / http_404 都是「可证明
        # 未受理」，落到下面的通用降级路径（设计 Fix 1c）。

        print(f"[agent] SDK 未受理即失败({res.error})，降级 -p: {key}")
        try:
            fb = fallback_call()
        except Exception as e:
            return AgentResult(ok=False, error=f"transport_error:{type(e).__name__}")
        fb.meta["degraded"] = True
        return fb

    def has_session(self, key: str) -> bool:
        return self._primary.has_session(key) or self._fallback.has_session(key)

    def session_age(self, key: str) -> float:
        # 取两者中较新的那个
        return min(self._primary.session_age(key), self._fallback.session_age(key))

    def drop_session(self, key: str) -> None:
        # 两边都清，否则降级切换后会「复活」旧会话
        self._primary.drop_session(key)
        self._fallback.drop_session(key)

    def health(self) -> bool:
        return self._primary.health() or self._fallback.health()

    def close(self) -> None:
        try:
            self._primary.close()
        finally:
            self._fallback.close()


def build_agent(cfg: dict, *, runner, cleaner, session_store=None,
                secrets: dict | None = None) -> AgentClient:
    codeagent = cfg.get("codeagent", "")
    cwd = cfg.get("codeagent_cwd", "")
    ca_cert = cfg.get("codeagent_ca_cert", "")
    gate = ConcurrencyGate(int(cfg.get("agent_global_slots", 3)))
    # -p 后端必须串行：并发 codeagent 进程会 EBADF 崩溃（原 SCHED_AGENT_LOCK 的约束）。
    # 全局 slots=3 只适用于 SDK（单进程多会话）。
    # 这里硬编码 1，不留配置口：一旦被调大就会突破 EBADF 保护。
    print_agent = PrintAgent(codeagent=codeagent, cwd=cwd, ca_cert=ca_cert,
                             runner=runner, cleaner=cleaner,
                             gate=ConcurrencyGate(1),
                             session_store=session_store)

    backend = (cfg.get("agent_backend") or "print").strip().lower()
    if backend != "sdk":
        print("[agent] 后端: print (-p)")
        return print_agent

    # 凭据优先取 secrets.json（已 gitignore），其次 config.json
    s = secrets or {}
    app_id = s.get("agent_app_id") or cfg.get("agent_app_id", "")
    api_key = s.get("agent_api_key") or cfg.get("agent_api_key", "")
    if not app_id or not api_key:
        print("[agent] 缺少 agent_app_id / agent_api_key，回落 -p")
        return print_agent

    sdk = None
    try:
        sdk = SdkAgent(
            cwd=cwd,
            config_dir=str(Path.home() / ".cac"),
            app_id=app_id,
            api_key=api_key,
            default_permission_mode=cfg.get("agent_permission_mode", "default"),
            gate=gate,
            session_store=session_store,
            binary_path=codeagent,
            ca_cert=ca_cert,
        )
        if not sdk.health():
            print("[agent] serve 健康检查失败，回落 -p")
            sdk.close()
            return print_agent
        print("[agent] 后端: sdk (常驻 serve)")
        return FallbackAgent(sdk, print_agent,
                             enabled=bool(cfg.get("agent_fallback_to_print", True)),
                             gate=gate)
    except Exception as e:
        print(f"[agent] SDK 初始化失败({type(e).__name__}: {e})，回落 -p")
        if sdk is not None:
            try:
                sdk.close()
            except Exception as e2:
                print(f"[agent] 回落清理 close 失败: {type(e2).__name__}: {e2}")
        return print_agent