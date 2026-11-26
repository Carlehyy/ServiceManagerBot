# -*- coding: utf-8 -*-
"""gateway 网关生命周期管理（T18 / DD-005）。

自 earobot.py 原位搬迁（签名与行为不变，日志文案不变）：
- _ws_port_listening：从 WS_URL 正则解析 host/port 探测端口监听；
- _cleanup_stale_gateways：启动时清理残留网关（仅 Windows、仅杀同名
  WeLinkBot_3.0.4.0.exe 且非 4080 端口 owner、任一解析失败打印不阻塞）；
- start_welinkbot：端口已监听跳过 / 未配置假设手动启动 / 无窗启动+5s 等待
  （2026-11-26：creationflags 由 DETACHED_PROCESS 改为 CREATE_NO_WINDOW，
  原因见 start_welinkbot 内注释——修复 Win11 终端委托弹窗）；
- _query_group_history：网关群历史查询（三级降级返回 []：配置不存在 →
  配置读取失败 → 请求异常/非 0 code）。

依赖方向：仅支撑域（本模块经 init() 由入口装配注入 WS_URL /
WELINKBOT_EXE / live 配置读取句柄）；禁止 import earobot（DTC-701/702）。
WS_URL / WELINKBOT_EXE 为启动期静态装配值（与原 earobot 模块级常量同语义）。
"""
import json
import os
import re
import subprocess
import time
from datetime import datetime
from pathlib import Path

# ── 装配点（earobot.py import 时注入；与原 earobot 模块级常量同源） ──
_WS_URL = "ws://127.0.0.1:4080"
_WELINKBOT_EXE = ""
_LIVE = None


def init(ws_url: str, welinkbot_exe: str, live) -> None:
    """入口装配点：注入 WS 地址、网关 exe 路径与配置读取句柄（earobot._live）。"""
    global _WS_URL, _WELINKBOT_EXE, _LIVE
    _WS_URL = ws_url
    _WELINKBOT_EXE = welinkbot_exe
    _LIVE = live


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _ws_port_listening() -> bool:
    """检测 WS 端口是否已在监听（WeLinkBot 已启动）。"""
    import socket
    host = "127.0.0.1"
    port = 4080
    m = re.match(r"ws://([^:/]+)(?::(\d+))?", _WS_URL)
    if m:
        host = m.group(1) or host
        port = int(m.group(2)) if m.group(2) else port
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(1)
    try:
        s.connect((host, port))
        s.close()
        return True
    except OSError:
        return False


def _cleanup_stale_gateways() -> int:
    """三十五章：启动时清理残留网关实例（同名进程且非 4080 端口 owner）。

    仅 Windows 生效；现场曾出现「PID 8932 残留 + 18016 活跃」双实例。
    解析 tasklist 得同名 PID 列表、netstat 得 4080 owner PID，杀掉非 owner 的
    同名进程，返回清理数。任何异常一律吞掉并打印一行（不阻塞启动）。
    """
    if os.name != "nt":
        return 0
    image = "WeLinkBot_3.0.4.0.exe"
    killed = 0
    try:
        # 4080 端口 owner（LISTENING 行最后一列为 PID）
        owner_pid = 0
        try:
            ns = subprocess.run(["netstat", "-ano"], capture_output=True,
                                text=True, encoding="utf-8", errors="replace",
                                timeout=15)
            # 优先取 LISTENING 行；netstat 状态名本地化时回退按本地地址匹配
            for line in (ns.stdout or "").splitlines():
                if ":4080" not in line or "LISTENING" not in line.upper():
                    continue
                parts = line.split()
                if parts and parts[-1].isdigit():
                    owner_pid = int(parts[-1])
                    break
            if not owner_pid:
                for line in (ns.stdout or "").splitlines():
                    parts = line.split()
                    if len(parts) >= 5 and parts[1].endswith(":4080") \
                            and parts[-1].isdigit():
                        owner_pid = int(parts[-1])
                        break
        except Exception as e:
            print(f"[{now()}] [网关清理] netstat 解析失败: "
                  f"{type(e).__name__}: {e}")
        # 同名进程 PID 列表（CSV: "映像名称","PID","会话名",...）
        pids = []
        try:
            tl = subprocess.run(
                ["tasklist", "/FI", f"IMAGENAME eq {image}",
                 "/FO", "CSV", "/NH"], capture_output=True, text=True,
                encoding="utf-8", errors="replace", timeout=15)
            for line in (tl.stdout or "").splitlines():
                m = re.match(r'"([^"]+)","(\d+)"', line.strip())
                if m and m.group(1).strip().lower() == image.lower():
                    pids.append(int(m.group(2)))
        except Exception as e:
            print(f"[{now()}] [网关清理] tasklist 解析失败: "
                  f"{type(e).__name__}: {e}")
            return 0
        for pid in pids:
            if pid == owner_pid:
                continue
            try:
                subprocess.run(["taskkill", "/PID", str(pid), "/F"],
                               capture_output=True, text=True,
                               encoding="utf-8", errors="replace", timeout=15)
                killed += 1
                print(f"[{now()}] [网关清理] 已终止残留实例 PID={pid}")
            except Exception as e:
                print(f"[{now()}] [网关清理] 终止 PID={pid} 失败: "
                      f"{type(e).__name__}: {e}")
        print(f"[{now()}] [网关清理] 同名进程={len(pids)} 端口owner={owner_pid} "
              f"清理={killed}")
    except Exception as e:
        print(f"[{now()}] [网关清理] 异常: {type(e).__name__}: {e}")
        return killed
    return killed


def start_welinkbot() -> subprocess.Popen | None:
    """启动 WeLinkBot.exe（如果配置了且存在且端口未占用）。"""
    if _ws_port_listening():
        print(f"[{now()}] WS 端口已监听，WeLinkBot 已在运行，跳过启动")
        return None
    if not _WELINKBOT_EXE or not Path(_WELINKBOT_EXE).exists():
        print(f"[{now()}] WeLinkBot.exe 未配置或不存在: {_WELINKBOT_EXE}，假设已手动启动")
        return None
    print(f"[{now()}] 启动 WeLinkBot: {_WELINKBOT_EXE}")
    try:
        # CREATE_NO_WINDOW（0x08000000）：给 exe 一个"不可见"的控制台。
        # 不用 DETACHED_PROCESS（0x8）：那是"无控制台"，exe 内部子进程要控制台时
        # 系统会新开一个，Win11 上默认终端是 Windows Terminal，控制台被委托到
        # WindowsTerminal.exe -Embedding 实例，弹出一个可见终端窗口（实测屏幕
        # 矩形 122,130-1251,765，标题为 exe 路径）。CREATE_NO_WINDOW 让内部
        # 子进程链直接继承这个不可见控制台，不会触发终端委托，全链无窗。
        # WeLinkBot 4.0.0 起是 Electron 应用：若继承 ELECTRON_RUN_AS_NODE=1
        # （Electron 宿主工具链常注入子进程），exe 会退化为纯 Node 解释器、
        # 无输出静默退出（实测 exit 0）。启动前必须剥离该变量。
        env = {k: v for k, v in os.environ.items() if k != "ELECTRON_RUN_AS_NODE"}
        proc = subprocess.Popen(
            [_WELINKBOT_EXE],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            stdin=subprocess.DEVNULL, creationflags=0x08000000,  # CREATE_NO_WINDOW
            env=env,
        )
        print(f"[{now()}] WeLinkBot 已启动 (PID={proc.pid})，等待 WS 就绪...")
        time.sleep(5)  # 等 exe 初始化 WS server
        return proc
    except Exception as e:
        print(f"[{now()}] WeLinkBot 启动失败: {e}")
        return None


def _query_group_history(group_id: str, count: int = 50,
                         timeout: int = 15) -> list:
    """三十五章：查询网关群历史消息（可选数据源，失败静默降级返回 []）。

    POST http://127.0.0.1:4084/im_query_history_message
      headers: X-Api-Secret = WeLinkBot config 的 robot_api_key
      body: {group_id, query_count, query_direction: 0}
    返回 data.respData.chatInfo 列表；任何异常/非 0 code 返回 []。
    """
    try:
        import urllib.request
        cfg_path = Path(str(_LIVE("welinkbot_config", "") or ""))
        if not cfg_path or not cfg_path.exists():
            print(f"[{now()}] [补检] 网关配置不存在，跳过历史消息: {cfg_path}")
            return []
        try:
            cfg = json.loads(cfg_path.read_text(encoding="utf-8-sig"))
            api_key = str((cfg or {}).get("robot_api_key") or "")
        except Exception as e:
            print(f"[{now()}] [补检] 网关配置读取失败: "
                  f"{type(e).__name__}: {e}")
            return []
        body = json.dumps({"group_id": str(group_id),
                           "query_count": int(count),
                           "query_direction": 0}).encode("utf-8")
        req = urllib.request.Request(
            "http://127.0.0.1:4084/im_query_history_message", data=body,
            headers={"Content-Type": "application/json",
                     "X-Api-Secret": api_key},
            method="POST")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
        code = data.get("code")
        if code not in (None, 0, "0"):
            print(f"[{now()}] [补检] 历史消息查询失败 code={code} "
                  f"msg={data.get('msg') or data.get('message') or ''}")
            return []
        resp_data = data.get("respData")
        if not isinstance(resp_data, dict):
            data_obj = data.get("data")
            resp_data = (data_obj.get("respData")
                         if isinstance(data_obj, dict) else None)
            if not isinstance(resp_data, dict):
                resp_data = data_obj if isinstance(data_obj, dict) else {}
        chat_info = resp_data.get("chatInfo")
        return chat_info if isinstance(chat_info, list) else []
    except Exception as e:
        print(f"[{now()}] [补检] 历史消息查询异常 group={group_id}: "
              f"{type(e).__name__}: {e}")
        return []
