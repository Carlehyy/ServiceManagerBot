# -*- coding: utf-8 -*-
"""会话命名空间与路由（MR ② 多群 memory 独立化，设计 3.1/3.3/3.4）。

模型溯源（走读两仓）：
- astrbot_plugin_user_policy：namespace = 组合键（scope × persona）
  → 借「组合键」思想；改造：可读拼接（`|` 分隔），运维可直接读 state.json 排障
- vectorize-io/hindsight：bank = 存储隔离单位
  → 借「bank」命名与扩展位：本模块构造的 key 即未来外接记忆库的 bank id

Key 格式：{scene}|{scope}|{tier}|{topic}
  scene : chat / chitchat / skill / log / teamwork / watch / sched
  scope : g:{群号} / p:{账号} / watch:{规则id} / sched:{hash16}
  tier  : internal / public   ← 红线分层固化（设计 3.6.1：key 与群号绑定，
          白名单变更是"切换"非"失效"；退出不清理、回归无损续用）
  topic : main / t1 / t2 …    ← 话题槽（/新话题 轮换，旧槽保留可切回）

记忆生命周期定案（评审 2026-11-10）：
  永不自动清理；退出白名单的群 internal 会话原样留存；重新加入命中续用；
  两段历史（internal/public）平行不合并。
"""
from __future__ import annotations

import time
from datetime import datetime
from enum import Enum
from pathlib import Path

__all__ = ["Scene", "session_key", "derive_tier", "SessionRouter",
           "migrate_legacy_sessions"]


class Scene(str, Enum):
    """会话场景（设计 3.2 迁移映射）。"""
    CHAT = "chat"            # 群答疑主会话（qa/skill 共用——答疑上下文串台有益）
    CHITCHAT = "chitchat"    # 闲聊（拆分：session_chitchat_split，默认开）
    LOG = "log"              # 日志分析（TTL 追问续用机制不变）
    TEAMWORK = "teamwork"    # 协作模式
    WATCH = "watch"          # 监听执行（scope=watch:{规则id}）
    SCHED = "sched"          # 定时任务（无人值守，一律 public）


def derive_tier(chat_key: str, internal_group_ids) -> str:
    """从群白名单推导红线分层。

    私聊 / 无人值守 / 非白名单群 → public（最严格）；内部白名单群 → internal。
    与 earobot.info_redline 的分级口径一致（设计 3.6 联动基础）。
    """
    from eabot.conv_keys import group_id_from_key, is_group_key
    if is_group_key(chat_key):
        gid = group_id_from_key(chat_key)
        if gid and gid in frozenset(str(x).strip().lower() for x in (internal_group_ids or ()) if str(x).strip()):
            return "internal"
    return "public"


def session_key(*, scene: str, scope: str, tier: str, topic: str = "main") -> str:
    """构造会话 key（唯一入口——handler 不再手写 f-string key）。

    校验：scene/tier/topic 不得含 `|`（防注入破坏结构）；topic 限
    main 或 tN 形式（用户可切的槽位由 Router 管理）。
    """
    for part in (scene, scope, tier, topic):
        if "|" in part:
            raise ValueError(f"会话 key 段含非法分隔符: {part!r}")
    if topic != "main" and not (topic.startswith("t") and topic[1:].isdigit()):
        raise ValueError(f"topic 槽非法（main 或 tN）: {topic!r}")
    if tier not in ("internal", "public"):
        raise ValueError(f"tier 非法（internal/public）: {tier!r}")
    return f"{scene}|{scope}|{tier}|{topic}"


def parse_session_key(key: str) -> dict | None:
    """解析会话 key 为结构（list/审计用）；非本格式返回 None。"""
    parts = key.split("|")
    if len(parts) != 4:
        return None
    return {"scene": parts[0], "scope": parts[1],
            "tier": parts[2], "topic": parts[3]}


class SessionRouter:
    """会话路由：key 构造 + topic 轮换 + 观测（设计 3.3）。

    薄层——不持有 agent 会话 id（那是 StateSessionStore/agent_client 的职责），
    只管理「业务身份 → key」的映射与话题游标。所有状态经 store 落盘，
    重启不丢。

    topic 槽语义（设计 3.5 + 评审定案）：
    - rotate: main→t1→t2…（上限 topic_max，超限回收最旧槽并提示）
    - 旧槽保留（/会话切 tN 可回）；切换不带 UI 噪音（评审点 3：不带提示）
    - 权限：不做控制（评审点 4：所有群成员）
    """

    def __init__(self, store, *, topic_max: int = 5):
        """store：StateSessionStore 兼容对象（需提供 topics 表读写，
        见 earobot.StateSessionStore 扩展的 session_topics 段）。"""
        self._store = store
        self._topic_max = max(2, int(topic_max))

    # -- key 构造 ---------------------------------------------------------

    def key(self, chat_key: str, scene: Scene, tier: str = "",
            internal_group_ids=None) -> str:
        """主入口：handler 只传业务身份，key 规则全部在这里。

        tier 留空时按白名单实时推导（chat_key 需为 g:/p: 形式）。
        """
        if not tier:
            tier = derive_tier(chat_key, internal_group_ids or ())
        scope = chat_key
        topic = self.current_topic(chat_key, scene)
        return session_key(scene=str(scene.value if isinstance(scene, Scene)
                                     else scene),
                           scope=scope, tier=tier, topic=topic)

    # -- topic 轮换 -------------------------------------------------------

    def _cursor(self, chat_key: str, scene: Scene) -> int:
        """当前话题游标（0=main，1+=tN）。"""
        topics = self._store.get_topics()
        return int(topics.get(self._topic_slot_id(chat_key, scene), 0))

    def _set_cursor(self, chat_key: str, scene: Scene, n: int) -> None:
        self._store.set_topic(self._topic_slot_id(chat_key, scene), n)

    @staticmethod
    def _topic_slot_id(chat_key: str, scene: Scene) -> str:
        s = scene.value if isinstance(scene, Scene) else str(scene)
        return f"{s}@{chat_key}"

    def current_topic(self, chat_key: str, scene: Scene) -> str:
        n = self._cursor(chat_key, scene)
        return "main" if n <= 0 else f"t{n}"

    def rotate_topic(self, chat_key: str, scene: Scene) -> str:
        """话题轮换：main→t1→t2…；返回新 topic 名。

        超过 topic_max 时回收最旧槽（游标回到 1，旧 t1 作废重用）。
        旧槽的会话映射不主动删（记忆生命周期定案：永不自动清理；
        但槽位重用后旧 key 不再可寻址——属于「话题槽」而非「群记忆」，
        回收仅影响可切换性，不影响 state.json 里的历史留存）。
        """
        n = self._cursor(chat_key, scene) + 1
        if n > self._topic_max:
            n = 1
        self._set_cursor(chat_key, scene, n)
        return f"t{n}"

    def switch_topic(self, chat_key: str, scene: Scene, topic: str) -> bool:
        """切回指定话题槽（tN）；main 或非法值返回 False。"""
        if not (topic.startswith("t") and topic[1:].isdigit()):
            return False
        n = int(topic[1:])
        if n < 1 or n > self._topic_max:
            return False
        self._set_cursor(chat_key, scene, n)
        return True

    # -- 观测 ---------------------------------------------------------------

    def list_sessions(self, chat_key: str = "") -> list[dict]:
        """列出会话点（/会话列表 用）。chat_key 为空列全部。"""
        out = []
        for key, meta in self._store.all_session_meta().items():
            parsed = parse_session_key(key)
            if parsed is None:
                continue  # 旧格式/迁移残留不计入（/会话列表 只显示新结构）
            if chat_key and parsed["scope"] != chat_key:
                continue
            out.append({
                "key": key, **parsed,
                "kind": meta.get("kind", ""),
                "updated_at": meta.get("updated_at", 0),
                "created_at": meta.get("created_at", 0),
            })
        out.sort(key=lambda x: -(x.get("updated_at") or 0))
        return out


def migrate_legacy_sessions(state: dict, *, internal_group_ids,
                            audit_path: Path | None = None,
                            enabled: bool = True) -> int:
    """旧 key 一次性幂等迁移（设计 3.4）：改写指向，保 uuid 无损续用。

    迁移规则（在 sessions 表上原地改写键名，值不动）：
      裸键 g:{群} / p:{人}     → chat|{原键}|{tier}|main
      log:{ck}                 → log|{ck}|{tier}|main
      teamwork:{ck}            → teamwork|{ck}|{tier}|main
      watch:{wid}              → watch|{wid}|public|main
      sched:{…}                → sched|{…}|public|main（无人值守一律 public）
      sdk:… / print:… 前缀     → 剥前缀按上述规则迁移，再加回前缀
    幂等：键已含 3 个 `|`（4 段）即跳过。
    返回迁移条数；迁移动作写审计（session-audit.jsonl，沿用 MR ① 模式）。
    """
    if not enabled:
        return 0
    sessions = state.get("sessions")
    if not isinstance(sessions, dict):
        return 0

    def _tier(ck: str) -> str:
        return derive_tier(ck, internal_group_ids)

    def _rewrite(bare: str) -> str | None:
        """裸键 → 新格式；已迁移/未知格式返回 None。"""
        if parse_session_key(bare) is not None:
            return None
        if bare.startswith(("log:", "teamwork:")):
            ck = bare.split(":", 1)[1]
            return f"{bare.split(':', 1)[0]}|{ck}|{_tier(ck)}|main"
        if bare.startswith("watch:"):
            return f"watch|{bare[6:]}|public|main"
        if bare.startswith("sched:"):
            return f"sched|{bare[6:]}|public|main"
        if bare.startswith(("g:", "p:")):
            return f"chat|{bare}|{_tier(bare)}|main"
        return None

    moved = 0
    for key in list(sessions.keys()):
        for prefix in ("sdk:", "print:"):
            if key.startswith(prefix):
                new_bare = _rewrite(key[len(prefix):])
                if new_bare:
                    new_key = prefix + new_bare
                    sessions[new_key] = sessions.pop(key)
                    _audit(audit_path, "migrate",
                           {"from": key, "to": new_key})
                    moved += 1
                break
        else:
            new_bare = _rewrite(key)
            if new_bare:
                sessions[new_bare] = sessions.pop(key)
                _audit(audit_path, "migrate", {"from": key, "to": new_bare})
                moved += 1
    # session_meta 键同步迁移（kind/时间戳跟随）
    meta = state.get("session_meta")
    if isinstance(meta, dict):
        for key in list(meta.keys()):
            sessions_key = None
            for prefix in ("sdk:", "print:"):
                if key.startswith(prefix):
                    new_bare = _rewrite(key[len(prefix):])
                    if new_bare:
                        sessions_key = prefix + new_bare
                    break
            else:
                sessions_key = _rewrite(key)
            if sessions_key:
                meta[sessions_key] = meta.pop(key)
    return moved


def _audit(audit_path: Path | None, event: str, changes: dict) -> None:
    if audit_path is None:
        return
    try:
        import json
        audit_path.parent.mkdir(exist_ok=True)
        rec = {"ts": time.strftime("%Y-%m-%d %H:%M:%S"),
               "event": event, "changes": changes}
        with open(audit_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except OSError as e:
        print(f"[会话] 审计写入失败（不阻断）: {e}")


def bootstrap_sessions(*, state, state_module, cfg, group_id, live,
                       internal_group_ids, base_dir, session_store):
    """启动装配（T16-E6b 自 earobot.py 原位搬迁，行为/日志文案不变）：
    旧 session_id → sessions 迁移 + teamwork/session_meta 兜底 +
    SessionRouter 构建 + 旧 key 一次性迁移（幂等）。
    live/internal_group_ids 为闭包——调用时读 earobot 当前值。返回 ROUTER。"""
    if not state.get("sessions"):  # 幂等；legacy_sid 保 uuid 无损续用
        legacy_sid = state.pop("session_id", None) or cfg.get("session_id")

        def _init_sessions(cur):
            cur = cur if isinstance(cur, dict) else {}
            if legacy_sid and group_id:
                cur[f"g:{group_id}"] = legacy_sid
            return cur

        state_module.update("sessions", _init_sessions)
    if "teamwork" not in state:
        state_module.update("teamwork",
                            lambda cur: cur if isinstance(cur, dict) else {})
    if "session_meta" not in state:
        state_module.update("session_meta",
                            lambda cur: cur if isinstance(cur, dict) else {})
    router = SessionRouter(session_store,
                           topic_max=int(live("session_topic_max", 5) or 5))
    # 旧 key 一次性迁移（幂等；session_migration_enabled 可关）：改键名保 uuid
    migrated = migrate_legacy_sessions(
        state, internal_group_ids=internal_group_ids(),
        audit_path=base_dir / "logs" / "session-audit.jsonl",
        enabled=bool(live("session_migration_enabled", True)))
    if migrated:
        state_module.persist()
        print(f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] [会话] "
              f"旧 key 迁移完成：{migrated} 条（uuid 无损续用）")
    return router
