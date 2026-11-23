# -*- coding: utf-8 -*-
"""STATE 受控访问（T17 / DD-003 并发竞争治理 / DD-101 支撑域）。

自 earobot.py 原位搬迁（签名与行为不变）：
- load_state / save_state：持久化读写（save_state 保持参数化整树落盘签名）；
- skey：handler 统一取会话 key（参数化搬迁，ROUTER/_live 结果/GROUP_ID 等
  由调用方注入——eabot 不反向依赖 earobot，DTC-701/702）；
- router_sessions_of：漂移检测用的会话 key 过滤。

受控变更入口（DD-003：消除「读-改-写-落盘」跨锁窗口的丢失更新）：
- update(key, fn)：单一锁内 fn(当前值) → 写回 → 落盘；resume/service 等
  写路径统一走这里；
- persist()：受控整树落盘（与 update 同一把锁；多键/别名路径过渡入口）。

读取路径无锁（快照语义，与现状一致）。STATE_FILE/STATE 归本模块受控持有，
由入口装配时经 init() 注入（earobot 计算 STATE_FILE 后调用一次）。
"""
import json
import os
import threading
import time

# STATE 会被线程池线程读写（agent_client 建/弃会话、teamwork 保存），
# 且 save_state 用固定 tmp 文件名，多线程并发 replace 会互相覆盖。
STATE_FILE = None
STATE = {}
STATE_LOCK = threading.RLock()


def init(state_file, state=None) -> dict:
    """入口装配点：注入 state.json 路径并装载 STATE（缺省 load_state）。"""
    global STATE_FILE, STATE
    STATE_FILE = state_file
    STATE = load_state() if state is None else state
    return STATE


def load_state() -> dict:
    if STATE_FILE.exists():
        try:
            return json.loads(STATE_FILE.read_text(encoding="utf-8"))
        except Exception as e:
            # 静默重置会导致 mr_reviews/mr_replay 等全部无痕丢失——
            # 必须一行 ERROR 留痕（原文件保留，便于人工恢复）。
            print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] [STATE] ⚠️ "
                  f"state.json 解析失败，按空状态启动（原文件保留排查）: "
                  f"{type(e).__name__}: {e}")
    return {"last_msg_id": 0, "answered_ids": [], "sessions": {}}


def save_state(state: dict) -> None:
    with STATE_LOCK:
        tmp = STATE_FILE.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2),
                       encoding="utf-8")
        tmp.replace(STATE_FILE)


def update(key, fn):
    """STATE[key] 受控变更：锁内 fn(当前值) → 写回 → 落盘，返回新值。

    fn 契约：接收当前值（键缺失时为 None），返回新值；dict/list 型当前值
    也可在 fn 内原地变更后原样返回（别名语义保留）。fn 内不得 await/长阻塞。
    """
    with STATE_LOCK:
        STATE[key] = fn(STATE.get(key))
        save_state(STATE)
        return STATE[key]


def persist() -> None:
    """STATE 受控整树落盘（与 update 同一把锁；多键/别名路径过渡入口）。"""
    with STATE_LOCK:
        save_state(STATE)


def router_sessions_of(sessions, chat_key: str) -> list:
    """该 chat_key 下已存在的新格式会话 key（漂移检测用；自 earobot.py 搬迁）。"""
    try:
        return [k for k in (sessions or {})
                if k.count("|") == 3 and f"|{chat_key}|" in k]
    except Exception:
        return []


def skey(chat_key, scene, *, fallback_group_id, topic_enabled, router,
         internal_group_ids, sessions=None) -> str:
    """handler 统一取会话 key（自 earobot.py 原位搬迁；行为不变）。

    tier 白名单实时推导 + 红线漂移 WARN。
    话题轮换关（topic_enabled=False）时固定 main 槽；
    chitchat 拆分关时闲聊回落 CHAT 场景——由调用方传 scene 前先判断，
    本函数不重复决策。
    """
    ck = chat_key or f"g:{fallback_group_id}"
    if not topic_enabled:
        # 关闭轮换：直接构造 main 槽（绕过 Router 游标）
        from eabot.session import session_key as _sk, derive_tier as _dt
        return _sk(scene=scene.value, scope=ck,
                   tier=_dt(ck, internal_group_ids), topic="main")
    k = router.key(ck, scene, internal_group_ids=internal_group_ids)
    # B3 红线漂移检测：该 ck 已有本场景会话但 tier 与当前推导不一致 → WARN
    # （设计 3.6：防御深度；切换后旧 tier 会话原样留存，见 3.6.1）
    tier_now = k.split("|")[2]
    for existing in router_sessions_of(sessions, ck):
        parts = existing.split("|")
        if parts[0] == scene.value and parts[2] != tier_now:
            print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] [会话] ⚠️ 红线分层漂移："
                  f"{ck} 当前推导 {tier_now}，存在 {parts[2]} 会话"
                  f"（旧会话保留，见设计 3.6.1）")
            break
    return k


class StateSessionStore:
    """把 agent_client 的会话 id 落到 state.json，替代按 mtime 猜会话的旧逻辑。

    （T16-E4：自 earobot.py 原位搬迁；读模块受控持有的 STATE/STATE_LOCK——
    earobot.STATE 与本模块 STATE 为同一 dict 对象，行为不变。）
    """

    def get(self, key: str) -> str:
        with STATE_LOCK:
            return STATE.setdefault("sessions", {}).get(key, "")

    def set(self, key: str, session_id: str, kind: str = "chat") -> None:
        with STATE_LOCK:
            STATE.setdefault("sessions", {})[key] = session_id
            meta = STATE.setdefault("session_meta", {})
            now_ts = time.time()
            prev = meta.get(key) or {}
            meta[key] = {"kind": kind,
                         "created_at": prev.get("created_at") or now_ts,
                         "updated_at": now_ts}
            persist()

    def drop(self, key: str) -> None:
        with STATE_LOCK:
            STATE.setdefault("sessions", {}).pop(key, None)
            STATE.setdefault("session_meta", {}).pop(key, None)
            persist()

    def kind_of(self, key: str) -> str:
        with STATE_LOCK:
            return (STATE.get("session_meta", {}).get(key) or {}).get("kind", "")

    def age(self, key: str) -> float:
        with STATE_LOCK:
            meta = STATE.get("session_meta", {}).get(key) or {}
            ts = meta.get("updated_at") or meta.get("created_at") or 0
            return time.time() - ts if ts else float("inf")

    # ── MR ② 话题槽游标（设计 3.3 session_topics 表） ──────────────
    def get_topics(self) -> dict:
        with STATE_LOCK:
            return dict(STATE.get("session_topics") or {})

    def set_topic(self, slot_id: str, n: int) -> None:
        with STATE_LOCK:
            STATE.setdefault("session_topics", {})[slot_id] = int(n)
            persist()

    def all_session_meta(self) -> dict:
        """全部会话元数据快照（SessionRouter.list_sessions 用）。"""
        with STATE_LOCK:
            return {k: dict(v) for k, v in
                    (STATE.get("session_meta") or {}).items()}
