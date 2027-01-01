"""消息监听（watcher）：按「群 + 发送人 + 关键词」捕获群消息并触发动作。

与定时任务的区别：
  - 定时任务按时间触发；监听按消息触发
  - 监听不需要 @ 机器人（定时任务也不需要，但定时任务根本不经消息）
  - 监听在消息链路的「@ 检查之前」执行，否则未 @ 的消息会被直接丢弃

配置：watchers.json（已 gitignore），一条 watcher 形如（示例为 WeITSM 语义，
新规则默认值来自 config 的 watcher_default_*，落盘后为规则快照）：
{
  "id": "watch_h00914276_20261110_120000_ab12",
  "enabled": true,
  "group_id": "490481024",
  "from": [],                          // 空数组 = 任何人；须为完整工号
  "keywords": ["提单"],                 // 全部命中才算（AND）
  "keywords_any": [],                  // 任一命中即可（OR），与 keywords 二选一
  "regex": "",                         // 正则（优先级最高）
  "cooldown_sec": 300,                 // 同一会话内冷却，防重复触发
  "action": "agent",                   // agent = 交给 codeagent
  "instruction": "记录到 FAQ_pending",  // action=agent 时必填
  "timeout_sec": 1800,
  "notify": {"type": "group", "id": "490481024"},   // 结果发送目标
  "created_by": "h00914276",
  "created_at": "2026-11-10 12:00:00",
  "label": "提单问题记录"
}
"""

import json
import re
import time
from datetime import datetime
from pathlib import Path

from eabot.live_config import display_bot_name
from eabot.paths import DATA_FILE_DEFAULTS

BASE_DIR = Path(__file__).resolve().parent.parent


def _load_watchers_path() -> Path:
    """监听规则文件路径（阶段三 3.7 外置：config data_files.watchers）。"""
    default = DATA_FILE_DEFAULTS["watchers"]
    try:
        from eabot.config import ConfigLoader
        rel = str(ConfigLoader(BASE_DIR).load().get(
            "data_files", {}).get("watchers", default))
    except Exception:
        rel = default
    p = Path(rel)
    return p if p.is_absolute() else BASE_DIR / p


WATCHERS_PATH = _load_watchers_path()

# 冷却记录：watcher_id → 上次触发时间戳（内存态，重启清零可接受）
_LAST_FIRE: dict[str, float] = {}

# 待确认队列：chat_key → {plan, sender, group_id, notify, ts}
# 创建监听规则同样要先预览确认，避免误配置导致意外动作
_PENDING: dict[str, dict] = {}

# 待确认 TTL（阶段三 3.3 统一 pending_ttl_sec；与 schedule_user 共用同一配置）
# 阶段六：改为 _live 实时读（热加载生效点）——模块级快照会导致改配置不生效


def _live(key: str, default=None):
    """读当前配置快照的 L1 字段（热加载生效点；读不到回退默认值）。"""
    try:
        from eabot.config import ConfigLoader
        return ConfigLoader(BASE_DIR).load().get(key, default)
    except Exception:
        return default


def _load_pending_ttl() -> int:
    return int(_live("pending_ttl_sec", 300) or 300)


PENDING_TTL_SEC = _load_pending_ttl()  # 兼容旧引用（has_pending 等内部已改 _live）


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


def pop_pending(chat_key: str, sender: str = "") -> dict | None:
    """取出待确认规则。

    sender 非空时必须与发起人一致才允许取走，别人回「是」不作数。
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
    """当前待确认规则的发起人；没有或已失效返回空串。"""
    item = _PENDING.get(chat_key)
    if not item or time.time() - item["ts"] > PENDING_TTL_SEC:
        return ""
    return item.get("sender", "")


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


def remove_watcher(wid: str, owner: str) -> bool:
    """删除监听规则。

    owner 为归属人工号；传空串表示"管理员跨人操作"，只有 earobot 侧
    经 _admin_override() 校验通过后才会传空，避免普通用户越权删他人规则。
    """
    items = load_watchers()
    before = len(items)
    items = [w for w in items
             if not (w.get("id") == wid and (not owner or w.get("created_by") == owner))]
    if len(items) == before:
        return False
    save_watchers(items)
    return True


def set_enabled(wid: str, owner: str, enabled: bool) -> bool:
    """启停监听规则。owner 语义同 remove_watcher。"""
    items = load_watchers()
    hit = False
    for w in items:
        if w.get("id") == wid and (not owner or w.get("created_by") == owner):
            w["enabled"] = enabled
            hit = True
    if hit:
        save_watchers(items)
    return hit


# ── 工号校验（不依赖 welink-cli） ────────────────────────
# 机器人所在机器不一定装了 welink-cli，因此不做运行时姓名反查。
# 姓名一律在创建阶段要求用户补工号，避免"配置成功但永远不触发"。
# （阶段三 3.1：正则单一来源 eabot/validators.py，config account_patterns 可热改）


def is_valid_account(s: str) -> bool:
    """是否形如企业消息账号：l00951924 / twx1159283（person 模式精确匹配）。"""
    try:
        from eabot.validators import account_kind, DEFAULT_PATTERNS
        return account_kind((s or "").strip(),
                            {"person": DEFAULT_PATTERNS["person"]}) == "person"
    except Exception:
        import re as _re
        return bool(_re.match(r"^[a-zA-Z](?:wx\d+|\d{8})$", (s or "").strip()))


def split_senders(senders: list[str]) -> tuple[list[str], list[str]]:
    """拆出合法工号与非法条目（姓名、纯数字等）。"""
    ok, bad = [], []
    for s in senders or []:
        v = (s or "").strip()
        if not v:
            continue
        (ok if is_valid_account(v) else bad).append(v)
    return ok, bad


def _sender_hit(sender: str, senders: list[str]) -> bool:
    """判断发送人是否命中 from 列表。只做工号精确比对。

    历史规则里若残留姓名，按不匹配处理（创建阶段已拦截）。
    """
    if not senders:
        return True
    return any(sender == (s or "").strip() for s in senders)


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
    """把触发上下文注入指令，让 codeagent 知道「谁在什么群里说了什么」。

    阶段六：上下文头外置 prompts/_shared/watcher-trigger-context.md，
    截断长度走 L1 的 watcher_trigger_ctx_max_chars（热加载）。
    """
    base = watcher.get("instruction", "").strip()
    max_chars = int(_live("watcher_trigger_ctx_max_chars", 500) or 500)
    ctx_text = (text or "").strip()[:max_chars]
    ctx = (
        f"触发来源：企业群 {watcher.get('group_id', '')}，"
        f"发送人 {sender}，消息内容：\n{ctx_text}\n\n"
    )
    return ctx + base


# ── 管理命令辅助 ─────────────────────────────────────────
# （阶段六：文案外置 templates/watcher-formats.json，渲染失败退化纯文本）

from eabot.template import render as _render_tpl  # noqa: E402


def _watcher_tpl(key: str) -> str:
    """读 templates/watcher-formats.json 的文案模板（mtime 缓存）。"""
    p = BASE_DIR / "templates" / "watcher-formats.json"
    global _WATCHER_TPL_CACHE, _WATCHER_TPL_MTIME
    try:
        mtime = p.stat().st_mtime
    except OSError:
        return ""
    if _WATCHER_TPL_CACHE is None or _WATCHER_TPL_MTIME != mtime:
        try:
            _WATCHER_TPL_CACHE = json.loads(p.read_text(encoding="utf-8-sig"))
            _WATCHER_TPL_MTIME = mtime
        except Exception as e:
            print(f"[{now()}] [模板] watcher-formats.json 加载失败: {e}")
            _WATCHER_TPL_CACHE, _WATCHER_TPL_MTIME = {}, mtime
    return _WATCHER_TPL_CACHE.get(key, "") or ""


_WATCHER_TPL_CACHE: dict | None = None
_WATCHER_TPL_MTIME: float = -1.0


def _bot_display_name() -> str:
    return display_bot_name(_live("bot_display_name"))


def format_watcher_list(owner: str = "") -> str:
    items = list_watchers(owner)
    if not items:
        tpl = _watcher_tpl("list_empty")
        if tpl:
            try:
                return _render_tpl(tpl, {
                    "bot_display_name": _bot_display_name(),
                    "usage_example": _live(
                        "watcher_usage_example",
                        "有人问「变更管理怎么提单」时，记录到 FAQ_pending")})
            except Exception as e:
                print(f"[{now()}] [模板] list_empty 渲染失败({e})，退化内置文案")
        return (f"🤖【{_bot_display_name()}·监听】你还没有配置监听规则。\n"
                f"用法：/监听 {_live('watcher_usage_example', '')}")
    lines = [f"🤖【{_bot_display_name()}·监听】共 {len(items)} 条："]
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
        f"🤖【{_bot_display_name()}·监听】{w.get('label') or wid}",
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
# prompt 外置（阶段二）：prompts/watcher-parse.md；修改场景规则在同一文件内
# 由 {{base_rules}} 注入（修改场景时非空）。文件缺失时回退内置副本。

_PARSE_PROMPT = None  # 延迟加载（避免模块级循环依赖）
_BASE_RULES = None


def _load_parse_prompt() -> str:
    global _PARSE_PROMPT
    if _PARSE_PROMPT is None:
        try:
            from eabot.prompts import PromptStore
            from pathlib import Path as _P
            _PARSE_PROMPT = PromptStore(_P(__file__).parent).raw("watcher-parse")
        except Exception:
            _PARSE_PROMPT = (
                "你是消息监听规则解析器。把用户的话转成监听规则，只输出 JSON。\n\n"
                "用户原话：{text}\n已知群 ID：{group_id}\n当前时间：{now}\n{base_block}\n"
                "只输出 JSON。")
    return _PARSE_PROMPT


def _load_base_rules() -> str:
    global _BASE_RULES
    if _BASE_RULES is None:
        try:
            from eabot.prompts import PromptStore
            from pathlib import Path as _P
            store = PromptStore(_P(__file__).parent)
            # 修改场景规则：watcher-parse.md 末段 {{base_rules}} 的注入文本
            _BASE_RULES = store.shared("watcher-base-rules")
        except Exception:
            _BASE_RULES = ""
    return _BASE_RULES


def _base_block(plan: dict | None) -> str:
    """修改场景下把原规则注入 prompt。"""
    if not plan:
        return ""
    return ("原规则（供沿用，本次没提到的字段保持不变）：\n"
            f"  label: {plan.get('label', '')}\n"
            f"  from: {plan.get('from', [])}\n"
            f"  keywords: {plan.get('keywords', [])}\n"
            f"  keywords_any: {plan.get('keywords_any', [])}\n"
            f"  regex: {plan.get('regex', '')}\n"
            f"  instruction: {plan.get('instruction', '')}\n")


def parse_watcher(text: str, group_id: str, base: dict | None = None) -> dict:
    """调 codeagent 把自然语言解析成监听规则。

    base 非空表示"修改"场景：本次没提到的字段沿用 base。
    """
    from eabot.agent_io import extract_final_reply, run_cmd
    prompt = _load_parse_prompt().format(
        text=text.strip(), group_id=group_id or "（私聊）",
        now=datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        base_block=_base_block(base),
        base_rules=_load_base_rules() if base else "")
    try:
        # 保留 -p：单轮、严格 JSON。--no-session-persistence 避免污染会话目录
        out = run_cmd([_live("codeagent"), "-p", "--no-session-persistence", prompt],
                      timeout=int(_live("watcher_parse_timeout_sec", 120) or 120))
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
        return {"ok": False, "ambiguity": data.get("ambiguity") or "无法理解触发条件"}

    kws = [k for k in (data.get("keywords") or []) if k]
    kws_any = [k for k in (data.get("keywords_any") or []) if k]
    rx = (data.get("regex") or "").strip()

    # 发送人必须是工号。机器人机器不一定装 welink-cli，无法运行时把姓名转工号，
    # 因此这里直接拒绝并回问，避免"创建成功但永远不触发"。
    senders = [str(x).strip() for x in (data.get("from") or []) if str(x).strip()]
    good_from, bad_from = split_senders(senders)
    if bad_from:
        return {"ok": False,
                "ambiguity": "发送人必须是企业消息账号（如 l00619703），"
                             f"无法识别：{'、'.join(bad_from)}。"
                             "请补充对应工号后重新创建。"}

    # 关键词必须能在用户原话里字面找到，否则实际消息永远匹配不上。
    # 模型偶尔会补全或改写成用户没说过的词，这里明确拒绝并给出改法。
    src = text or ""
    missing = [k for k in (kws + kws_any) if k not in src]
    if missing:
        return {"ok": False,
                "ambiguity": f"这些关键词在你的描述里找不到：{'、'.join(missing)}。"
                             "请把要匹配的原话用「」括起来，"
                             "例如「EA.30已发布」，我会按原文提取关键词。"}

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
    if float(data.get("confidence", 0) or 0) < float(_live("watcher_min_confidence", 0.6) or 0.6):
        return {"ok": False, "ambiguity": data.get("ambiguity") or "置信度不足"}

    return {
        "ok": True,
        "label": str(data.get("label", ""))[:int(_live("watcher_label_max_chars", 20) or 20)] or "监听规则",
        "from": good_from,
        "keywords": kws,
        "keywords_any": kws_any,
        "regex": rx,
        "instruction": data["instruction"].strip(),
        "confidence": float(data.get("confidence", 0) or 0),
        "ambiguity": "",
    }


# ── 预览确认 ──────────────────────────────────────────────

def format_preview(plan: dict, group_id: str) -> str:
    """确认卡片（阶段六：文案外置 watcher-formats.json 的 preview 键）。

    有效期分钟数从 pending_ttl_sec 实时换算（{{pending_ttl_min}}），
    根治"5 分钟"与 TTL 配置不同步的误导。
    """
    froms = ", ".join(plan.get("from") or []) or "任何人"
    if plan.get("regex"):
        cond = f"正则 `{plan['regex']}`"
    elif plan.get("keywords"):
        cond = "且包含 " + " / ".join(f"「{k}」" for k in plan["keywords"])
    else:
        cond = "或包含 " + " / ".join(f"「{k}」" for k in plan.get("keywords_any") or [])
    ttl_min = max(1, round(int(_live("pending_ttl_sec", 300) or 300) / 60))
    tpl = _watcher_tpl("preview")
    if tpl:
        try:
            return _render_tpl(tpl, {
                "bot_display_name": _bot_display_name(),
                "label": plan["label"],
                "group": group_id or "（未指定）",
                "from": froms,
                "cond": cond,
                "instruction": plan["instruction"],
                "pending_ttl_min": ttl_min,
            })
        except Exception as e:
            print(f"[{now()}] [模板] preview 渲染失败({e})，退化内置文案")
    return (
        f"🤖【{_bot_display_name()}·监听】请确认下面的规则：\n\n"
        f"📌 标题：{plan['label']}\n"
        f"👀 监听群：{group_id or '（未指定）'}\n"
        f"👤 发送人：{froms}\n"
        f"🔍 条件：{cond}\n"
        f"⚙️ 命中后执行：{plan['instruction']}\n\n"
        "回复「是」创建，「否」取消，「修改 <新描述>」调整"
        f"（只改触发条件或只改动作都可以，未提到的部分沿用原规则，{ttl_min} 分钟内有效）"
    )


def build_watcher(plan: dict, group_id: str, owner: str,
                  notify: dict) -> dict:
    """落盘新规则（阶段六：默认值快照化——读当前 L1，创建后不跟随配置漂移）。"""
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
        "cooldown_sec": int(_live("watcher_default_cooldown_sec", 300) or 300),
        "action": "agent",
        "instruction": plan["instruction"],
        "label": plan["label"],
        "timeout_sec": int(_live("watcher_default_timeout_sec", 1800) or 1800),
        "notify": notify,
        "created_by": owner,
        "created_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    }