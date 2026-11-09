"""统一调度器：读 tasks.json，按 cron 触发动作，结果走统一发送通道。

设计要点：
  - 轮询驱动（默认 30s 一次），不用"睡到精确时刻"，避免系统休眠/改时间后漂移
  - 状态落 scheduler_state.json，重启后恢复 next_run；进程崩溃也能靠 last_fired_at 判断
  - 执行前先写 last_fired_at（乐观标记），避免执行中崩溃导致下次重复触发
  - 同一任务不并发：上一轮未结束则记 skipped_overlap 并跳过
  - 漏跑补跑：仅当 catchup=true 且距今未超过 catchup_window_sec
  - 单实例部署（不实现分布式锁）；状态文件仍用原子写

动作函数约定：同步 callable(**params) -> str，返回给管理员看的报告文本。
调度器负责发送，动作本身不碰 bot / 网络（降低耦合，也避免线程里没有事件循环）。
"""

import asyncio
import json
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path

from croniter import croniter

from sender import Sender, build_sender


def now() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


@dataclass
class Task:
    id: str
    cron: str
    action: str
    enabled: bool = True
    send_via: str = "gateway"
    receiver: dict = field(default_factory=dict)
    params: dict = field(default_factory=dict)
    catchup: bool = False
    catchup_window_sec: int = 6 * 3600
    timeout_sec: int = 300
    retries: int = 0
    notify_on: str = "always"       # always / failure / never
    # ── 用户创建的定时任务（action="agent"）专用 ──
    instruction: str = ""           # 用户原话，交给 codeagent 执行
    chat_key: str = ""              # 复用哪个 codeagent 会话（独立任务为空=新会话）
    created_by: str = ""            # 创建人工号
    created_at: str = ""            # 创建时间
    label: str = ""                 # 展示用标题

    def next_run(self, base: datetime) -> datetime:
        return croniter(self.cron, base).get_next(datetime)

    def prev_run(self, base: datetime) -> datetime:
        return croniter(self.cron, base).get_prev(datetime)


def load_tasks(path: Path) -> tuple[dict, list[Task]]:
    """读任务表并校验。cron 非法直接抛错，避免上线后静默不跑。"""
    return _load_one(path)


def load_all_tasks(paths: list[Path]) -> tuple[dict, list[Task]]:
    """合并多个任务文件（内置 tasks.json + 用户 tasks_user.json）。

    后者优先：同 id 时用后面的覆盖前面的，便于用户任务暂时压过内置任务。
    文件不存在则跳过；任一文件格式错误只跳过该文件，不影响主服务。
    """
    meta: dict = {"timezone": "Asia/Shanghai", "tick_sec": 30}
    merged: dict[str, Task] = {}
    for p in paths:
        p = Path(p)
        if not p.exists():
            continue
        try:
            m, tasks = _load_one(p)
        except Exception as e:
            print(f"[{now()}] [调度] 跳过 {p.name}: {e}")
            continue
        meta.update({k: v for k, v in m.items() if v is not None})
        for t in tasks:
            merged[t.id] = t
    return meta, list(merged.values())


# 任务表里的 receiver.id 支持占位符，加载时替换成本机配置的管理员账号。
# 这样 tasks.json / tasks.example.json 可以进版本库而不带任何具体工号。
RECEIVER_ADMIN_PLACEHOLDER = "$admin"


def _resolve_receiver(receiver: dict) -> dict:
    """把 receiver.id 中的 $admin 占位符替换为当前配置的管理员账号。

    未配置 admin_acct 时保留原样，由发送层判断（缺 id 会跳过并打日志），
    避免把消息误发给模板里的字面量。
    """
    if not receiver:
        return {}
    rid = str(receiver.get("id", "") or "")
    if RECEIVER_ADMIN_PLACEHOLDER not in rid:
        return receiver
    admin = ""
    try:
        from earobot import ADMIN_ACCT as _admin   # 延迟导入，避免循环依赖
        admin = _admin or ""
    except Exception:
        admin = ""
    if not admin:
        print(f"[{now()}] [调度] receiver 用了 {RECEIVER_ADMIN_PLACEHOLDER} "
              f"但未配置 admin_acct，该任务的通知将不会发出")
        return {**receiver, "id": ""}
    return {**receiver, "id": rid.replace(RECEIVER_ADMIN_PLACEHOLDER, admin)}


def _load_one(path: Path) -> tuple[dict, list[Task]]:
    raw = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    tasks: list[Task] = []
    seen = set()
    for item in raw.get("tasks", []):
        tid = item.get("id", "").strip()
        if not tid:
            raise ValueError("tasks.json 存在缺少 id 的任务")
        if tid in seen:
            raise ValueError(f"tasks.json 任务 id 重复: {tid}")
        seen.add(tid)
        cron = item.get("cron", "").strip()
        if not croniter.is_valid(cron):
            raise ValueError(f"任务 {tid} 的 cron 非法: {cron!r}")
        action = item.get("action", "").strip()
        if not action:
            raise ValueError(f"任务 {tid} 缺少 action")
        if action == "agent" and not item.get("instruction", "").strip():
            raise ValueError(f"任务 {tid} 是 agent 类型但缺少 instruction")
        tasks.append(Task(
            id=tid,
            cron=cron,
            action=action,
            enabled=bool(item.get("enabled", True)),
            send_via=item.get("send_via", "gateway"),
            receiver=_resolve_receiver(item.get("receiver", {}) or {}),
            params=item.get("params", {}) or {},
            catchup=bool(item.get("catchup", False)),
            catchup_window_sec=int(item.get("catchup_window_sec", 6 * 3600)),
            timeout_sec=int(item.get("timeout_sec", 300)),
            retries=int(item.get("retries", 0)),
            notify_on=item.get("notify_on", "always"),
            instruction=item.get("instruction", "") or "",
            chat_key=item.get("chat_key", "") or "",
            created_by=item.get("created_by", "") or "",
            created_at=item.get("created_at", "") or "",
            label=item.get("label", "") or "",
        ))
    meta = {
        "timezone": raw.get("timezone", "Asia/Shanghai"),
        "tick_sec": int(raw.get("tick_sec", 30)),
    }
    return meta, tasks


class TaskRunner:
    """调度执行器。单实例使用，不做跨进程互斥。"""

    def __init__(self, meta: dict, tasks: list[Task], bot=None,
                 state_path: Path | None = None, base_dir: Path | None = None,
                 actions: dict | None = None, dry_run: bool = False,
                 task_paths: list[Path] | None = None):
        self.meta = meta
        self.tasks = tasks
        self.bot = bot
        self.base_dir = Path(base_dir) if base_dir else Path(__file__).parent
        # 热重载用：内置 + 用户任务文件
        self.task_paths = [Path(p) for p in (task_paths or [])] or [
            self.base_dir / "tasks.json", self.base_dir / "tasks_user.json"]
        self.state_path = Path(state_path) if state_path else self.base_dir / "scheduler_state.json"
        self.actions = actions or {}
        self.dry_run = dry_run
        self.tick_sec = max(5, int(meta.get("tick_sec", 30)))
        self._locks: dict[str, asyncio.Lock] = {}
        self._senders: dict[str, Sender] = {}
        self._state: dict = {"tasks": {}}
        self._running = False

    # ── 状态持久化 ────────────────────────────────────────────

    def _load_state(self) -> None:
        if not self.state_path.exists():
            return
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8-sig"))
            if isinstance(data, dict) and isinstance(data.get("tasks"), dict):
                self._state = data
        except Exception as e:
            print(f"[{now()}] [调度] 状态文件损坏，按空状态处理: {e}")

    def _save_state(self) -> None:
        if self.dry_run:
            return
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._state, ensure_ascii=False, indent=2),
                       encoding="utf-8")
        tmp.replace(self.state_path)

    def _st(self, task_id: str) -> dict:
        return self._state.setdefault("tasks", {}).setdefault(task_id, {})

    # ── 发送通道 ──────────────────────────────────────────────

    def _sender(self, task: Task) -> Sender:
        key = (task.send_via or "gateway").strip().lower()
        if key not in self._senders:
            self._senders[key] = build_sender(key, bot=self.bot, cwd=self.base_dir)
        return self._senders[key]

    # ── 启动期补跑 ────────────────────────────────────────────

    def _plan_catchup(self, now_dt: datetime) -> list[Task]:
        """找出需要立刻补跑的任务（仅 catchup=true 且在窗口内）。"""
        due = []
        for t in self.tasks:
            if not t.enabled or not t.catchup:
                continue
            st = self._st(t.id)
            last = st.get("last_fired_at")
            if not last:
                continue
            try:
                last_dt = datetime.fromisoformat(last)
            except ValueError:
                continue
            expected = t.next_run(last_dt)
            if expected > now_dt:
                continue                      # 还没到下次时间，无需补
            gap = (now_dt - expected).total_seconds()
            if gap > t.catchup_window_sec:
                print(f"[{now()}] [调度] {t.id} 漏跑 {int(gap)}s 超出补跑窗口，跳过补跑")
                continue
            print(f"[{now()}] [调度] {t.id} 漏跑，立即补跑（延迟 {int(gap)}s）")
            due.append(t)
        return due

    # ── 主循环 ────────────────────────────────────────────────

    def _init_next_runs(self, now_dt: datetime) -> None:
        for t in self.tasks:
            st = self._st(t.id)
            if not st.get("next_run"):
                st["next_run"] = t.next_run(now_dt).isoformat(sep=" ")
            print(f"[{now()}] [调度] 任务 {t.id} enabled={t.enabled} "
                  f"cron='{t.cron}' next={st['next_run']}")
        self._save_state()

    def print_plan(self, now_dt: datetime | None = None) -> None:
        """dry-run：只打印计划，不执行。"""
        now_dt = now_dt or datetime.now()
        print(f"[{now()}] [调度] dry-run，当前时间 {now_dt.isoformat(sep=' ', timespec='seconds')}")
        for t in self.tasks:
            nxt = t.next_run(now_dt)
            print(f"  - {t.id}: enabled={t.enabled} cron='{t.cron}' "
                  f"下次 {nxt.isoformat(sep=' ', timespec='seconds')} "
                  f"send_via={t.send_via} action={t.action} "
                  f"catchup={t.catchup}({t.catchup_window_sec}s) "
                  f"timeout={t.timeout_sec}s retries={t.retries}")

    # ── 任务表热重载 ──────────────────────────────────────────

    def _task_files(self) -> list[Path]:
        """需要监听的用户任务文件（用户新建/删除任务后无需重启）。

        文件不存在时也纳入监听（用 -1 表示），这样首次创建能被发现。
        """
        return [Path(self.base_dir) / "tasks_user.json"]

    def _check_reload(self) -> None:
        """任务文件有变化则重新加载，新任务立即生效。"""
        files = self._task_files()
        mtimes = {str(p): (p.stat().st_mtime if p.exists() else -1) for p in files}
        if mtimes == self._file_mtimes:
            return
        self._file_mtimes = mtimes
        try:
            from scheduler import load_all_tasks
            meta, tasks = load_all_tasks(self.task_paths)
        except Exception as e:
            print(f"[{now()}] [调度] 热重载失败，沿用旧任务表: {e}")
            return
        old_ids = {t.id for t in self.tasks}
        self.tasks = tasks
        self.meta = meta
        self.tick_sec = max(5, int(meta.get("tick_sec", 30)))
        # 新任务补一个 next_run，避免因状态里没有记录而漏跑第一轮
        now_dt = datetime.now()
        for t in tasks:
            st = self._st(t.id)
            if not st.get("next_run"):
                st["next_run"] = t.next_run(now_dt).isoformat(sep=" ")
        self._save_state()
        new_ids = {t.id for t in tasks} - old_ids
        if new_ids:
            print(f"[{now()}] [调度] 热重载完成，新增任务: {', '.join(sorted(new_ids))}")
        else:
            print(f"[{now()}] [调度] 热重载完成，共 {len(tasks)} 个任务")

    async def start(self) -> None:
        self._running = True
        self._load_state()
        # 文件可能尚不存在（用户还没建过任务），用 -1 占位，
        # 这样首次创建能被 _check_reload 发现，也不会让 start 抛 FileNotFoundError
        self._file_mtimes: dict[str, float] = {
            str(p): (p.stat().st_mtime if p.exists() else -1)
            for p in self._task_files()}
        now_dt = datetime.now()
        self._init_next_runs(now_dt)

        for t in self._plan_catchup(now_dt):
            asyncio.create_task(self._run_task(t))

        while self._running:
            await asyncio.sleep(self.tick_sec)
            if not self._running:
                break
            self._check_reload()
            await self._tick(datetime.now())

    def stop(self) -> None:
        self._running = False

    async def _tick(self, now_dt: datetime) -> None:
        for t in self.tasks:
            if not t.enabled:
                continue
            st = self._st(t.id)
            nxt_raw = st.get("next_run")
            try:
                nxt = datetime.fromisoformat(nxt_raw) if nxt_raw else t.next_run(now_dt)
            except ValueError:
                nxt = t.next_run(now_dt)
            if now_dt < nxt:
                continue
            # 推进时间戳后立即落盘，避免同一分钟重复触发
            st["next_run"] = t.next_run(now_dt).isoformat(sep=" ")
            self._save_state()
            asyncio.create_task(self._run_task(t))

    # ── 单任务执行 ────────────────────────────────────────────

    async def _run_task(self, task: Task) -> None:
        lock = self._locks.setdefault(task.id, asyncio.Lock())
        if lock.locked():
            print(f"[{now()}] [调度] {task.id} 上一轮未结束，跳过本轮（skipped_overlap）")
            st = self._st(task.id)
            st["last_status"] = "skipped_overlap"
            self._save_state()
            return
        async with lock:
            started = time.time()
            st = self._st(task.id)
            st["last_fired_at"] = datetime.now().isoformat(sep=" ", timespec="seconds")
            self._save_state()
            print(f"[{now()}] [调度] ▶ 开始执行 {task.id}（action={task.action}）")

            result, status = "", "ok"
            attempt = 0
            while True:
                attempt += 1
                try:
                    result = await self._invoke(task)
                    status = "ok"
                    break
                except asyncio.TimeoutError:
                    status = "timeout"
                    result = f"执行超时（>{task.timeout_sec}s）"
                except Exception as e:
                    status = "failed"
                    result = f"{type(e).__name__}: {e}"
                print(f"[{now()}] [调度] {task.id} 第 {attempt} 次失败: {result}")
                # 超时不重试：wait_for 杀不掉线程，旧调用仍在执行，
                # 重试会让同一指令并发跑两遍（可能重复发消息/提 MR）。
                if status == "timeout":
                    print(f"[{now()}] [调度] {task.id} 超时，不再重试（避免重叠执行）")
                    break
                if attempt > task.retries:
                    break
                await asyncio.sleep(min(2 ** attempt, 30))

            duration_ms = int((time.time() - started) * 1000)
            st["last_status"] = status
            st["last_duration_ms"] = duration_ms
            st["last_report"] = (result or "")[:1000]
            self._save_state()
            print(f"[{now()}] [调度] ■ {task.id} 结束 status={status} "
                  f"耗时 {duration_ms}ms")

            await self._notify(task, status, result, duration_ms)

    async def _invoke(self, task: Task) -> str:
        # action="agent"：把用户指令交给 codeagent 执行（由 earobot 注册实现）
        kwargs = dict(task.params)
        if task.action == "agent":
            # 把任务表里的 timeout_sec 传给动作：动作内部必须用同一个值，
            # 否则内层等得比外层久，外层先超时→重试→旧线程仍在跑→同一指令执行两次。
            kwargs.update(instruction=task.instruction, chat_key=task.chat_key,
                          task_timeout=task.timeout_sec)
        fn = self.actions.get(task.action)
        if fn is None:
            raise KeyError(f"未注册的动作: {task.action}")
        # 动作是同步阻塞的（可能调 codeagent），放线程池，避免卡住 tick。
        # 真正的超时在 agent_client 内部（能中止调用）；这里的 wait_for 杀不掉
        # 已在线程里跑的阻塞调用，只作兜底报告，故留安全余量避免误报超时。
        return await asyncio.wait_for(
            asyncio.to_thread(fn, **kwargs),
            timeout=task.timeout_sec + 30)

    async def _notify(self, task: Task, status: str, result: str,
                      duration_ms: int) -> None:
        if task.notify_on == "never":
            return
        if task.notify_on == "failure" and status == "ok":
            return
        receiver = task.receiver or {}
        if not receiver.get("id"):
            return

        # 发群只发正文（任务产出本身就是给人看的文案），
        # 任务 id / 状态 / 耗时是运维信息，只有发给个人时才需要。
        is_group = (receiver.get("type") == "group")
        if is_group:
            if status != "ok":
                text = (f"⚠️ 定时任务「{task.label or task.id}」本次未正常完成，"
                        f"详情已另行通知管理员。")
            else:
                text = result or "（本次任务无输出）"
        else:
            icon = "✅" if status == "ok" else "❌"
            head = f"{icon}【定时任务】{task.id} {status}"
            if task.label:
                head += f"（{task.label}）"
            text = f"{head}\n耗时 {duration_ms}ms\n{result or '（无输出）'}"

        try:
            await self._sender(task).send_text(text, receiver)
        except Exception as e:
            print(f"[{now()}] [调度] {task.id} 报告发送失败: {e}")