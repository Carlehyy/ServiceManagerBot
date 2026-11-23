# -*- coding: utf-8 -*-
"""模块扫描域（T16 步序⑦b / DD-002）：WeITSM 多模块清单扫描与定期重扫。

自 earobot.py 原位搬迁（行为不变，日志文案不变）：
- WEITSM_MODULES：模块目录名 → 业务描述（供答疑 prompt 引导定位源码）；
- scan_weitsm_modules：扫描 SOURCE_REPO 各模块目录下含 .git 的一级子目录，
  增删子仓自动刷新清单（WEITSM_MODULE_REPOS 原地更新，外部共享引用不失效）；
- start_module_scanner：启动时先扫一遍，再起后台线程定期重扫（进程内只起一次）。

依赖方向：仅标准库；source_repo/扫描周期经 init() 装配注入（entry 装配期调用）；
禁止 import earobot（DTC-701/702）。
"""
import threading
import time
from datetime import datetime
from pathlib import Path

# ── 装配点（earobot.py import 时注入；eabot 不反向依赖 earobot） ──
_SOURCE_REPO = ""
_SCAN_INTERVAL = 300


def init(*, source_repo: str, scan_interval: int) -> None:
    """入口装配点：注入源码工作区根目录与扫描周期（秒）。"""
    global _SOURCE_REPO, _SCAN_INTERVAL
    _SOURCE_REPO = source_repo
    _SCAN_INTERVAL = int(scan_interval)


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


# WeITSM 多模块映射：模块目录名 → 业务描述，供答疑 prompt 引导 codeagent 按模块定位源码
WEITSM_MODULES = {
    "change_control_backend":      "WeITSM-变更管理-后端代码仓",
    "change_control_frontend":     "WeITSM-变更管理-前端代码仓",
    "engage_backend":              "WeITSM-运维管理服务-后端代码仓",
    "opsGRC-qualification_backend": "WeITSM-运维人员资质管理-后端代码仓",
    "opsGRC_orc_backend":          "WeITSM-操作风控-后端代码仓",
    "opsGRC-rom_backend":          "WeITSM-例行工作库-后端代码仓",
    "opsGRC-task_backend":         "WeITSM-作业管理-后端代码仓",
    "releaseManagement_backend":   "WeITSM-IT准入管理-后端代码仓",
    "weDeploy_backend":            "WeITSM-部署桌面-后端代码仓",
}

# 下辖代码仓清单：启动时扫描 SOURCE_REPO 各模块目录下含 .git 的一级子目录，之后由
# _module_scan_loop 定期重扫，增删子仓自动刷新 prompt 清单（无需改代码维护静态快照）
WEITSM_MODULE_REPOS: dict[str, list[str]] = {}
# 拼接成 prompt 用的模块清单文本（模块 → 业务描述 + 下辖代码仓清单）
WEITSM_MODULES_DESC = ""


def _build_modules_desc(repos_map: dict) -> str:
    lines = []
    for name, desc in WEITSM_MODULES.items():
        repos = repos_map.get(name, [])
        if repos:
            lines.append(f"- {name}/ （{desc}）：下辖 {len(repos)} 个代码仓 {'、'.join(repos)}")
        else:
            lines.append(f"- {name}/ （{desc}）：下辖代码仓待扫描确认")
    return "\n".join(lines)


def scan_weitsm_modules() -> bool:
    """扫描 SOURCE_REPO 下各模块的子代码仓（一级子目录含 .git 即算），刷新清单。
    返回是否发生变化。"""
    global WEITSM_MODULES_DESC
    if not _SOURCE_REPO or not Path(_SOURCE_REPO).is_dir():
        return False
    new_map = {}
    for mod in WEITSM_MODULES:
        mod_dir = Path(_SOURCE_REPO) / mod
        repos = []
        if mod_dir.is_dir():
            for child in sorted(mod_dir.iterdir()):
                if child.is_dir() and (child / ".git").exists():
                    repos.append(child.name)
        new_map[mod] = repos
    changed = new_map != WEITSM_MODULE_REPOS
    if changed:
        old_map = dict(WEITSM_MODULE_REPOS)
        WEITSM_MODULE_REPOS.clear()
        WEITSM_MODULE_REPOS.update(new_map)
        WEITSM_MODULES_DESC = _build_modules_desc(new_map)
        for mod in WEITSM_MODULES:
            old, new = old_map.get(mod, []), new_map[mod]
            if old != new and (old_map or old):
                added = [r for r in new if r not in old]
                removed = [r for r in old if r not in new]
                detail = []
                if added:
                    detail.append(f"新增 {added}")
                if removed:
                    detail.append(f"移除 {removed}")
                print(f"[{now()}] [模块扫描] {mod}: {'；'.join(detail)}")
        total = sum(len(v) for v in new_map.values())
        print(f"[{now()}] [模块扫描] 清单已刷新：9 模块共 {total} 个代码仓")
    return changed


def _module_scan_loop():
    """后台线程：定期重扫模块子仓，保证 prompt 清单与磁盘一致。"""
    while True:
        time.sleep(_SCAN_INTERVAL)
        try:
            scan_weitsm_modules()
        except Exception as e:
            print(f"[{now()}] [模块扫描] 失败（下个周期重试）: {type(e).__name__}: {e}")


_threading_started = False


def start_module_scanner():
    """启动模块扫描（启动时先扫一遍，再起后台线程）。进程内只起一次。"""
    global _threading_started
    if _threading_started:
        return
    _threading_started = True
    try:
        scan_weitsm_modules()
    except Exception as e:
        print(f"[{now()}] [模块扫描] 首扫失败: {type(e).__name__}: {e}")
    t = threading.Thread(target=_module_scan_loop, daemon=True, name="weitsm-module-scan")
    t.start()
