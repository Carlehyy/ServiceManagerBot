"""调度器验收脚本（不联网、不发消息）。

覆盖：
  1. tasks.json 加载 + cron 校验
  2. dry-run 计划输出
  3. 补跑判定（窗口内补 / 窗口外跳过）
  4. 防重叠（同任务并发只跑一次）
  5. 失败重试 + 状态落盘
  6. 通知只在配置的时机触发
用法：python verify_scheduler.py
"""

import asyncio
import json
import sys
import tempfile
from datetime import datetime, timedelta
from pathlib import Path

BASE = Path(__file__).parent
sys.path.insert(0, str(BASE))

from scheduler import TaskRunner, load_tasks  # noqa: E402
from sender import Sender, build_sender  # noqa: E402

PASS, FAIL = [], []


def check(name: str, ok: bool, detail: str = "") -> None:
    (PASS if ok else FAIL).append(name)
    print(f"  {'✅' if ok else '❌'} {name}" + (f" — {detail}" if detail else ""))


class FakeSender(Sender):
    """记录发送内容，不真的发。"""
    name = "fake"

    def __init__(self):
        self.sent: list[tuple[str, dict]] = []

    async def send_text(self, text, receiver) -> bool:
        self.sent.append((text, receiver))
        return True


def make_runner(tmp: Path, tasks_spec: list[dict], actions: dict,
                bot=None, dry_run: bool = False) -> tuple[TaskRunner, FakeSender]:
    tmp.mkdir(parents=True, exist_ok=True)
    meta = {"timezone": "Asia/Shanghai", "tick_sec": 5}
    p = tmp / "tasks.json"
    p.write_text(json.dumps({"timezone": "Asia/Shanghai", "tick_sec": 5,
                             "tasks": tasks_spec}, ensure_ascii=False),
                 encoding="utf-8")
    meta, tasks = load_tasks(p)
    r = TaskRunner(meta, tasks, bot=bot, state_path=tmp / "state.json",
                   base_dir=tmp, actions=actions, dry_run=dry_run)
    fake = FakeSender()
    # 任务未写 send_via 时默认走 bot 通道；两条通道都指向同一个假发送器，
    # 这样用例只验证"发没发"，不被默认值变更干扰。
    r._senders["gateway"] = fake
    r._senders["bot"] = fake
    return r, fake


async def case_load(tmp: Path) -> None:
    print("\n[1] 任务表加载与校验")
    ok_spec = [{"id": "a", "cron": "5 0 * * *", "action": "noop"}]
    r, _ = make_runner(tmp / "t1", ok_spec, {"noop": lambda: "ok"})
    check("合法任务表可加载", len(r.tasks) == 1)

    bad_dir = tmp / "t1bad"
    bad_dir.mkdir(parents=True, exist_ok=True)
    (bad_dir / "tasks.json").write_text(json.dumps({
        "tasks": [{"id": "b", "cron": "not a cron", "action": "noop"}]
    }), encoding="utf-8")
    try:
        load_tasks(bad_dir / "tasks.json")
        check("非法 cron 被拒绝", False)
    except ValueError as e:
        check("非法 cron 被拒绝", "cron" in str(e))


async def case_dryrun(tmp: Path) -> None:
    print("\n[2] dry-run 计划输出与 cron 计算")
    r, _ = make_runner(tmp / "t2", [
        {"id": "faq_merge", "cron": "5 0 * * *", "action": "noop"},
        {"id": "duty", "cron": "0 9 * * *", "action": "noop"},
    ], {"noop": lambda: "ok"}, dry_run=True)
    base = datetime(2026, 10, 29, 15, 30)
    from croniter import croniter
    exp_faq = croniter("5 0 * * *", base).get_next(datetime)
    exp_duty = croniter("0 9 * * *", base).get_next(datetime)
    check("faq_merge 下次触发 = 次日 00:05",
          r.tasks[0].next_run(base) == exp_faq, str(r.tasks[0].next_run(base)))
    check("duty 下次触发 = 次日 09:00",
          r.tasks[1].next_run(base) == exp_duty, str(r.tasks[1].next_run(base)))
    check("dry-run 不写状态文件", not (tmp / "t2" / "state.json").exists())


async def case_catchup(tmp: Path) -> None:
    print("\n[3] 补跑判定")
    spec = [{"id": "c", "cron": "5 0 * * *", "action": "noop",
             "catchup": True, "catchup_window_sec": 6 * 3600}]
    r, _ = make_runner(tmp / "t3", spec, {"noop": lambda: "ok"})
    r._load_state()
    now_dt = datetime(2026, 10, 29, 3, 0)
    # 上次触发时间 3 小时前 → 已错过 00:05，但在 6h 窗口内
    r._state["tasks"]["c"] = {"last_fired_at": (now_dt - timedelta(hours=3))
                              .isoformat(sep=" ", timespec="seconds")}
    due = r._plan_catchup(now_dt)
    check("窗口内漏跑 → 补跑", len(due) == 1)

    r._state["tasks"]["c"] = {"last_fired_at": (now_dt - timedelta(hours=30))
                              .isoformat(sep=" ", timespec="seconds")}
    due = r._plan_catchup(now_dt)
    check("窗口外漏跑 → 跳过", len(due) == 0)

    spec2 = [{"id": "d", "cron": "5 0 * * *", "action": "noop", "catchup": False}]
    r2, _ = make_runner(tmp / "t3b", spec2, {"noop": lambda: "ok"})
    r2._load_state()
    r2._state["tasks"]["d"] = {"last_fired_at": (now_dt - timedelta(hours=3))
                               .isoformat(sep=" ", timespec="seconds")}
    check("catchup=false → 不补跑", len(r2._plan_catchup(now_dt)) == 0)


async def case_overlap(tmp: Path) -> None:
    print("\n[4] 防重叠")
    started = asyncio.Event()
    release = asyncio.Event()

    def slow() -> str:
        started.set()
        return "done"

    r, fake = make_runner(tmp / "t4", [
        {"id": "x", "cron": "*/1 * * * *", "action": "slow",
         "timeout_sec": 30, "notify_on": "always",
         "receiver": {"type": "private", "id": "u1"}}
    ], {"slow": slow})

    # 手动占住锁模拟"上一轮未结束"
    lock = r._locks.setdefault("x", asyncio.Lock())
    await lock.acquire()
    await r._run_task(r.tasks[0])
    lock.release()
    st = r._state["tasks"]["x"]
    check("上一轮未结束 → skipped_overlap",
          st.get("last_status") == "skipped_overlap", str(st.get("last_status")))
    check("skipped_overlap 不发通知", len(fake.sent) == 0)


async def case_retry(tmp: Path) -> None:
    print("\n[5] 失败重试与状态落盘")
    calls = {"n": 0}

    def flaky() -> str:
        calls["n"] += 1
        if calls["n"] < 3:
            raise RuntimeError(f"boom{calls['n']}")
        return "finally ok"

    r, fake = make_runner(tmp / "t5", [
        {"id": "y", "cron": "*/1 * * * *", "action": "flaky",
         "retries": 2, "timeout_sec": 10, "notify_on": "always",
         "receiver": {"type": "private", "id": "u1"}}
    ], {"flaky": flaky})
    await r._run_task(r.tasks[0])
    st = r._state["tasks"]["y"]
    check("重试直到成功（共 3 次）", calls["n"] == 3, f"calls={calls['n']}")
    check("状态记为 ok", st.get("last_status") == "ok")
    check("成功也通知（notify_on=always）", len(fake.sent) == 1)
    check("状态文件已落盘", (tmp / "t5" / "state.json").exists())

    print("\n[5b] 重试耗尽 → failed + 通知")
    always_fail = {"n": 0}

    def bad() -> str:
        always_fail["n"] += 1
        raise ValueError("always bad")

    r2, fake2 = make_runner(tmp / "t5b", [
        {"id": "z", "cron": "*/1 * * * *", "action": "bad",
         "retries": 1, "timeout_sec": 10, "notify_on": "failure",
         "receiver": {"type": "private", "id": "u1"}}
    ], {"bad": bad})
    await r2._run_task(r2.tasks[0])
    st2 = r2._state["tasks"]["z"]
    check("重试次数 = retries+1", always_fail["n"] == 2, f"calls={always_fail['n']}")
    check("状态记为 failed", st2.get("last_status") == "failed")
    check("失败通知已发出", len(fake2.sent) == 1)


async def case_notify_policy(tmp: Path) -> None:
    print("\n[6] 通知策略")
    r, fake = make_runner(tmp / "t6", [
        {"id": "n1", "cron": "*/1 * * * *", "action": "noop",
         "notify_on": "never", "receiver": {"type": "private", "id": "u1"}}
    ], {"noop": lambda: "ok"})
    await r._run_task(r.tasks[0])
    check("notify_on=never → 不发通知", len(fake.sent) == 0)

    r2, fake2 = make_runner(tmp / "t6b", [
        {"id": "n2", "cron": "*/1 * * * *", "action": "noop",
         "notify_on": "failure", "receiver": {"type": "private", "id": "u1"}}
    ], {"noop": lambda: "ok"})
    await r2._run_task(r2.tasks[0])
    check("notify_on=failure 且成功 → 不发通知", len(fake2.sent) == 0)


async def case_sender() -> None:
    print("\n[7] 发送通道构造")
    try:
        s = build_sender("gateway", bot=object())
        check("gateway → GatewaySender", s.name == "gateway")
    except Exception as e:
        check("gateway → GatewaySender", False, str(e))
    try:
        s = build_sender("welink-cli", bot=object())
        check("welink-cli 已禁用 → 回落 BotSender", s.name == "bot")
    except Exception as e:
        check("welink-cli 已禁用 → 回落 BotSender", False, str(e))
    try:
        build_sender("unknown-thing")
        check("未知通道被拒绝", False)
    except ValueError:
        check("未知通道被拒绝", True)


async def main() -> int:
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        await case_load(tmp)
        await case_dryrun(tmp)
        await case_catchup(tmp)
        await case_overlap(tmp)
        await case_retry(tmp)
        await case_notify_policy(tmp)
        await case_sender()

    print(f"\n{'=' * 50}")
    print(f"通过 {len(PASS)} / 失败 {len(FAIL)}")
    if FAIL:
        print("失败项：")
        for f in FAIL:
            print(f"  - {f}")
        return 1
    print("全部通过 ✅")
    return 0


if __name__ == "__main__":
    asyncio.run(main())