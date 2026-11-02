"""消息监听（watcher）：按「群 + 发送人 + 关键词」捕获群消息并触发动作。

与定时任务的区别：
  - 定时任务按时间触发；监听按消息触发
  - 监听不需要 @ 机器人（定时任务也不需要，但定时任务根本不经消息）
  - 监听在消息链路的「@ 检查之前」执行，否则未 @ 的消息会被直接丢弃

配置：watchers.json（已 gitignore），一条 watcher 形如：
{
  "id": "ea_release",
  "enabled": true,
  "group_id": "1004912721650671813",
  "from": ["l00619703"],              // 空数组 = 任何人
  "keywords": ["已发布", "EA."],       // 全部命中才算（AND）
  "keywords_any": ["发布"],            // 任一命中即可（OR），与 keywords 二选一
  "regex": "",                        // 正则（优先级最高）
  "cooldown_sec": 300,                // 同一会话内冷却，防重复触发
  "action": "agent",                  // agent = 交给 codeagent；或预注册函数名
  "instruction": "…",                 // action=agent 时必填
  "timeout_sec": 1800,
  "notify": {"type": "group", "id": "1004912721650671813"},
  "created_by": "c00949692",
  "created_at": "2026-11-02 10:00:00",
  "label": "EA 版本发布监听"
}
"""

import json
import re
import time
from datetime import datetime
from pathlib import Path

BASE_DIR = Path(__file__).parent
WATCHERS_PATH = BASE_DIR / "watchers.json"

# 冷却记录：watcher_id → 上次触发时间戳（内存态，重启清零可接受）
_LAST_FIRE: dict[str, float] = {}

# 待确认队列：chat_key → {plan, sender, group_id, notify, ts}
# 创建监听规则同样要先预览确认，避免误配置导致意外动作
_PENDING: dict[str, dict] = {}
PENDING_TTL_SEC = 300


def now() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


# ── 待确认队列 ────────────────────────────────────────────

def stash_pending(chat_key: str, plan: dict, sender: str,
                  group_id: str, notify: dict) -> None:
    _PENDING[chat_key] = {"plan": plan, "sender": sender,
                          "group_id": group_id, "notify": notify,
                          "ts": time.time()}


def has_pending(chat_key: str) -> bool:
    item = _PENDING.get(chat_key)
    if not item:
        return False
    if time.time() - item["ts"] > PENDING_TTL_SEC:
        _PENDING.pop(chat_key, None)
        return False
    return True


def pop_pending(chat_key: str) -> dict | None:
    item = _PENDING.pop(chat_key, None)
    if not item:
        return None
    if time.time() - item["ts"] > PENDING_TTL_SEC:
        return None
    return item


# ── 配置文件读写 ──────────────────────────────────────────

def load_watchers() -> list[dict]:
    if not WATCHERS_PATH.exists():
        return []
    try:
        data = json.loads(WATCHERS_PATH.read_text(encoding="utf-8-sig"))
    except Exception as e:
        print(f"[{now()}] [监听] 读取 {WATCHERS_PATH.name} 失败: {e}")
        return []
    items = data.get("watchers", []) if isinstance(data, dict) else []
    return [w for w in items if isinstance(w, dict) and w.get("id")]


def save_watchers(watchers: list[dict]) -> None:
    tmp = WATCHERS_PATH.with_suffix(".tmp")
    tmp.write_text(
        json.dumps({"watchers": watchers}, ensure_ascii=False, indent=2),
        encoding="utf-8")
    tmp.replace(WATCHERS_PATH)


def list_watchers(owner: str = "") -> list[dict]:
    items = load_watchers()
    return [w for w in items if not owner or w.get("created_by") == owner]


def find_watcher(wid: str, owner: str = "") -> dict | None:
    for w in load_watchers():
        if w.get("id") == wid and (not owner or w.get("created_by") == owner):
            return w
    return None


def add_watcher(w: dict) -> None:
    items = load_watchers()
    items.append(w)
    save_watchers(items)


def remove_watcher(wid: str, owner: str = "") -> bool:
    items = load_watchers()
    before = len(items)
    items = [w for w in items
             if not (w.get("id") == wid and (not owner or w.get("created_by") == owner))]
    if len(items) == before:
        return False
    save_watchers(items)
    return True


def set_enabled(wid: str, owner: str, enabled: bool) -> bool:
    items = load_watchers()
    hit = False
    for w in items:
        if w.get("id") == wid and (not owner or w.get("created_by") == owner):
            w["enabled"] = enabled
            hit = True
    if hit:
        save_watchers(items)
    return hit


# ── 匹配逻辑 ─────────────────────────────────────────────

# 姓名 → 工号缓存（watcher 里 from 可能存的是姓名，消息里只有工号）
_NAME_CACHE: dict[str, set[str]] = {}


def resolve_accounts_by_name(name: str) -> set[str]:
    """用 welink-cli 查姓名对应工号，带进程内缓存。

    查不到返回空集（调用方按不匹配处理）。
    """
    key = (name or "").strip()
    if not key:
        return set()
    if key in _NAME_CACHE:
        return _NAME_CACHE[key]
    accts: set[str] = set()
    try:
        import subprocess
        proc = subprocess.run(
            ["welink-cli", "search", "person", "--text", key, "--page-size", "5"],
            capture_output=True, encoding="utf-8", errors="ignore",
            timeout=20, stdin=subprocess.DEVNULL)
        if proc.returncode == 0:
            data = json.loads(proc.stdout or "{}")
            rows = ((data.get("search_cli_person") or {}).get("data") or [])
            for r in rows:
                if not isinstance(r, dict):
                    continue
                disp = str(r.get("chineseName") or r.get("englishName") or "").strip()
                acct = str(r.get("welinkId") or r.get("employeeNumber") or "").strip()
                # 只接受中文名与查询名完全一致的结果，避免模糊命中误伤
                if acct and disp == key:
                    accts.add(acct)
    except Exception as e:
        print(f"[{now()}] [监听] 姓名查询失败 {key}: {e}")
    _NAME_CACHE[key] = accts
    return accts


def _sender_hit(sender: str, senders: list[str]) -> bool:
    """判断发送人是否命中规则里的 from 列表。

    from 里可能是工号，也可能是姓名（用户只说「李钒生」时）。
    工号直接比；姓名则查 WeLink 拿到工号再比。
    """
    if not senders:
        return True
    if sender in senders:
        return True
    for item in senders:
        if not item:
            continue
        # 形如账号（字母开头 + 数字）说明用户已给工号，直接比过就够了
        if re.match(r"^[a-zA-Z](?:wx\d+|\d{8})$", item):
            continue
        if sender in resolve_accounts_by_name(item):
            return True
    return False


def match(watcher: dict, group_id: str, sender: str, text: str) -> tuple[bool, str]:
    """判断该消息是否命中 watcher。返回 (是否命中, 命中原因)。"""
    if not watcher.get("enabled", True):
        return False, ""
    if watcher.get("group_id") and watcher["group_id"] != group_id:
        return False, "群不匹配"
    senders = watcher.get("from") or []
    if senders and not _sender_hit(sender, senders):
        return False, "发送人不匹配"

    body = text or ""
    rx = (watcher.get("regex") or "").strip()
    if rx:
        try:
            m = re.search(rx, body)
        except re.error as e:
            print(f"[{now()}] [监听] {watcher['id']} 正则非法: {e}")
            return False, "正则非法"
        return (True, f"regex={m.group(0)[:40]}") if m else (False, "正则未命中")

    kws_all = [k for k in (watcher.get("keywords") or []) if k]
    if kws_all:
        if all(k in body for k in kws_all):
            return True, f"keywords={kws_all}"
        return False, "关键词未全命中"

    kws_any = [k for k in (watcher.get("keywords_any") or []) if k]
    if kws_any:
        hit = [k for k in kws_any if k in body]
        return (True, f"keywords_any={hit}") if hit else (False, "关键词未命中")

    return False, "未配置匹配条件"


def cooldown_ok(watcher: dict) -> bool:
    """同一 watcher 的冷却检查。防止同一条消息被重复推送，或短时间刷屏。"""
    cd = int(watcher.get("cooldown_sec", 0) or 0)
    if cd <= 0:
        return True
    last = _LAST_FIRE.get(watcher["id"], 0)
    if time.time() - last < cd:
        return False
    _LAST_FIRE[watcher["id"]] = time.time()
    return True


def reset_cooldown(wid: str = "") -> None:
    if wid:
        _LAST_FIRE.pop(wid, None)
    else:
        _LAST_FIRE.clear()


# ── 指令拼装 ─────────────────────────────────────────────

def build_instruction(watcher: dict, sender: str, text: str) -> str:
    """把触发上下文注入指令，让 codeagent 知道「谁在什么群里说了什么」。"""
    base = watcher.get("instruction", "").strip()
    ctx = (
        f"触发来源：WeLink 群 {watcher.get('group_id', '')}，"
        f"发送人 {sender}，消息内容：\n{text.strip()[:500]}\n\n"
    )
    return ctx + base


# ── 管理命令辅助 ─────────────────────────────────────────

def format_watcher_list(owner: str = "") -> str:
    items = list_watchers(owner)
    if not items:
        return ("🤖【EA_bot·监听】你还没有配置监听规则。\n"
                "用法：/监听 当李钒生说「EA.XX已发布」时，拉取 3.X_EA_PATCH 并记录 changelog")
    lines = [f"🤖【EA_bot·监听】共 {len(items)} 条："]
    for w in items:
        state = "启用" if w.get("enabled", True) else "已暂停"
        cond = (w.get("regex") or
                "/".join(w.get("keywords") or w.get("keywords_any") or []) or "-")
        lines.append(f"\n▸ `{w['id']}`  {w.get('label') or '监听规则'}")
        lines.append(f"   {state} | 条件=`{cond}` | 群={w.get('group_id') or '全部'}")
        lines.append(f"   冷却 {w.get('cooldown_sec', 0)}s")
    lines.append("\n详情：/监听详情 <id>")
    return "\n".join(lines)


def format_watcher_detail(wid: str, owner: str = "") -> str:
    w = find_watcher(wid, owner)
    if not w:
        return f"未找到监听规则 `{wid}`（或不属于你）"
    lines = [
        f"🤖【EA_bot·监听】{w.get('label') or wid}",
        f"状态：{'启用' if w.get('enabled', True) else '已暂停'}",
        f"群：{w.get('group_id') or '（全部群）'}",
        f"发送人：{', '.join(w.get('from') or []) or '（任何人）'}",
        f"正则：{w.get('regex') or '-'}",
        f"关键词(全部)：{w.get('keywords') or '-'}",
        f"关键词(任一)：{w.get('keywords_any') or '-'}",
        f"冷却：{w.get('cooldown_sec', 0)} 秒",
        f"动作：{w.get('action')}",
    ]
    if w.get("instruction"):
        lines.append(f"指令：{w['instruction'][:200]}")
    nxt = w.get("notify") or {}
    lines.append(f"结果发送：{nxt.get('type', '-')}={nxt.get('id', '-')}")
    return "\n".join(lines)


# ── 自然语言 → 监听规则（复用 schedule_user 的 codeagent 解析思路） ──

_PARSE_PROMPT = """你是消息监听规则解析器。把用户的话转成监听规则，只输出 JSON。

用户原话：{text}
已知群 ID：{group_id}
当前时间：{now}

输出格式（严格 JSON，不要解释）：
{{
  "ok": true,
  "label": "不超过 20 字的规则标题",
  "from": ["工号1", "工号2"],
  "keywords": ["全部都要包含的词"],
  "keywords_any": [],
  "regex": "",
  "instruction": "命中后要 codeagent 执行的可独立完成的指令",
  "confidence": 0.0 到 1.0,
  "ambiguity": ""
}}

判定规则：
- 用户指定了发送人时，把其工号放进 from；只给姓名则把姓名写进 from 并在 ambiguity 提示需要工号
- 优先用 keywords（全部命中）表达精确条件；条件宽泛时用 keywords_any
- **keywords 必须逐个能在用户原话中字面找到**，不要加标点、不要补全成用户没说过的词
  （例：用户说「EA.XX已发布」→ 取 "EA" 和 "已发布"，不要取 "EA." 或 "EA.XX"）
- regex 仅在用户明确要求正则时使用
- instruction 要写清：拿到什么、做什么、产出什么、写到哪
- 不要写「发送」相关动作，结果由系统发送

只输出 JSON。"""


def parse_watcher(text: str, group_id: str) -> dict:
    """调 codeagent 把自然语言解析成监听规则。"""
    import earobot
    prompt = _PARSE_PROMPT.format(
        text=text.strip(), group_id=group_id or "（私聊）",
        now=datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
    try:
        out = earobot.run_cmd([earobot.CODEAGENT, "-p", prompt], timeout=120)
    except Exception as e:
        return {"ok": False, "ambiguity": f"解析调用失败: {e}"}
    reply = earobot.extract_final_reply(out) or out
    m = re.search(r"\{[\s\S]*\}", reply)
    if not m:
        return {"ok": False, "ambiguity": "模型未返回有效 JSON"}
    try:
        data = json.loads(m.group(0))
    except json.JSONDecodeError as e:
        return {"ok": False, "ambiguity": f"JSON 解析失败: {e}"}

    if not data.get("ok"):
        return {"ok": False, "ambiguity": data.get("ambiguity") or "无法理解触发条件"}

    kws = [k for k in (data.get("keywords") or []) if k]
    kws_any = [k for k in (data.get("keywords_any") or []) if k]
    rx = (data.get("regex") or "").strip()

    # 兜底：模型可能给出用户没说过的词（如把「EA.XX已发布」写成 "EA."），
    # 那样在实际消息里永远匹配不上。只保留原话中字面出现的。
    src = text or ""
    dropped = [k for k in (kws + kws_any) if k not in src]
    if dropped:
        print(f"[{now()}] [监听] 丢弃原话中不存在的关键词: {dropped}")
    kws = [k for k in kws if k in src]
    kws_any = [k for k in kws_any if k in src]

    if not (kws or kws_any or rx):
        return {"ok": False,
                "ambiguity": "没能从你的描述里提取出可匹配的关键词，"
                             "请把要匹配的原话加上引号，例如「EA.30已发布」"}
    if rx:
        try:
            re.compile(rx)
        except re.error as e:
            return {"ok": False, "ambiguity": f"生成的正则非法: {e}"}
    if not (data.get("instruction") or "").strip():
        return {"ok": False, "ambiguity": "生成的指令为空"}
    if float(data.get("confidence", 0) or 0) < 0.6:
        return {"ok": False, "ambiguity": data.get("ambiguity") or "置信度不足"}

    return {
        "ok": True,
        "label": str(data.get("label", ""))[:20] or "监听规则",
        "from": [str(x) for x in (data.get("from") or [])],
        "keywords": kws,
        "keywords_any": kws_any,
        "regex": rx,
        "instruction": data["instruction"].strip(),
        "confidence": float(data.get("confidence", 0) or 0),
        "ambiguity": "",
    }


# ── 预览确认 ──────────────────────────────────────────────

def format_preview(plan: dict, group_id: str) -> str:
    froms = ", ".join(plan.get("from") or []) or "任何人"
    if plan.get("regex"):
        cond = f"正则 `{plan['regex']}`"
    elif plan.get("keywords"):
        cond = "且包含 " + " / ".join(f"「{k}」" for k in plan["keywords"])
    else:
        cond = "或包含 " + " / ".join(f"「{k}」" for k in plan.get("keywords_any") or [])
    return (
        "🤖【EA_bot·监听】请确认下面的规则：\n\n"
        f"📌 标题：{plan['label']}\n"
        f"👀 监听群：{group_id or '（未指定）'}\n"
        f"👤 发送人：{froms}\n"
        f"🔍 条件：{cond}\n"
        f"⚙️ 命中后执行：{plan['instruction']}\n\n"
        "回复「是」创建，回复「否」取消。（5 分钟内有效）"
    )


def build_watcher(plan: dict, group_id: str, owner: str,
                  notify: dict) -> dict:
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    import uuid
    wid = f"watch_{owner}_{ts}_{uuid.uuid4().hex[:4]}"
    return {
        "id": wid,
        "enabled": True,
        "group_id": group_id,
        "from": plan.get("from") or [],
        "keywords": plan.get("keywords") or [],
        "keywords_any": plan.get("keywords_any") or [],
        "regex": plan.get("regex") or "",
        "cooldown_sec": 300,
        "action": "agent",
        "instruction": plan["instruction"],
        "label": plan["label"],
        "timeout_sec": 1800,
        "notify": notify,
        "created_by": owner,
        "created_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    }