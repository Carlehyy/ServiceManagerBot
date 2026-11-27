# -*- coding: utf-8 -*-
"""本机管理 API：服务经理 Bot 后台一期。

仅监听 127.0.0.1，所有接口需 Authorization: Bearer <共享令牌>。
令牌来自环境变量 EABOT_ADMIN_TOKEN，或 eabot_config/admin_api.token
（文件不存在时自动生成，已 gitignore）。

不提供 /send 等发消息入口。PM2 操作仅允许应用 weitsmbot，且必须 confirm=true。
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import secrets
import shutil
import socket
import time
from datetime import datetime
from pathlib import Path

try:
    from aiohttp import web
except ImportError:
    web = None

from eabot.access_control import apply_global_block, validate_acl_values
from eabot.paths import DATA_FILE_DEFAULTS, LOGS_DIR_NAME, data_file_path

HOST = "127.0.0.1"
DEFAULT_PORT = 4082
TOKEN_ENV = "EABOT_ADMIN_TOKEN"
PORT_ENV = "EABOT_ADMIN_PORT"
TOKEN_FILE = "admin_api.token"
PM2_APP = "weitsmbot"
PM2_ACTIONS = frozenset({"start", "stop", "restart"})
SECRET_KEYS = frozenset({
    "agent_app_id", "agent_api_key", "ws_secret", "codehub_token",
})
LOG_SOURCES = {
    "pm-out": Path(LOGS_DIR_NAME) / "pm-out.log",
    "pm-err": Path(LOGS_DIR_NAME) / "pm-err.log",
    "data": Path(LOGS_DIR_NAME) / "data.log",
    "config-audit": Path(LOGS_DIR_NAME) / "config-audit.jsonl",
    "tool-audit": Path(LOGS_DIR_NAME) / "tool-audit.jsonl",
}
L2_ROOTS = ("prompts", "templates")
MAX_TEXT = 2 * 1024 * 1024
MAX_LOG_LINES = 1000

_BASE_DIR: Path | None = None
_LOADER = None
_TOKEN = ""
_PORT = DEFAULT_PORT


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def init(*, base_dir, loader=None, token: str | None = None, port: int | None = None) -> None:
    """装配点：earobot 启动时注入。测试可直接调用。"""
    global _BASE_DIR, _LOADER, _TOKEN, _PORT
    _BASE_DIR = Path(base_dir)
    _LOADER = loader
    if port is not None:
        _PORT = int(port)
    else:
        _PORT = int(os.environ.get(PORT_ENV, DEFAULT_PORT))
    if token:
        _TOKEN = token.strip()
    else:
        _TOKEN = load_or_create_token(_BASE_DIR / "eabot_config")


def load_or_create_token(config_dir: Path, env: dict | None = None) -> str:
    """优先环境变量，其次已有令牌文件，否则生成并写入（不把令牌打到日志）。"""
    environ = env if env is not None else os.environ
    from_env = str(environ.get(TOKEN_ENV, "") or "").strip()
    if from_env:
        return from_env
    config_dir.mkdir(parents=True, exist_ok=True)
    path = config_dir / TOKEN_FILE
    if path.exists():
        value = path.read_text(encoding="utf-8").strip()
        if value:
            return value
    value = secrets.token_urlsafe(32)
    path.write_text(value + "\n", encoding="utf-8")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    print(f"[{now()}] [管理API] 已生成共享令牌文件 {path}（已 gitignore，请勿入库）")
    return value


def _token_ok(header: str | None) -> bool:
    if not _TOKEN or not header:
        return False
    kind, _, value = header.partition(" ")
    if kind.lower() != "bearer" or not value:
        return False
    left = value.strip().encode("utf-8")
    right = _TOKEN.encode("utf-8")
    if len(left) != len(right):
        # 仍做一次 compare，降低时序差异；长度不同必然失败
        hmac.compare_digest(hashlib.sha256(left).digest(), hashlib.sha256(right).digest())
        return False
    return hmac.compare_digest(left, right)


@web.middleware
async def _auth_middleware(request, handler):
    if not _token_ok(request.headers.get("Authorization")):
        return web.json_response({"ok": False, "error": "unauthorized"}, status=401)
    return await handler(request)


def _base() -> Path:
    if _BASE_DIR is None:
        raise RuntimeError("admin_server 未 init")
    return _BASE_DIR


def _schema() -> dict:
    path = _base() / "eabot_config" / "config.schema.json"
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _field_meta(schema: dict, key: str) -> dict:
    prop = (schema.get("properties") or {}).get(key) or {}
    layer = prop.get("x-layer") or "L1"
    hot = prop.get("x-hot-reload")
    if hot is None:
        hot = layer != "L0"
    return {
        "layer": layer,
        "hotReload": bool(hot),
        "description": prop.get("description") or "",
        "type": prop.get("type"),
    }


def _data_rel(key: str) -> str:
    files = {}
    if _LOADER is not None:
        try:
            files = dict(_LOADER.current.get("data_files") or {})
        except Exception:
            files = {}
    return files.get(key) or DATA_FILE_DEFAULTS[key]


def _data_path(key: str) -> Path:
    path = data_file_path(_base(), _data_rel(key))
    _assert_inside(_base(), path)
    return path


def _assert_inside(root: Path, path: Path) -> None:
    root_r = root.resolve()
    try:
        path.resolve().relative_to(root_r)
    except ValueError as exc:
        raise PermissionError(f"路径越界: {path}") from exc


def _atomic_write_text(path: Path, text: str) -> None:
    if len(text.encode("utf-8")) > MAX_TEXT:
        raise ValueError(f"内容超过 {MAX_TEXT} 字节")
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def _read_text(path: Path) -> str:
    if not path.exists():
        return ""
    return path.read_text(encoding="utf-8")


def _load_json_file(path: Path, default):
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8"))


def _dump_json(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, indent=2) + "\n"


def _config_json_path() -> Path:
    return _base() / "eabot_config" / "config.json"


def _read_config_file() -> dict:
    path = _config_json_path()
    if not path.exists():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("config.json 必须是对象")
    return data


def _merged_config() -> dict:
    if _LOADER is not None:
        try:
            cur = _LOADER.current
            if isinstance(cur, dict):
                return dict(cur)
        except Exception:
            pass
    return _read_config_file()


def _secrets_present() -> dict:
    secrets_path = _base() / "eabot_config" / "secrets.json"
    data = {}
    if secrets_path.exists():
        try:
            loaded = json.loads(secrets_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                data = loaded
        except Exception:
            data = {}
    return {k: bool(str(data.get(k) or "").strip()) for k in SECRET_KEYS}


def _port_open(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.4)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def _pm2_argv(args: list[str]) -> list[str]:
    if os.name == "nt":
        return ["cmd", "/c", "pm2", *args]
    exe = shutil.which("pm2") or "pm2"
    return [exe, *args]


async def _run_pm2(args: list[str], timeout: float = 45.0) -> tuple[int, str, str]:
    argv = _pm2_argv(args)
    proc = await asyncio.create_subprocess_exec(
        *argv,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.communicate()
        raise TimeoutError("pm2 命令超时")
    return proc.returncode or 0, stdout.decode("utf-8", "replace"), stderr.decode("utf-8", "replace")


def _parse_weitsmbot(jlist_text: str) -> dict | None:
    try:
        apps = json.loads(jlist_text)
    except json.JSONDecodeError:
        return None
    if not isinstance(apps, list):
        return None
    for app in apps:
        if not isinstance(app, dict):
            continue
        if app.get("name") != PM2_APP:
            continue
        env = app.get("pm2_env") or {}
        monit = app.get("monit") or {}
        uptime_ms = env.get("pm_uptime")
        uptime_sec = None
        if isinstance(uptime_ms, (int, float)) and uptime_ms > 0:
            uptime_sec = max(0, int(time.time() - uptime_ms / 1000))
        return {
            "name": PM2_APP,
            "status": env.get("status"),
            "pid": app.get("pid"),
            "restarts": env.get("restart_time"),
            "uptimeSec": uptime_sec,
            "memory": monit.get("memory"),
            "cpu": monit.get("cpu"),
            "cwd": env.get("pm_cwd"),
        }
    return None


# ---------- handlers ----------

async def handle_health(_request):
    return web.json_response({"ok": True, "service": "eabot-admin", "time": now()})


async def handle_status(_request):
    pm2_info = None
    pm2_error = None
    try:
        code, out, err = await _run_pm2(["jlist"], timeout=20)
        if code == 0:
            pm2_info = _parse_weitsmbot(out)
            if pm2_info is None:
                pm2_error = "未找到 PM2 应用 weitsmbot"
        else:
            pm2_error = (err or out or f"pm2 exit {code}")[:500]
    except Exception as exc:
        pm2_error = f"{type(exc).__name__}: {exc}"

    cfg = _merged_config()
    sched = _load_json_file(_data_path("scheduler_state"), {})
    state_tasks = sched.get("tasks") if isinstance(sched, dict) else {}
    return web.json_response({
        "ok": True,
        "time": now(),
        "bot": {
            "displayName": cfg.get("bot_display_name") or "",
            "adminAcct": cfg.get("admin_acct") or "",
            "selfSender": cfg.get("self_sender") or "",
            "hotReloadEnabled": bool(cfg.get("enable_config_hot_reload", True)),
        },
        "ports": {
            "4080": _port_open(4080),
            "4081": _port_open(4081),
            "4082": _port_open(_PORT),
        },
        "pm2": pm2_info,
        "pm2Error": pm2_error,
        "scheduler": {
            "ids": list(state_tasks.keys()) if isinstance(state_tasks, dict) else [],
        },
        "pm2Note": "停止或重启 weitsmbot 可能影响 4080 WeLink 网关，确认后再操作。",
    })


async def handle_get_config(_request):
    schema = _schema()
    merged = _merged_config()
    file_cfg = _read_config_file()
    secret_flags = _secrets_present()
    # 文件中若误放凭据，也视为已配置，但不回显
    for key in SECRET_KEYS:
        if str(file_cfg.get(key) or merged.get(key) or "").strip():
            secret_flags[key] = True

    fields = {}
    keys = set(schema.get("properties") or {}) | set(file_cfg) | set(merged)
    keys.discard("_comment")
    values = {}
    for key in sorted(keys):
        meta = _field_meta(schema, key)
        fields[key] = meta
        if key in SECRET_KEYS:
            values[key] = {"secret": True, "configured": bool(secret_flags.get(key))}
        else:
            if key in merged:
                values[key] = merged[key]
            elif key in file_cfg:
                values[key] = file_cfg[key]
    local_path = _base() / "eabot_config" / "local.json"
    secrets_path = _base() / "eabot_config" / "secrets.json"
    return web.json_response({
        "ok": True,
        "note": "L1/L2 保存后约 5 秒热加载；L0（路径/端口/凭据）需重启 weitsmbot 才生效。凭据只显示是否已配置，不回显。",
        "fields": fields,
        "values": values,
        "files": {
            "config": str(_config_json_path()),
            "localPresent": local_path.exists(),
            "secretsPresent": secrets_path.exists(),
        },
    })


async def handle_put_config(request):
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "invalid json"}, status=400)
    patch = body.get("values") if isinstance(body, dict) else None
    if not isinstance(patch, dict) or not patch:
        return web.json_response({"ok": False, "error": "需要 values 对象"}, status=400)

    schema = _schema()
    props = schema.get("properties") or {}
    rejected = []
    unknown = []
    for key in patch:
        if key in SECRET_KEYS or key == "_comment":
            rejected.append(key)
        elif key not in props and key not in _read_config_file():
            unknown.append(key)
    if rejected:
        return web.json_response({
            "ok": False, "error": "不允许通过此接口读写凭据或注释字段",
            "rejected": rejected,
        }, status=400)
    if unknown:
        return web.json_response({
            "ok": False, "error": "未知配置项", "unknown": unknown,
        }, status=400)

    current = _read_config_file()
    merged_for_acl = dict(current)
    merged_for_acl.update(patch)
    acl_errors = validate_acl_values(merged_for_acl)
    if acl_errors:
        return web.json_response({
            "ok": False,
            "error": "名单冲突，未保存。同一来源下同一对象不能同时出现在白名单和黑名单里。",
            "conflicts": acl_errors,
        }, status=400)

    l0_keys = []
    for key, value in patch.items():
        meta = _field_meta(schema, key)
        if meta["layer"] == "L0" or not meta["hotReload"]:
            l0_keys.append(key)
        current[key] = value
    _atomic_write_text(_config_json_path(), _dump_json(current))
    reloaded = False
    if _LOADER is not None:
        try:
            _LOADER.check_reload()
            reloaded = True
        except Exception as exc:
            print(f"[{now()}] [管理API] check_reload 失败: {type(exc).__name__}: {exc}")
    restart_required = bool(l0_keys)
    return web.json_response({
        "ok": True,
        "restartRequired": restart_required,
        "restartKeys": l0_keys,
        "reloaded": reloaded,
        "message": ("含 L0 或需重启字段，请在「运行」页确认后重启 weitsmbot。"
                    if restart_required else "已写入。L1 字段约 5 秒内热生效。"),
    })


def _l2_path(rel: str) -> Path:
    rel = (rel or "").replace("\\", "/").lstrip("/")
    if not rel or ".." in Path(rel).parts or rel.startswith("/"):
        raise ValueError("非法路径")
    first = rel.split("/", 1)[0]
    if first not in L2_ROOTS:
        raise ValueError("只能访问 prompts/ 或 templates/")
    path = (_base() / rel).resolve()
    _assert_inside(_base() / first, path)
    if path.is_dir():
        raise ValueError("路径是目录")
    return path


async def handle_l2_list(_request):
    files = []
    for root in L2_ROOTS:
        base = _base() / root
        if not base.exists():
            continue
        for path in sorted(base.rglob("*")):
            if path.is_file():
                rel = path.relative_to(_base()).as_posix()
                files.append({"path": rel, "size": path.stat().st_size})
    return web.json_response({
        "ok": True,
        "note": "L2（prompts / templates）保存后约 5 秒热加载。",
        "files": files,
    })


async def handle_l2_get(request):
    rel = request.query.get("path") or ""
    try:
        path = _l2_path(rel)
    except (ValueError, PermissionError) as exc:
        return web.json_response({"ok": False, "error": str(exc)}, status=400)
    if not path.exists():
        return web.json_response({"ok": False, "error": "文件不存在"}, status=404)
    return web.json_response({"ok": True, "path": rel.replace("\\", "/"), "content": _read_text(path)})


async def handle_l2_put(request):
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "invalid json"}, status=400)
    rel = str((body or {}).get("path") or "")
    if "content" not in (body or {}):
        return web.json_response({"ok": False, "error": "需要 content"}, status=400)
    try:
        path = _l2_path(rel)
    except (ValueError, PermissionError) as exc:
        return web.json_response({"ok": False, "error": str(exc)}, status=400)
    if not path.exists():
        return web.json_response({"ok": False, "error": "不允许新建 L2 文件"}, status=400)
    _atomic_write_text(path, str(body.get("content") or ""))
    return web.json_response({"ok": True, "path": rel.replace("\\", "/"), "message": "已写入，约 5 秒热生效。"})


async def handle_get_faq(_request):
    review = _load_json_file(_data_path("faq_review"), [])
    return web.json_response({
        "ok": True,
        "faq": _read_text(_data_path("faq")),
        "pending": _read_text(_data_path("faq_pending")),
        "reviewCount": len(review) if isinstance(review, list) else 0,
        "review": review if isinstance(review, list) else [],
    })


async def handle_put_faq(request):
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "invalid json"}, status=400)
    if not isinstance(body, dict) or not any(k in body for k in ("faq", "pending")):
        return web.json_response({"ok": False, "error": "需要 faq 或 pending"}, status=400)
    written = []
    if "faq" in body:
        _atomic_write_text(_data_path("faq"), str(body.get("faq") or ""))
        written.append("FAQ.md")
    if "pending" in body:
        _atomic_write_text(_data_path("faq_pending"), str(body.get("pending") or ""))
        written.append("FAQ_pending.md")
    return web.json_response({"ok": True, "written": written})


async def handle_get_duty(_request):
    data = _load_json_file(_data_path("duty"), {"weeks": []})
    return web.json_response({"ok": True, "duty": data})


async def handle_put_duty(request):
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "invalid json"}, status=400)
    duty = body.get("duty") if isinstance(body, dict) else None
    if not isinstance(duty, dict):
        return web.json_response({"ok": False, "error": "需要 duty 对象"}, status=400)
    if "weeks" in duty and not isinstance(duty["weeks"], list):
        return web.json_response({"ok": False, "error": "weeks 必须是数组"}, status=400)
    _atomic_write_text(_data_path("duty"), _dump_json(duty))
    return web.json_response({"ok": True, "message": "值班表已保存。"})


async def handle_get_schedule(_request):
    tasks = _load_json_file(_data_path("tasks_system"), {})
    state = _load_json_file(_data_path("scheduler_state"), {})
    user_path = _data_path("tasks_user")
    return web.json_response({
        "ok": True,
        "tasks": tasks,
        "state": state,
        "userTasksPresent": user_path.exists(),
        "note": "一期仅允许编辑系统任务 tasks.json；scheduler_state 为运行态只读。",
    })


async def handle_put_schedule(request):
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "invalid json"}, status=400)
    tasks = body.get("tasks") if isinstance(body, dict) else None
    if not isinstance(tasks, dict):
        return web.json_response({"ok": False, "error": "需要 tasks 对象（tasks.json 完整内容）"}, status=400)
    if "tasks" in tasks and not isinstance(tasks["tasks"], list):
        return web.json_response({"ok": False, "error": "tasks.tasks 必须是数组"}, status=400)
    _atomic_write_text(_data_path("tasks_system"), _dump_json(tasks))
    return web.json_response({"ok": True, "message": "任务已保存。调度器按 tick 读取，无需为此重启。"})


async def handle_logs(request):
    source = request.query.get("source") or "pm-out"
    if source not in LOG_SOURCES:
        return web.json_response({
            "ok": False, "error": "未知日志源", "allowed": list(LOG_SOURCES),
        }, status=400)
    try:
        lines_n = int(request.query.get("lines") or 200)
    except ValueError:
        lines_n = 200
    lines_n = max(1, min(MAX_LOG_LINES, lines_n))
    path = _base() / LOG_SOURCES[source]
    _assert_inside(_base(), path)
    if not path.exists():
        return web.json_response({
            "ok": True, "source": source, "path": str(path), "missing": True,
            "content": "", "lines": 0,
        })
    text = path.read_text(encoding="utf-8", errors="replace")
    chunk = text.splitlines()
    tail = chunk[-lines_n:]
    return web.json_response({
        "ok": True,
        "source": source,
        "path": str(path),
        "missing": False,
        "totalLines": len(chunk),
        "lines": len(tail),
        "content": "\n".join(tail),
        "sources": list(LOG_SOURCES),
    })


async def handle_pm2(request):
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "invalid json"}, status=400)
    if not isinstance(body, dict) or body.get("confirm") is not True:
        return web.json_response({
            "ok": False,
            "error": "必须在界面确认后以 confirm=true 调用。停止或重启 weitsmbot 可能影响 4080 WeLink 网关。",
        }, status=400)
    if "name" in body and body.get("name") not in (None, "", PM2_APP):
        return web.json_response({
            "ok": False,
            "error": f"只允许操作 {PM2_APP}，拒绝 name={body.get('name')!r}",
        }, status=400)
    action = str(body.get("action") or "").strip().lower()
    if action not in PM2_ACTIONS:
        return web.json_response({
            "ok": False, "error": "action 必须是 start / stop / restart",
        }, status=400)
    try:
        code, out, err = await _run_pm2([action, PM2_APP], timeout=60)
    except Exception as exc:
        return web.json_response({"ok": False, "error": f"{type(exc).__name__}: {exc}"}, status=500)
    # 稍等再取状态
    await asyncio.sleep(1.2)
    status = None
    try:
        scode, sout, _ = await _run_pm2(["jlist"], timeout=20)
        if scode == 0:
            status = _parse_weitsmbot(sout)
    except Exception:
        status = None
    ok = code == 0
    return web.json_response({
        "ok": ok,
        "action": action,
        "app": PM2_APP,
        "exitCode": code,
        "stdout": (out or "")[-2000:],
        "stderr": (err or "")[-2000:],
        "pm2": status,
        "error": None if ok else ((err or out or f"pm2 exit {code}")[:500]),
    }, status=200 if ok else 500)


def build_app() -> "web.Application":
    if web is None:
        raise RuntimeError("aiohttp 未安装，无法启动管理 API")
    app = web.Application(middlewares=[_auth_middleware], client_max_size=MAX_TEXT + 65536)
    app.router.add_get("/api/admin/health", handle_health)
    app.router.add_get("/api/admin/status", handle_status)
    app.router.add_get("/api/admin/config", handle_get_config)
    app.router.add_put("/api/admin/config", handle_put_config)
    app.router.add_get("/api/admin/l2", handle_l2_list)
    app.router.add_get("/api/admin/l2-file", handle_l2_get)
    app.router.add_put("/api/admin/l2-file", handle_l2_put)
    app.router.add_get("/api/admin/faq", handle_get_faq)
    app.router.add_put("/api/admin/faq", handle_put_faq)
    app.router.add_get("/api/admin/duty", handle_get_duty)
    app.router.add_put("/api/admin/duty", handle_put_duty)
    app.router.add_get("/api/admin/schedule", handle_get_schedule)
    app.router.add_put("/api/admin/schedule", handle_put_schedule)
    app.router.add_get("/api/admin/logs", handle_logs)
    app.router.add_post("/api/admin/pm2", handle_pm2)
    return app


async def start_admin_server(*, base_dir, loader=None, token: str | None = None,
                             port: int | None = None):
    """启动管理 API；失败时记录日志并返回 None，不拖垮 bot 主进程。"""
    if web is None:
        print(f"[{now()}] [管理API] aiohttp 未安装，跳过")
        return None
    try:
        init(base_dir=base_dir, loader=loader, token=token, port=port)
        if not _TOKEN:
            print(f"[{now()}] [管理API] 无令牌，拒绝启动")
            return None
        app = build_app()
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, HOST, _PORT)
        await site.start()
        print(f"[{now()}] [管理API] 监听 http://{HOST}:{_PORT}/  （仅本机，需 Bearer 令牌）")
        return runner
    except Exception as exc:
        print(f"[{now()}] [管理API] 启动失败: {type(exc).__name__}: {exc}")
        return None
