"""用户自建定时任务：自然语言 → cron/指令，预览确认，增删改查。

设计要点：
  - 解析交给 codeagent（做法 A），输出严格 JSON；解析失败或低置信度一律不建
  - 创建前必须回显预览，用户回复「是」才落盘（防 cron 理解错误造成严重后果）
  - 任务写入 tasks_user.json（已 gitignore），与内置 tasks.json 合并加载
  - 权限：私聊任何人都能建，但只能发给自己；群聊仅白名单（schedule_allowed）
  - 定时动作禁止给第三方发消息（在 action_agent 的 prompt 里硬性约束）
"""

import json
import re
import time
import uuid
from datetime import datetime
from pathlib import Path

from eabot.paths import DATA_FILE_DEFAULTS

BASE_DIR = Path(__file__).resolve().parent.parent

# 回复前缀里的机器人显示名：由入口装配点注入（热加载的 bot_display_name），未注入时用默认品牌名
_BOT_NAME_GETTER = None
_DEFAULT_BOT_NAME = "服务经理Bot"


def set_bot_display_name_getter(getter) -> None:
    """装配点注入：getter() 返回当前机器人显示名。"""
    global _BOT_NAME_GETTER
    _BOT_NAME_GETTER = getter


def _bn() -> str:
    try:
        return (_BOT_NAME_GETTER() if _BOT_NAME_GETTER else "") or _DEFAULT_BOT_NAME
    except Exception:
        return _DEFAULT_BOT_NAME


def _load_tasks_user_path() -> Path:
    """用户定时任务文件路径（阶段三 3.7 外置：config data_files.tasks_user）。"""
    default = DATA_FILE_DEFAULTS["tasks_user"]
    try:
        from eabot.config import ConfigLoader
        rel = str(ConfigLoader(BASE_DIR).load().get(
            "data_files", {}).get("tasks_user", default))
    except Exception:
        rel = default
    p = Path(rel)
    return p if p.is_absolute() else BASE_DIR / p


TASKS_USER_PATH = _load_tasks_user_path()

# 待确认队列：chat_key → 已解析待确认的任务（内存态，超时丢弃）
_PENDING: dict[str, dict] = {}

# 待确认 TTL（阶段三 3.3 统一 pending_ttl_sec；与 watcher 共用同一配置）


def _load_pending_ttl() -> int:
    try:
        from eabot.config import ConfigLoader
        return int(ConfigLoader(
            Path(__file__).resolve().parent.parent).load().get("pending_ttl_sec", 300))
    except Exception:
        return 300


PENDING_TTL_SEC = _load_pending_ttl()


def now() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


# ── 任务文件读写 ──────────────────────────────────────────

def _load_user_file() -> dict:
    if not TASKS_USER_PATH.exists():
        return {"timezone": "Asia/Shanghai", "tick_sec": 30, "tasks": []}
    try:
        data = json.loads(TASKS_USER_PATH.read_text(encoding="utf-8-sig"))
        if not isinstance(data, dict):
            raise ValueError("任务文件不是 JSON 对象")
        data.setdefault("tasks", [])
        return data
    except Exception as e:
        print(f"[{now()}] [定时] 读取 {TASKS_USER_PATH.name} 失败: {e}")
        return {"timezone": "Asia/Shanghai", "tick_sec": 30, "tasks": []}


def _save_user_file(data: dict) -> None:
    tmp = TASKS_USER_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(TASKS_USER_PATH)


def list_user_tasks(owner: str) -> list[dict]:
    """列出某人的定时任务。"""
    data = _load_user_file()
    return [t for t in data.get("tasks", []) if t.get("created_by") == owner]


def find_task(task_id: str, owner: str) -> dict | None:
    for t in _load_user_file().get("tasks", []):
        if t.get("id") == task_id and t.get("created_by") == owner:
            return t
    return None


def remove_task(task_id: str, owner: str) -> bool:
    data = _load_user_file()
    before = len(data["tasks"])
    data["tasks"] = [t for t in data["tasks"]
                     if not (t.get("id") == task_id and t.get("created_by") == owner)]
    if len(data["tasks"]) == before:
        return False
    _save_user_file(data)
    return True


def set_enabled(task_id: str, owner: str, enabled: bool) -> bool:
    data = _load_user_file()
    hit = False
    for t in data["tasks"]:
        if t.get("id") == task_id and t.get("created_by") == owner:
            t["enabled"] = enabled
            hit = True
    if hit:
        _save_user_file(data)
    return hit


def add_task(task: dict) -> None:
    data = _load_user_file()
    data["tasks"].append(task)
    _save_user_file(data)


def next_run_of(cron: str, base: datetime | None = None) -> str:
    try:
        from croniter import croniter
        nxt = croniter(cron, base or datetime.now()).get_next(datetime)
        return nxt.strftime("%Y-%m-%d %H:%M")
    except Exception:
        return "（cron 无法计算）"


# ── 自然语言 → cron/指令（做法 A：交给 codeagent） ─────────
# prompt 外置（阶段二）：prompts/schedule-parse.md；修改场景规则在
# _shared/schedule-base-rules.md。文件缺失时回退内置副本。

_PARSE_PROMPT = None
_BASE_RULES = None


def _load_parse_prompt() -> str:
    global _PARSE_PROMPT
    if _PARSE_PROMPT is None:
        try:
            from eabot.prompts import PromptStore
            from pathlib import Path as _P
            _PARSE_PROMPT = PromptStore(_P(__file__).parent).raw("schedule-parse")
        except Exception:
            _PARSE_PROMPT = (
                "你是定时任务解析器。把用户的话转成定时任务配置，只输出 JSON。\n\n"
                "当前时间：{now}\n用户原话：{text}\n{base_block}\n"
                "只输出 JSON。")
    return _PARSE_PROMPT


def _load_base_rules() -> str:
    global _BASE_RULES
    if _BASE_RULES is None:
        try:
            from eabot.prompts import PromptStore
            from pathlib import Path as _P
            _BASE_RULES = PromptStore(_P(__file__).parent).shared("schedule-base-rules")
        except Exception:
            _BASE_RULES = ""
    return _BASE_RULES


def _base_block(plan: dict | None) -> str:
    """修改场景下把原任务信息注入 prompt。"""
    if not plan:
        return ""
    return ("原任务（供沿用，非修改对象之外不要动）：\n"
            f"  label: {plan.get('label', '')}\n"
            f"  cron: {plan.get('cron', '')}\n"
            f"  instruction: {plan.get('instruction', '')}\n")


def parse_schedule(text: str, base: dict | None = None) -> dict:
    """调 codeagent 把自然语言解析成定时任务配置。返回 dict（可能 ok=false）。

    base 非空表示这是"修改"场景：未提及的字段沿用 base。解析失败时
    由调用方决定是否把 base 放回待确认，本函数不改状态。
    """
    from eabot.agent_io import extract_final_reply, run_cmd
    from eabot.config import ConfigLoader
    try:
        codeagent = str(ConfigLoader(BASE_DIR).load().get("codeagent") or "")
    except Exception:
        codeagent = ""
    prompt = _load_parse_prompt().format(
        now=datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        text=text.strip(),
        base_block=_base_block(base),
        base_rules=_load_base_rules() if base else "")
    try:
        # 保留 -p：单轮、严格 JSON。--no-session-persistence 避免污染会话目录
        out = run_cmd([codeagent, "-p", "--no-session-persistence", prompt],
                      timeout=120)
    except Exception as e:
        return {"ok": False, "ambiguity": f"解析调用失败: {e}"}
    reply = extract_final_reply(out) or out
    m = re.search(r"\{[\s\S]*\}", reply)
    if not m:
        return {"ok": False, "ambiguity": "模型未返回有效 JSON"}
    try:
        data = json.loads(m.group(0))
    except json.JSONDecodeError as e:
        return {"ok": False, "ambiguity": f"JSON 解析失败: {e}"}

    if not data.get("ok"):
        return {"ok": False, "ambiguity": data.get("ambiguity") or "无法理解时间"}

    cron = str(data.get("cron", "")).strip()
    instruction = str(data.get("instruction", "")).strip()
    try:
        from croniter import croniter
        if not croniter.is_valid(cron):
            return {"ok": False, "ambiguity": f"生成的 cron 非法: {cron}"}
    except Exception as e:
        return {"ok": False, "ambiguity": f"croniter 不可用: {e}"}
    if not instruction:
        return {"ok": False, "ambiguity": "生成的指令为空"}
    if float(data.get("confidence", 0) or 0) < 0.6:
        return {"ok": False,
                "ambiguity": data.get("ambiguity") or "置信度不足，请说得更明确些"}

    return {"ok": True, "label": str(data.get("label", ""))[:20] or "定时任务",
            "cron": cron, "instruction": instruction,
            "confidence": float(data.get("confidence", 0) or 0),
            "ambiguity": ""}


# ── 预览确认 ──────────────────────────────────────────────

def stash_pending(chat_key: str, plan: dict, sender: str, receiver: dict) -> None:
    _PENDING[chat_key] = {"plan": plan, "sender": sender,
                          "receiver": receiver, "ts": time.time()}


def pop_pending(chat_key: str, sender: str = "") -> dict | None:
    """取出待确认任务。

    sender 非空时必须与发起人一致才允许取走：确认/修改/取消只认同
    发起这条命令的人，别人在群里回「是」不作数（也不会清掉待确认）。
    """
    item = _PENDING.get(chat_key)
    if not item:
        return None
    if time.time() - item["ts"] > PENDING_TTL_SEC:
        _PENDING.pop(chat_key, None)
        return None
    if sender and item.get("sender") and item["sender"] != sender:
        return None
    return _PENDING.pop(chat_key, None)


def pending_owner(chat_key: str) -> str:
    """当前待确认任务的发起人；没有或已失效返回空串。"""
    item = _PENDING.get(chat_key)
    if not item or time.time() - item["ts"] > PENDING_TTL_SEC:
        return ""
    return item.get("sender", "")


def has_pending(chat_key: str) -> bool:
    item = _PENDING.get(chat_key)
    if not item:
        return False
    if time.time() - item["ts"] > PENDING_TTL_SEC:
        _PENDING.pop(chat_key, None)
        return False
    return True


def format_preview(plan: dict, receiver: dict) -> str:
    rtype = receiver.get("type")
    target = "私聊你" if rtype == "private" else f"本群（{receiver.get('id')}）"
    return (
        f"🤖【{_bn()}·定时】请确认下面的任务：\n\n"
        f"📌 标题：{plan['label']}\n"
        f"⏰ 时间：{next_run_of(plan['cron'])} 起，cron=`{plan['cron']}`\n"
        f"📝 指令：{plan['instruction']}\n"
        f"📮 结果发送：{target}\n\n"
        "回复「是」创建，「否」取消，「修改 <新描述>」调整"
        "（只改时间或只改内容都可以，未提到的部分沿用原配置，5 分钟内有效）"
    )


def build_task(plan: dict, sender: str, receiver: dict) -> dict:
    """确认后生成落盘用的任务对象。ID 带随机后缀，避免同秒创建撞号。"""
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    suffix = uuid.uuid4().hex[:4]
    task_id = f"user_{sender}_{ts}_{suffix}"
    # 走 bot 自身的 WS 通路（分身身份），与群答疑同一条链路。
    # welink-cli 是另一个人账号凭证，坏了会让任务照跑但发不出去。
    send_via = "bot"
    return {
        "id": task_id,
        "enabled": True,
        "cron": plan["cron"],
        "action": "agent",
        "instruction": plan["instruction"],
        "chat_key": "",              # 独立会话，不带群答疑上下文
        "label": plan["label"],
        "send_via": send_via,
        "receiver": receiver,
        "params": {},
        "catchup": True,
        "catchup_window_sec": 3600,
        "timeout_sec": 600,
        "retries": 1,
        "notify_on": "always",
        "created_by": sender,
        "created_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    }


# ── 管理命令 ──────────────────────────────────────────────

def format_task_list(owner: str) -> str:
    tasks = list_user_tasks(owner)
    if not tasks:
        return (f"🤖【{_bn()}·定时】你还没有定时任务。\n"
                "用法：@我 每天9点帮我看下 xxx")
    lines = [f"🤖【{_bn()}·定时】你共有 {len(tasks)} 个任务："]
    for t in tasks:
        state = "启用" if t.get("enabled") else "已暂停"
        nxt = next_run_of(t["cron"]) if t.get("enabled") else "-"
        lines.append(f"\n▸ `{t['id']}`  {t.get('label') or '定时任务'}")
        lines.append(f"   {state} | cron=`{t['cron']}` | 下次 {nxt}")
    lines.append("\n详情：/定时详情 <id>")
    return "\n".join(lines)


def format_task_detail(owner: str, task_id: str) -> str:
    task = find_task(task_id, owner)
    if not task:
        return f"未找到任务 `{task_id}`（或不属于你）"
    st = _load_state().get("tasks", {}).get(task_id, {})
    lines = [
        f"🤖【{_bn()}·定时】{task.get('label') or task_id}",
        f"状态：{'启用' if task.get('enabled') else '已暂停'}",
        f"cron：`{task['cron']}`",
        f"指令：{task.get('instruction', '')}",
        f"下次执行：{next_run_of(task['cron']) if task.get('enabled') else '-'}",
    ]
    if st.get("last_fired_at"):
        lines.append(f"上次执行：{st['last_fired_at']}（{st.get('last_status', '?')}）")
    if st.get("last_report"):
        lines.append(f"上次结果：{st['last_report'][:300]}")
    return "\n".join(lines)


def _load_state() -> dict:
    p = BASE_DIR / DATA_FILE_DEFAULTS["scheduler_state"]
    if not p.exists():
        return {}
    try:
        return json.loads(p.read_text(encoding="utf-8-sig"))
    except Exception:
        return {}