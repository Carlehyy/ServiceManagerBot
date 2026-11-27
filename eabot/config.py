# -*- coding: utf-8 -*-
"""配置加载器（设计 4.2）：schema 校验 + 默认值填充 + 凭据合并 + 路径解析 + 变更审计。

阶段一一次性切换（评审已确认，不做新旧双读）：
  只认 config/config.json + config/local.json（可选深合并）+ config/secrets.json。
  旧根目录 config.json 由 scripts/migrate_config.py 一次性迁移（含备份）。

向后兼容约束（阶段一不改变现有行为）：
  - Config 提供 __getitem__/get/contains 的 dict 兼容访问，
    earobot.py / agent_client.py 现有 CFG["x"] / CFG.get(x, default) 读取不变
  - 未知字段不拒绝（进 _extra），如遗留的 session_id
  - 所有默认值与改造前运行值逐字一致
"""
from __future__ import annotations

import json
import threading
import time
from dataclasses import field, make_dataclass
from pathlib import Path
from typing import Any

from .errors import ConfigError
from .paths import resolve_path

__all__ = ["Config", "ConfigLoader", "ConfigError"]


# ── Config 字段定义（顺序 = 设计 4.2 的 L0/L1 分区） ────────

_L0_DEPLOY: list[tuple[str, type]] = [
    ("ws_url", str),
    ("callback_port", int),
    ("codeagent", str),
    ("codeagent_cwd", str),
    ("codeagent_ca_cert", str),
    ("source_repo", str),
    ("welinkbot_exe", str),
    ("welinkbot_config", str),
    ("records_dir", str),
    ("state_file", str),
    ("skill_path", str),
    ("data_files", dict),
    ("path_search_hints", dict),
]

_L0_SECRETS: list[tuple[str, type]] = [
    ("agent_app_id", str),
    ("agent_api_key", str),
    ("ws_secret", str),
    ("codehub_token", str),
]

_L1_POLICY: list[tuple[str, type]] = [
    ("group_id", str),
    ("group_ids", frozenset),
    ("sender_whitelist", frozenset),
    ("sender_blacklist", frozenset),
    ("dm_whitelist", frozenset),
    ("dm_blacklist", frozenset),
    ("group_whitelist", frozenset),
    ("group_blacklist", frozenset),
    ("group_member_whitelist", dict),
    ("group_member_blacklist", dict),
    ("session_idle_sec", int),
    ("group_context_max_messages", int),
    ("group_context_ttl_sec", int),
    ("internal_group_ids", frozenset),
    ("public_sender_max_rounds", int),
    ("agent_global_slots", int),
    ("agent_backend", str),
    ("agent_permission_mode", str),
    ("agent_fallback_to_print", bool),
    ("answer_timeout_sec", int),
    ("max_reply_len", int),
    ("send_chunk_chars", int),
    ("reply_question_max_chars", int),
    ("context_window", int),
    ("router_timeout_sec", int),
    ("enable_intent_router", bool),
    ("agent_log_session_ttl_sec", int),
    ("large_log_zip_mb", int),
    ("large_log_timeout_sec", int),
    ("module_scan_interval_sec", int),
    ("scheduler_agent_timeout_sec", int),
    ("pending_ttl_sec", int),
    ("schedule_allowed", frozenset),
    ("schedule_max_per_user", int),
    ("watcher_allowed", frozenset),
    ("watcher_max_per_user", int),
    ("watcher_default_cooldown_sec", int),
    ("watcher_default_timeout_sec", int),
    ("watcher_parse_timeout_sec", int),
    ("watcher_min_confidence", float),
    ("watcher_label_max_chars", int),
    ("watcher_trigger_ctx_max_chars", int),
    ("watcher_answer_max_chars", int),
    ("watcher_notify_timeout_sec", int),
    ("watcher_usage_example", str),
    ("self_sender", str),
    ("admin_acct", str),
    ("bot_display_name", str),
    ("bot_mention_names", tuple),
    ("group_behaviors", dict),
    ("mr_review_timeout_sec", int),
    ("mr_review_max_concurrent", int),
    ("mr_review_dedup_window_sec", int),
    ("mr_review_trigger_accounts", tuple),
    ("mr_review_emoji_map", dict),
    ("mr_review_summary_reply", bool),
    ("mr_review_depth", str),
    ("mr_review_context_max_lines", int),
    ("mr_review_tool_budget", int),
    ("mr_progress_allowed", tuple),
    ("mr_progress_allowed_by_group", dict),
    ("mr_progress_intent_mode", str),
    ("mr_progress_intent_timeout_sec", int),
    ("mr_progress_intent_max_chars", int),
    ("mr_progress_intent_audit", bool),
    ("mr_auto_resolve_issues", bool),
    ("mr_reply_judge_enabled", bool),
    ("mr_reply_judge_timeout_sec", int),
    ("mr_reply_judge_max_replies", int),
    ("mr_reply_judge_max_chars", int),
    ("mr_reply_judge_audit", bool),
    ("mr_reply_judge_auto_close_levels", tuple),
    ("mr_note_detail_mode", str),
    ("mr_note_max_items", int),
    ("mr_recheck_note_overwrite", bool),
    ("mr_replay_on_startup", bool),
    ("mr_replay_scan_minutes", int),
    ("mr_replay_max_per_scan", int),
    ("mr_resume_scan_history", bool),
    ("mr_resume_scan_groups", tuple),
    ("mr_queue_enabled", bool),
    ("mr_queue_max", int),
    ("mr_queue_ttl_sec", int),
    ("mr_review_resume_mode", str),
    ("mr_review_resume_max", int),
    ("mr_review_inject_max_per_min", int),
    ("account_patterns", dict),
    ("duty_reminder_group_id", str),
    ("duty_reminder_enabled", bool),
    ("session_topic_enabled", bool),
    ("session_topic_max", int),
    ("session_chitchat_split", bool),
    ("session_migration_enabled", bool),
    ("session_audit_enabled", bool),
    ("enable_config_hot_reload", bool),
]

CONFIG_FIELD_NAMES = frozenset(
    name for name, _ in _L0_DEPLOY + _L0_SECRETS + _L1_POLICY)


def _cfg_getitem(self, key: str):
    if key.startswith("_"):
        raise KeyError(key)
    if key in self._extra:
        return self._extra[key]
    if key in CONFIG_FIELD_NAMES:
        return getattr(self, key)
    raise KeyError(f"未知配置项: {key!r}（不在 config.schema.json 定义中）")


def _cfg_get(self, key: str, default=None):
    try:
        return self[key]
    except KeyError:
        return default


def _cfg_contains(self, key: str) -> bool:
    if key.startswith("_"):
        return False
    return key in self._extra or key in CONFIG_FIELD_NAMES


# 动态生成 Config：字段 = L0 部署 + L0 凭据 + L1 策略 + 元信息。
# dict 兼容方法（__getitem__/get/__contains__）挂到生成类上——
# 阶段一 earobot.py 的 CFG["x"] / CFG.get(x, d) 读取零改动继续工作。
# 全部字段默认值由 schema 在 loader 侧填充，dataclass 一律给空默认，
# 允许 Config() 空构造（仅测试/占位用）。dict 类字段用 default_factory。
_DEF_FIELD = {
    str: lambda: field(default=""),
    int: lambda: field(default=0),
    float: lambda: field(default=0.0),
    bool: lambda: field(default=False),
    dict: lambda: field(default_factory=dict),
    frozenset: lambda: field(default_factory=frozenset),
    tuple: lambda: field(default_factory=tuple),
}
Config = make_dataclass(
    "Config",
    [(name, tp, _DEF_FIELD[tp]())  # type: ignore[misc]
     for name, tp in _L0_DEPLOY + _L0_SECRETS + _L1_POLICY] + [
        ("_extra", dict, field(default_factory=dict, compare=False)),
        ("_loaded_at", float, field(default=0.0, compare=False)),
        ("_source", str, field(default="", compare=False)),
    ],
    frozen=True,
)
Config.__doc__ = ("不可变配置快照。热加载时整体替换实例（阶段四），绝不原地修改。\n"
                  "dict 兼容层：__getitem__ / get / __contains__。"
                  "未知字段存 _extra，.get() 可取到。")
Config.__getitem__ = _cfg_getitem  # type: ignore[method-assign]
Config.get = _cfg_get  # type: ignore[method-assign]
Config.__contains__ = _cfg_contains  # type: ignore[method-assign]


# ── 校验辅助 ─────────────────────────────────────────────

_TYPE_MAP = {
    str: "string", int: "integer", bool: "boolean", dict: "object",
    frozenset: "array", tuple: "array", list: "array", float: "number",
}


def _type_name(tp: type) -> str:
    return _TYPE_MAP.get(tp, tp.__name__)


def _coerce_list(raw, field_name: str, dest: type):
    """数组字段规范化：list/tuple → frozenset（去空白项）或 tuple。"""
    if raw is None:
        raw = []
    if isinstance(raw, str):
        raw = [raw]
    if not isinstance(raw, (list, tuple, set, frozenset)):
        raise ConfigError(
            f"配置 {field_name} 应为数组，当前为 {_type_name(type(raw))}: {raw!r}")
    items = [str(x).strip() for x in raw if str(x).strip()]
    return frozenset(items) if dest is frozenset else tuple(items)


def _coerce_bool(raw, field_name: str) -> bool:
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, str):
        v = raw.strip().lower()
        if v in ("true", "1", "yes", "on"):
            return True
        if v in ("false", "0", "no", "off", ""):
            return False
    if isinstance(raw, int):
        return bool(raw)
    raise ConfigError(f"配置 {field_name} 应为布尔值，当前为: {raw!r}")


def _coerce_int(raw, field_name: str) -> int:
    if isinstance(raw, bool):
        raise ConfigError(f"配置 {field_name} 应为整数，当前为布尔: {raw!r}")
    if isinstance(raw, int):
        return raw
    if isinstance(raw, str) and raw.strip().lstrip("-").isdigit():
        return int(raw)
    raise ConfigError(f"配置 {field_name} 应为整数，当前为: {raw!r}")


def _coerce_number(raw, field_name: str) -> float:
    """数值类型（int/float 均可，如置信度 0.6）。"""
    if isinstance(raw, bool):
        raise ConfigError(f"配置 {field_name} 应为数值，当前为布尔: {raw!r}")
    if isinstance(raw, (int, float)):
        return float(raw)
    if isinstance(raw, str):
        try:
            return float(raw)
        except ValueError:
            pass
    raise ConfigError(f"配置 {field_name} 应为数值，当前为: {raw!r}")


# WeLinkBot 写入自身 config.json 的特有字段（启动时生成/回写）——
# 用来识别「旧 config 目录已被 WeLinkBot 污染」
_WELINKBOT_MARKERS = ("robot_api_key", "config_path", "ws_port")

# 目录名（十三章：带进程身份，防 WeLinkBot 被拷进项目目录时把自己的
# config/config.json 写进 服务经理Bot 配置目录——同名目录结构性冲突）
CONFIG_DIR_NAME = "eabot_config"
_LEGACY_DIR_NAME = "config"


def _migrate_legacy_config_dir(base_dir: Path) -> bool:
    """十三章：旧 config/ 目录 → eabot_config/ 自动迁移（幂等，启动时执行）。

    触发条件：新目录没有 config.json 且旧目录有 → 整目录搬迁。
    防误伤：旧 config.json 含 WeLinkBot 标记字段（robot_api_key 等）
    → 拒绝迁移并打印指引（配置已被第三方 exe 污染，需人工比对恢复）。
    旧目录保留不删（评审定案：留给 WeLinkBot 有地方写）。
    返回是否发生了迁移。
    """
    old_dir = base_dir / _LEGACY_DIR_NAME
    new_dir = base_dir / CONFIG_DIR_NAME
    old_main = old_dir / "config.json"
    new_main = new_dir / "config.json"
    if not old_main.exists() or new_main.exists():
        return False
    # 防误伤：旧配置像 WeLinkBot 的吗？
    try:
        data = json.loads(old_main.read_text(encoding="utf-8-sig"))
    except Exception:
        data = {}
    if isinstance(data, dict) and any(m in data for m in _WELINKBOT_MARKERS):
        print(f"[配置] ❌ 检测到旧 config/config.json 含 WeLinkBot 字段"
              f"（robot_api_key/config_path/ws_port），疑似已被 WeLinkBot 覆盖。\n"
              f"  拒绝自动迁移。请人工比对恢复 服务经理Bot 配置到 "
              f"{new_main} 后重启。\n"
              f"  （WeLinkBot.exe 请勿放在 服务经理Bot 项目目录内启动——"
              f"见 docs/guides/configuration.md）")
        return False
    # 迁移：旧目录下全部文件搬过去（不删旧目录）
    new_dir.mkdir(exist_ok=True)
    import shutil
    moved = 0
    for p in sorted(old_dir.iterdir()):
        if p.is_file():
            shutil.move(str(p), str(new_dir / p.name))
            moved += 1
    if moved:
        print(f"[配置] [十三章] 旧 config/ 目录已自动迁移 → eabot_config/"
              f"（{moved} 个文件；旧目录保留）")
    return moved > 0


# ── ConfigLoader ─────────────────────────────────────────

class ConfigLoader:
    """配置加载器：schema 校验 + 默认值 + 凭据合并 + 路径解析 + 审计。

    用法：
        loader = ConfigLoader(base_dir)
        cfg = loader.load()          # strict：必需项缺失抛 ConfigError
        cfg = loader.current         # 取当前快照（未加载过则加载）
    """

    # 目录名（十三章）：沿用模块级常量 CONFIG_DIR_NAME
    CONFIG_DIR_NAME = CONFIG_DIR_NAME

    def __init__(self, base_dir: Path):
        self.base_dir = Path(base_dir)
        # 十三章：旧 config/ 目录自动迁移（幂等；评审定案：启动时无感执行）
        _migrate_legacy_config_dir(self.base_dir)
        self.config_dir = self.base_dir / CONFIG_DIR_NAME
        self.schema_path = self.config_dir / "config.schema.json"
        self._lock = threading.RLock()
        self._current: Config | None = None
        self._mtimes: dict[Path, float] = {}
        self._watch_thread: threading.Thread | None = None
        # T21（DD-006）：schema 解析结果按 mtime 缓存——文件未变不重复读盘解析
        self._schema_cache: dict = {"mtime": None, "props": None, "required": None}

    # -- 文件读取 --------------------------------------------------------
    @staticmethod
    def _read_json(path: Path) -> dict:
        try:
            data = json.loads(path.read_text(encoding="utf-8-sig"))
        except FileNotFoundError as e:
            raise ConfigError(f"配置文件不存在: {path}") from e
        except json.JSONDecodeError as e:
            raise ConfigError(f"配置文件 JSON 解析失败: {path} ({e})") from e
        if not isinstance(data, dict):
            raise ConfigError(f"配置文件顶层应为对象: {path}")
        return data

    @staticmethod
    def _deep_merge(base: dict, overlay: dict) -> dict:
        out = dict(base)
        for k, v in overlay.items():
            if k in out and isinstance(out[k], dict) and isinstance(v, dict):
                out[k] = ConfigLoader._deep_merge(out[k], v)
            else:
                out[k] = v
        return out

    # -- schema ----------------------------------------------------------
    def _schema_snapshot(self) -> tuple[dict, list[str]]:
        """读 schema 返回 (properties, required)。

        T21（DD-006）：按 schema 文件 mtime 缓存解析结果——文件未变时
        直接复用，消除每次 load 的重复读盘/解析；校验结果与逐次解析
        完全一致（缓存值即首次解析产物，不做任何改写）。
        """
        try:
            mtime = self.schema_path.stat().st_mtime
        except OSError:
            mtime = None
        if (self._schema_cache["mtime"] == mtime
                and self._schema_cache["props"] is not None):
            return self._schema_cache["props"], self._schema_cache["required"]
        schema = json.loads(self.schema_path.read_text(encoding="utf-8-sig"))
        props, required = schema.get("properties", {}), list(schema.get("required", []))
        self._schema_cache.update(mtime=mtime, props=props, required=required)
        return props, required

    def _schema_props(self) -> dict:
        try:
            props, _ = self._schema_snapshot()
        except FileNotFoundError as e:
            raise ConfigError(
                f"schema 不存在: {self.schema_path}") from e
        except json.JSONDecodeError as e:
            raise ConfigError(f"schema JSON 解析失败: {e}") from e
        return props

    def _schema_required(self) -> list[str]:
        try:
            _, required = self._schema_snapshot()
        except Exception:
            return []
        return required

    # -- 校验 + 默认值 ----------------------------------------------------
    def _validate(self, raw: dict) -> dict:
        """schema 校验：类型检查、默认值填充、required 检查。

        未识别字段不拒绝（进 _extra），兼容遗留键。
        """
        props = self._schema_props()
        required = self._schema_required()
        out: dict = {}
        extra: dict = {}

        # required 检查
        for key in required:
            if key not in raw or raw[key] in (None, ""):
                raise ConfigError(
                    f"必需配置项缺失: {key}\n"
                    f"修复：检查 config/config.json（模板见 config.example.json）")

        known = {k: v for k, v in raw.items() if k in props}
        for k, v in raw.items():
            if k not in props:
                extra[k] = v

        # 已知字段：类型校验 + 规范化（默认值也要过一遍规范化——
        # schema 里 array 的 default 是 JSON 数组，需转 frozenset/tuple；
        # object 的 default 需与用户覆盖做深合并，未覆盖键保留默认值）
        for name, spec in props.items():
            if name in known:
                val = known[name]
                if (spec.get("type") == "object" and isinstance(val, dict)
                        and isinstance(spec.get("default"), dict)):
                    val = self._deep_merge(dict(spec["default"]), val)
            elif "default" in spec:
                val = spec["default"]
            else:
                continue
            t = spec.get("type", "string")
            out[name] = self._check_value(name, val, t, spec)
        out["_extra"] = extra
        return out

    def _check_value(self, name: str, val, t: str, spec: dict):
        if t == "string":
            if val is None:
                return ""
            if not isinstance(val, str):
                raise ConfigError(
                    f"配置 {name} 应为字符串，当前为 {_type_name(type(val))}: {val!r}")
            if "minimum" in spec and len(val) < spec["minimum"]:
                raise ConfigError(f"配置 {name} 长度 < {spec['minimum']}")
            return val
        if t == "integer":
            v = _coerce_int(val, name)
            if "minimum" in spec and v < spec["minimum"]:
                raise ConfigError(
                    f"配置 {name}={v} 小于最小值 {spec['minimum']}")
            if "maximum" in spec and v > spec["maximum"]:
                raise ConfigError(
                    f"配置 {name}={v} 大于最大值 {spec['maximum']}")
            return v
        if t == "number":
            v = _coerce_number(val, name)
            if "minimum" in spec and v < spec["minimum"]:
                raise ConfigError(
                    f"配置 {name}={v} 小于最小值 {spec['minimum']}")
            if "maximum" in spec and v > spec["maximum"]:
                raise ConfigError(
                    f"配置 {name}={v} 大于最大值 {spec['maximum']}")
            return v
        if t == "boolean":
            return _coerce_bool(val, name)
        if t == "array":
            dest = frozenset if spec.get("x-dest") == "frozenset" else tuple
            items = _coerce_list(val, name, dest)
            if "minItems" in spec and len(items) < spec["minItems"]:
                raise ConfigError(
                    f"配置 {name} 至少需要 {spec['minItems']} 项")
            return items
        if t == "object":
            if val is None:
                val = {}
            if not isinstance(val, dict):
                raise ConfigError(
                    f"配置 {name} 应为对象，当前为 {_type_name(type(val))}")
            return val
        raise ConfigError(f"配置 {name} 未知类型标注 {t!r}（schema 问题）")

    # -- 路径解析（设计 4.4，阶段一只解析 L0 必需路径） ------------------
    def _resolve_paths(self, validated: dict) -> dict:
        hints = validated.get("path_search_hints") or {}
        # 必需路径：不存在即失败（fail-loud，评审已确认）
        validated["source_repo"] = resolve_path(
            validated.get("source_repo", ""), kind="source_repo",
            required=True, search_hints=hints.get("source_repo"),
            base_dir=self.base_dir)
        validated["codeagent"] = resolve_path(
            validated.get("codeagent", ""), kind="codeagent",
            required=True, search_hints=hints.get("codeagent"),
            base_dir=self.base_dir)
        # 可选路径：失败只告警不阻断（保持现有 _resolve_local_path 的宽松语义）
        for key in ("welinkbot_exe", "welinkbot_config", "codeagent_cwd",
                    "codeagent_ca_cert", "skill_path"):
            cur = (validated.get(key, "") or "").strip()
            if not cur:
                validated[key] = resolve_path(
                    cur, kind=key, required=False,
                    search_hints=hints.get(key), base_dir=self.base_dir)
                continue
            p = Path(cur)
            if not p.is_absolute():
                p = self.base_dir / p
            if p.exists():
                validated[key] = str(p)
            else:
                print(f"[配置] ⚠️ 可选路径不存在: {key}={cur}（保持原值，运行时兜底）")
        return validated

    # -- 审计（阶段四完善，阶段一先落 diff 日志） ------------------------
    def _audit(self, old: Config, new: Config) -> None:
        try:
            log_dir = self.base_dir / "logs"
            log_dir.mkdir(exist_ok=True)
            changes = {}
            for name in sorted(CONFIG_FIELD_NAMES):
                ov, nv = getattr(old, name, None), getattr(new, name, None)
                if ov != nv:
                    changes[name] = {"old": _jsonable(ov), "new": _jsonable(nv)}
            if not changes:
                return
            rec = {"ts": time.strftime("%Y-%m-%d %H:%M:%S"),
                   "event": "config_reload", "changes": changes}
            with open(log_dir / "config-audit.jsonl", "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        except OSError as e:
            print(f"[配置] 审计日志写入失败（不阻断）: {e}")

    # -- 主入口 ----------------------------------------------------------
    def load(self, *, strict: bool = True) -> Config:
        """加载 + 校验。strict=True 时必需项缺失抛 ConfigError。

        只认新结构：config/config.json（+ local.json 深合并 + secrets.json 凭据）。
        旧根目录 config.json 不读取（一次性切换，见 scripts/migrate_config.py）。
        """
        main = self.config_dir / "config.json"
        if not main.exists():
            raise ConfigError(
                f"配置不存在: {main}\n"
                f"修复：python scripts/migrate_config.py   # 从旧 config.json 生成")
        raw = self._read_json(main)

        local = self.config_dir / "local.json"
        if local.exists():
            raw = self._deep_merge(raw, self._read_json(local))

        secrets = self.config_dir / "secrets.json"
        if secrets.exists():
            # 凭据合并：secrets 优先（L0 层内物理隔离，逻辑进同一快照）
            raw = self._deep_merge(raw, self._read_json(secrets))

        validated = self._validate(raw)
        validated = self._resolve_paths(validated)
        cfg = Config(**validated, _loaded_at=time.time(), _source=str(main))
        with self._lock:
            old = self._current
            self._current = cfg
        if old is not None:
            self._audit(old, cfg)
        return cfg

    @property
    def current(self) -> Config:
        with self._lock:
            if self._current is None:
                return self.load()
            return self._current

    # -- 热加载（设计 4.2 / 阶段四 4.1） --------------------------------
    # L0 字段集合：diff 后只 WARN 不应用（连接/端口/路径无法安全热改）
    _L0_FIELDS = frozenset(
        name for name, _ in _L0_DEPLOY + _L0_SECRETS)

    def _diff_layers(self, old: Config, new: Config) -> tuple[bool, bool]:
        """返回 (l0_changed, l1_changed)。供 watch 与 /config reload 判定。"""
        l0 = l1 = False
        for name in CONFIG_FIELD_NAMES:
            if getattr(old, name, None) != getattr(new, name, None):
                if name in self._L0_FIELDS:
                    l0 = True
                else:
                    l1 = True
        return l0, l1

    def _watch_files(self) -> list[Path]:
        return [self.config_dir / n for n in
                ("config.json", "local.json", "secrets.json")]

    def check_reload(self) -> Config | None:
        """检查 mtime 变化并重载（幂等，无变化返回 None）。

        重载失败（校验错/JSON 坏）→ 打印 ERROR 并保留旧快照（不中断服务）。
        L0 变更 → 打印"需重启"WARN（不回滚快照：L0 热改本就无效，
        但新快照对后续 L1 读取无害；重启后完全生效）。
        """
        try:
            mtimes = {p: p.stat().st_mtime for p in self._watch_files()
                      if p.exists()}
        except OSError:
            return None
        if mtimes == self._mtimes:
            return None
        self._mtimes = mtimes
        try:
            cfg = self.load()
        except ConfigError as e:
            print(f"[配置] ❌ 热重载失败，保留旧快照: {e}")
            return None
        old = self._current
        if old is not None:
            l0_changed, l1_changed = self._diff_layers(old, cfg)
            if l1_changed:
                print(f"[配置] ✅ 热重载生效（L1 策略/内容已应用）")
            if l0_changed:
                print(f"[配置] ⚠️ 检测到 L0 基础设施字段变更（路径/端口/凭据）——"
                      f"需重启进程才能生效，当前进程沿用旧值")
        return cfg

    def watch(self, interval: float = 5.0) -> threading.Thread:
        """启动后台轮询线程（daemon）：mtime 变化时热重载。

        只在 enable_config_hot_reload=true 时实际重载（评审已确认 L1/L2
        全部热加载、L0 重启）。进程内只起一个线程，重复调用返回已有线程。
        """
        with self._lock:
            if self._watch_thread is not None and self._watch_thread.is_alive():
                return self._watch_thread
            t = threading.Thread(target=self._watch_loop, daemon=True,
                                 name="eabot-config-watch",
                                 kwargs={"interval": interval})
            self._watch_thread = t
            t.start()
            return t

    def _watch_loop(self, interval: float) -> None:
        # 初始化基线 mtime（首帧不算变更）
        try:
            self._mtimes = {p: p.stat().st_mtime for p in self._watch_files()
                            if p.exists()}
        except OSError:
            self._mtimes = {}
        while True:
            time.sleep(interval)
            try:
                if not self.current.get("enable_config_hot_reload", True):
                    continue
                self.check_reload()
            except Exception as e:
                # 轮询循环永不退出：任何异常都吞掉打日志
                print(f"[配置] watch 异常（继续轮询）: {type(e).__name__}: {e}")


def _jsonable(v):
    if isinstance(v, (frozenset, set, tuple)):
        return sorted(str(x) for x in v)
    if isinstance(v, Path):
        return str(v)
    return v
