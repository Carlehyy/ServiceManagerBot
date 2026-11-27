# -*- coding: utf-8 -*-
"""intent / handlers 子模块（T12 / DD-002，步序⑤）：意图分发 handler 族。

自 earobot.py 原位搬迁（函数签名不变，仅显式化隐式全局依赖——经 init
装配注入；行为不变，分发标签集合不变——UC002 规则 4）：
- handle_help / handle_chitchat / handle_skill_intent（codehub/onebox/wiki）；
- handle_autofix（含 _parse_autofix_args）；
- handle_watch / handle_schedule（含权限判定族）；
- handle_log_analysis（含 _extract_zip / _is_large_log_zip）；
- handle_teamwork / handle_session（含 _session_tpl/_session_render）/ handle_config；
- INTENT_HANDLERS 注册表 + resolve_handler 分发解析（earobot.handle_message
  薄委托调用；"qa" 经装配注入的 answer_question 解析）。

依赖方向：仅支撑域（eabot.session/template/config）；watcher/schedule_user
根模块经装配注入；禁止 import earobot（DTC-701）。
"""
import asyncio
import json
import os
import re
import time
from collections import namedtuple
from datetime import datetime

from eabot.config import ConfigError
from eabot.session import Scene
from eabot.template import render as _render_tpl

# ── 装配点（earobot.py import 时注入；eabot 不反向依赖 earobot） ──
_LIVE = None                      # earobot._live（热加载访问层，闭包动态解析）
_PROMPTS = None                   # earobot.PROMPTS（PromptStore 实例）
_INFO_REDLINE = None              # earobot.info_redline（信息红线）
_BASE_DIR = None                  # earobot.BASE_DIR
_ADMIN_ACCT = ""                  # earobot.ADMIN_ACCT（import 时快照）
_ASK_AGENT = None                 # earobot.ask_agent（agent 调用层）
_ASK_AGENT_RESULT = None          # earobot.ask_agent_result
_ANSWER_QUESTION = None          # earobot.answer_question（faq 域薄委托，"qa" 分发）
chitchat_scene = None            # earobot.chitchat_scene
_MAX_REPLY_LEN = None             # earobot._max_reply_len（热）
_SKILL_NAMES = {}                 # earobot.SKILL_NAMES（skill-names.json 解析产物）
_ANSWER_TIMEOUT = 600             # earobot.ANSWER_TIMEOUT（import 时快照）
_TEMPLATES_DIR = None             # earobot.TEMPLATES_DIR
_AUTOFIX_SCRIPT = None            # earobot.AUTOFIX_SCRIPT（Path）
_SOURCE_REPO = ""                 # earobot.SOURCE_REPO
_CODEAGENT = ""                   # earobot.CODEAGENT
_CODEAGENT_CA_CERT = ""           # earobot.CODEAGENT_CA_CERT
_ADMIN_ACCT_GETTER = None         # earobot._admin_acct（热）
_WATCHER = None                   # earobot.watcher（根模块，装配注入）
_SCHEDULE_USER = None             # earobot.schedule_user（根模块，装配注入）
_BOT_DISPLAY_NAME = None          # earobot._bot_display_name（热）
skey = None                      # earobot.skey（会话键路由）
_AGENT_GETTER = None              # 晚绑定：earobot.AGENT（main() 中构建）
_SESSION_STORE = None             # earobot.SESSION_STORE
_ROUTER = None                    # earobot.ROUTER（SessionRouter）
_GROUP_ID = ""                    # earobot.GROUP_ID（chat_key 兜底）
_LOG_SESSION_TTL = 600            # earobot.LOG_SESSION_TTL（import 时快照）
_LARGE_LOG_TIMEOUT = 3600         # earobot.LARGE_LOG_TIMEOUT（import 时快照）
_LARGE_LOG_ZIP_MB = 10           # earobot.LARGE_LOG_ZIP_MB（import 时快照）
_CONFIG_LOADER = None             # earobot.CONFIG_LOADER
_GROUP_IDS = None                 # earobot._group_ids（热）
_INTERNAL_GROUP_IDS = None        # earobot._internal_group_ids（热）
_PUBLIC_SENDER_MAX_ROUNDS = None  # earobot._public_sender_max_rounds（热）
_SCHEDULE_MAX_PER_USER = 10      # earobot.SCHEDULE_MAX_PER_USER（import 时快照）
_WATCH_MAX_PER_USER = 10         # earobot.WATCH_MAX_PER_USER（import 时快照）

HandlerResult = namedtuple("HandlerResult", ["answer", "from_kb", "write_kb"])


def init(*, live, prompts, info_redline, base_dir, admin_acct,
         ask_agent, ask_agent_result, answer_question, chitchat_scene_fn,
         max_reply_len, skill_names, answer_timeout, templates_dir,
         autofix_script, source_repo, codeagent, codeagent_ca_cert,
         admin_acct_getter, watcher_mod, schedule_user_mod,
         bot_display_name, skey_fn, agent_getter, session_store, router,
         group_id, log_session_ttl, large_log_timeout, large_log_zip_mb,
         config_loader, group_ids, internal_group_ids,
         public_sender_max_rounds, schedule_max_per_user,
         watch_max_per_user) -> None:
    """入口装配点：注入配置读取/模板/prompt/agent 调用等 earobot 侧依赖。"""
    global _LIVE, _PROMPTS, _INFO_REDLINE, _BASE_DIR, _ADMIN_ACCT
    global _ASK_AGENT, _ASK_AGENT_RESULT, _ANSWER_QUESTION, chitchat_scene
    global _MAX_REPLY_LEN, _SKILL_NAMES, _ANSWER_TIMEOUT, _TEMPLATES_DIR
    global _AUTOFIX_SCRIPT, _SOURCE_REPO, _CODEAGENT, _CODEAGENT_CA_CERT
    global _ADMIN_ACCT_GETTER, _WATCHER, _SCHEDULE_USER, _BOT_DISPLAY_NAME
    global skey, _AGENT_GETTER, _SESSION_STORE, _ROUTER, _GROUP_ID
    global _LOG_SESSION_TTL, _LARGE_LOG_TIMEOUT, _LARGE_LOG_ZIP_MB
    global _CONFIG_LOADER, _GROUP_IDS, _INTERNAL_GROUP_IDS
    global _PUBLIC_SENDER_MAX_ROUNDS, _SCHEDULE_MAX_PER_USER, _WATCH_MAX_PER_USER
    global HELP_TEXT
    _LIVE = live
    _PROMPTS = prompts
    _INFO_REDLINE = info_redline
    _BASE_DIR = base_dir
    _ADMIN_ACCT = admin_acct
    _ASK_AGENT = ask_agent
    _ASK_AGENT_RESULT = ask_agent_result
    _ANSWER_QUESTION = answer_question
    chitchat_scene = chitchat_scene_fn
    _MAX_REPLY_LEN = max_reply_len
    _SKILL_NAMES = skill_names
    _ANSWER_TIMEOUT = answer_timeout
    _TEMPLATES_DIR = templates_dir
    _AUTOFIX_SCRIPT = autofix_script
    _SOURCE_REPO = source_repo
    _CODEAGENT = codeagent
    _CODEAGENT_CA_CERT = codeagent_ca_cert
    _ADMIN_ACCT_GETTER = admin_acct_getter
    _WATCHER = watcher_mod
    _SCHEDULE_USER = schedule_user_mod
    _BOT_DISPLAY_NAME = bot_display_name
    skey = skey_fn
    _AGENT_GETTER = agent_getter
    _SESSION_STORE = session_store
    _ROUTER = router
    _GROUP_ID = group_id
    _LOG_SESSION_TTL = log_session_ttl
    _LARGE_LOG_TIMEOUT = large_log_timeout
    _LARGE_LOG_ZIP_MB = large_log_zip_mb
    _CONFIG_LOADER = config_loader
    _GROUP_IDS = group_ids
    _INTERNAL_GROUP_IDS = internal_group_ids
    _PUBLIC_SENDER_MAX_ROUNDS = public_sender_max_rounds
    _SCHEDULE_MAX_PER_USER = schedule_max_per_user
    _WATCH_MAX_PER_USER = watch_max_per_user
    # 能力清单在装配时一次性加载（与迁移前 earobot import 时点一致）
    HELP_TEXT = _load_help_text()


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


# ══════════════════════════════════════════════════════════
# 多能力 Handler
# ══════════════════════════════════════════════════════════

# 能力清单（阶段二外置：templates/help-text.md；缺失时退化为提示语，不阻断）
def _load_help_text() -> str:
    p = _TEMPLATES_DIR / "help-text.md"
    try:
        return p.read_text(encoding="utf-8-sig").rstrip("\n")
    except OSError:
        print(f"[{now()}] [模板] ⚠️ {p} 缺失，help 退化为提示语")
        return "（能力清单模板缺失，请检查 templates/help-text.md）"


HELP_TEXT = ""  # init 装配时加载（时点与迁移前 earobot import 一致）


def handle_help(question, context, image_path, chat_key, sender, bot):
    return HandlerResult(HELP_TEXT, from_kb=True, write_kb=False)


def handle_chitchat(question, context, image_path, chat_key, sender, bot):
    """闲聊：codeagent -p + 闲聊 prompt（外置 prompts/chitchat.md），不查 FAQ/不分析源码。"""
    prompt = _PROMPTS.get("chitchat", {
        "question": question,
        "context": context[:300],
        "info_redline": _INFO_REDLINE(chat_key),
        "send_msg_path": str(_BASE_DIR / "scripts" / "send_msg.py"),
        "example_account": _ADMIN_ACCT or "h00914276",
    })
    # MR ②：闲聊独立场景（session_chitchat_split 可热关回落 CHAT）
    answer = _ASK_AGENT(prompt, chat_key, scene=chitchat_scene(),
                       kind="chat") or "收到～"
    if len(answer) > _MAX_REPLY_LEN():
        answer = answer[:_MAX_REPLY_LEN()] + "…"
    return HandlerResult(answer, from_kb=True, write_kb=False)


def _strip_command_prefix(text: str, intent: str) -> str:
    """去掉 /codehub 等命令前缀。"""
    stripped = re.sub(rf"^/{intent}\s*", "", text.strip(), flags=re.IGNORECASE).strip()
    return stripped or text


def handle_skill_intent(intent: str, question: str, context: str, chat_key: str):
    """通用 skill handler：让 codeagent 自动调用对应 skill（外置 prompts/skill-operation.md）。"""
    skill_name = _SKILL_NAMES.get(intent, intent)
    user_cmd = _strip_command_prefix(question, intent)
    prompt = _PROMPTS.get("skill-operation", {
        "skill_name": skill_name,
        "user_cmd": user_cmd,
        "context": context[:200],
        "info_redline": _INFO_REDLINE(chat_key),
        "send_msg_path": str(_BASE_DIR / "scripts" / "send_msg.py"),
        "example_account": _ADMIN_ACCT or "h00914276",
    })
    answer = _ASK_AGENT(prompt, chat_key, scene=Scene.CHAT,
                       timeout=_ANSWER_TIMEOUT * 2, kind="chat") or "操作未能完成，请稍后再试。"
    if len(answer) > _MAX_REPLY_LEN():
        answer = answer[:_MAX_REPLY_LEN()] + "…"
    return HandlerResult(answer, from_kb=True, write_kb=False)


def handle_codehub(question, context, image_path, chat_key, sender, bot):
    return handle_skill_intent("codehub", question, context, chat_key)


def handle_onebox(question, context, image_path, chat_key, sender, bot):
    return handle_skill_intent("onebox", question, context, chat_key)


def handle_wiki(question, context, image_path, chat_key, sender, bot):
    return handle_skill_intent("wiki", question, context, chat_key)


# ══════════════════════════════════════════════════════════
# 自动修复 Handler（/autofix，顺序批处理反馈表问题）
# ══════════════════════════════════════════════════════════


def _parse_autofix_args(question: str) -> tuple[list[str], str]:
    """解析 /autofix 附带参数，返回 (传给脚本的参数列表, 给用户的说明)。

    支持：/autofix 5（本轮最多 5 条）、/autofix --row 26（只处理该行）、
    /autofix --dry-run（只分诊不回写）、/autofix --login（一次性登录 OneBox）。
    """
    text = re.sub(r"^/autofix\b|^/自动修复\b", "", question, flags=re.IGNORECASE).strip()
    args: list[str] = []
    notes: list[str] = []
    if re.search(r"--login|登录", text, flags=re.IGNORECASE):
        # 登录模式不跑修复，其它参数无意义
        return ["-LoginOnly"], "（一次性登录）"
    if re.search(r"--dry-run|-whatif|干跑", text, flags=re.IGNORECASE):
        args += ["-WhatIf"]
        notes.append("干跑")
    if re.search(r"--no-mr|不提MR", text, flags=re.IGNORECASE):
        args += ["-NoMR"]
        notes.append("不提MR")
    if re.search(r"--no-write|不回写", text, flags=re.IGNORECASE):
        args += ["-NoWrite"]
        notes.append("不回写")
    nums = [t for t in text.split() if re.fullmatch(r"\d+", t)]
    row_tok = re.search(r"--row[=\s]+(\d+)", text)
    if row_tok:
        args += ["-Row", row_tok.group(1)]
        notes.append(f"仅行 {row_tok.group(1)}")
        rest = [n for n in nums if n != row_tok.group(1)]
    else:
        rest = nums
    if rest:
        args += ["-MaxItems", rest[0]]
        notes.append(f"最多 {rest[0]} 条")
    return args, ("（" + "，".join(notes) + "）" if notes else "")


def handle_autofix(question, context, image_path, chat_key, sender, bot):
    """触发反馈表自动修复流水线。后台子进程跑 auto_fix.ps1，
    逐行读取 @@PROGRESS@@ 输出实时转群消息，不阻塞机器人主循环。"""
    if not _AUTOFIX_SCRIPT.exists():
        return HandlerResult(f"auto_fix.ps1 不存在: {_AUTOFIX_SCRIPT}", from_kb=True, write_kb=False)
    if bot is None or bot._loop is None:
        return HandlerResult("机器人实例不可用，无法启动自动修复", from_kb=True, write_kb=False)

    # 已在跑则拒绝（单实例互斥）
    if getattr(bot, "_autofix_proc", None) and bot._autofix_proc.poll() is None:
        return HandlerResult("自动修复已在进行中，请等待本轮完成（每条处理完都会实时汇报）", from_kb=True, write_kb=False)

    # 目标会话（群或私聊），进度消息发回这里
    if chat_id_is_group(chat_key):
        from eabot.conv_keys import reply_target
        reply_to = reply_target(chat_key, sender)
    else:
        reply_to = sender

    extra_args, args_note = _parse_autofix_args(question)
    cmd = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
           "-File", str(_AUTOFIX_SCRIPT),
           "-RepoDir", _SOURCE_REPO,
           "-Codeagent", _CODEAGENT,
           "-CaCert", _CODEAGENT_CA_CERT or ""] + extra_args

    import subprocess
    import threading

    def _run():
        sent_any = False
        try:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=True, encoding="utf-8", errors="replace",
                cwd=str(_BASE_DIR),
            )
            bot._autofix_proc = proc
            for line in proc.stdout:
                line = line.strip()
                if not line:
                    continue
                if line.startswith("@@PROGRESS@@"):
                    try:
                        p = json.loads(line[len("@@PROGRESS@@"):])
                        msg = p.get("msg", "")
                        if msg:
                            sent_any = True
                            asyncio.run_coroutine_threadsafe(
                                bot.send_group_message(msg, reply_to), bot._loop)
                    except Exception as e:
                        print(f"[{now()}] autofix 进度解析失败: {e}")
                else:
                    # 非 progress 行写日志（含启动/汇总）
                    print(f"[autofix] {line}")
            proc.wait()
            tail = f"自动修复进程退出（code={proc.returncode}）"
            print(f"[{now()}] {tail}")
            # 脚本内部失败已通过 stage=fail 汇报过，这里只补报没有收到任何进度的情况
            if proc.returncode != 0 and not sent_any:
                asyncio.run_coroutine_threadsafe(
                    bot.send_group_message(
                        f"⚠️ {tail}，详见日志 %TEMP%\\ea_autofix\\ 下 run_*.log", reply_to),
                    bot._loop)
        except Exception as e:
            print(f"[{now()}] autofix 执行异常: {e}")
            try:
                asyncio.run_coroutine_threadsafe(
                    bot.send_group_message(f"⚠️ 自动修复异常: {e}", reply_to), bot._loop)
            except Exception:
                pass
        finally:
            bot._autofix_proc = None

    bot._autofix_proc = None
    threading.Thread(target=_run, daemon=True, name="autofix").start()
    return HandlerResult(
        f"🚀 自动修复流水线已启动{args_note}：按行号顺序处理反馈表中"
        "「状态空 + L 列空」的问题，每条完成立即汇报"
        "（bug→修复+提MR+回写L列；非bug→跳过修复只回写结论）。\n"
        "浏览器全程在后台无窗口运行，不会弹窗；源码仓需干净并停在目标基线分支。\n"
        "首次使用或登录过期时，发送 /autofix --login 扫码登录一次即可。",
        from_kb=True, write_kb=False)


def chat_id_is_group(chat_key: str) -> bool:
    from eabot.conv_keys import is_group_key
    return is_group_key(chat_key)


# ══════════════════════════════════════════════════════════
# 定时任务 Handler（/定时）
# ══════════════════════════════════════════════════════════


def _schedule_perm(sender: str, chat_key: str) -> tuple[bool, str]:
    """权限判定：私聊任何人可建（只能发自己）；群聊仅白名单。
    （阶段四 4.2：白名单与管理员走热加载快照）"""
    if chat_id_is_group(chat_key):
        if (sender in frozenset(_LIVE("schedule_allowed", ()))
                or sender == _ADMIN_ACCT_GETTER()):
            return True, ""
        return False, (f"🤖【{_BOT_DISPLAY_NAME()}·定时】群聊中仅管理员可创建定时任务。\n"
                       "你可以私聊我创建，结果会私发给你。")
    return True, ""


# ══════════════════════════════════════════════════════════
# 消息监听 Handler（/监听）
# ══════════════════════════════════════════════════════════


def _watcher_perm(sender: str, chat_key: str) -> tuple[bool, str]:
    """监听规则会触发无人值守动作，权限比定时任务更严：
    私聊仅白名单；群聊仅白名单。默认沿用 schedule_allowed。
    （阶段四 4.2：白名单与管理员走热加载快照）
    """
    allowed = _LIVE("watcher_allowed", ()) or _LIVE("schedule_allowed", ())
    if sender in frozenset(allowed) or sender == _ADMIN_ACCT_GETTER():
        return True, ""
    return False, (f"🤖【{_BOT_DISPLAY_NAME()}·监听】监听规则会触发无人值守动作，"
                   "仅管理员可配置。如需开通请联系群主。")


def _admin_override(sender: str) -> bool:
    """管理员可跨人操作监听/定时任务。

    仅作用于命令通道（/监听、/定时），不影响 AI 写文件的权限限制。
    （阶段四 4.2：管理员账号热加载）
    """
    acct = _ADMIN_ACCT_GETTER()
    return bool(acct) and sender.lower() == acct.lower()


def _owner_scope(sender: str) -> str:
    """归属过滤值：管理员返回空串（不限归属），其他人返回自己的工号。"""
    return "" if _admin_override(sender) else sender


def handle_watch(question, context, image_path, chat_key, sender, bot):
    """监听模式：/监听 创建，/监听列表 等管理。"""
    ok, err = _watcher_perm(sender, chat_key)
    if not ok:
        return HandlerResult(err, from_kb=True, write_kb=False)

    body = re.sub(r"^/监听\s*", "", question).strip()
    low = body.lower()

    # 结果发送目标：群聊回本群；私聊发自己
    if chat_id_is_group(chat_key):
        notify = {"type": "group", "id": chat_key[2:]}
        group_id = chat_key[2:]
    else:
        notify = {"type": "private", "id": sender}
        group_id = ""

    # ── 管理命令 ──
    if body in ("列表", "list", ""):
        return HandlerResult(_WATCHER.format_watcher_list(sender),
                             from_kb=True, write_kb=False)
    if low.startswith("详情"):
        wid = body[2:].strip()
        if not wid:
            return HandlerResult("用法：/监听详情 <id>", from_kb=True, write_kb=False)
        return HandlerResult(_WATCHER.format_watcher_detail(wid, sender),
                             from_kb=True, write_kb=False)
    if low.startswith("删除") or low.startswith("delete"):
        wid = re.sub(r"^(删除|delete)", "", body, flags=re.I).strip()
        if not wid:
            return HandlerResult("用法：/监听删除 <id>", from_kb=True, write_kb=False)
        gone = _WATCHER.remove_watcher(wid, _owner_scope(sender))
        return HandlerResult(f"✅ 已删除 `{wid}`" if gone
                             else f"未找到监听规则 `{wid}`（或不属于你）",
                             from_kb=True, write_kb=False)
    if low.startswith("暂停") or low.startswith("pause"):
        wid = re.sub(r"^(暂停|pause)", "", body, flags=re.I).strip()
        hit = _WATCHER.set_enabled(wid, _owner_scope(sender), False)
        return HandlerResult(f"⏸ 已暂停 `{wid}`" if hit else f"未找到 `{wid}`",
                             from_kb=True, write_kb=False)
    if low.startswith("恢复") or low.startswith("resume"):
        wid = re.sub(r"^(恢复|resume)", "", body, flags=re.I).strip()
        hit = _WATCHER.set_enabled(wid, _owner_scope(sender), True)
        return HandlerResult(f"▶️ 已恢复 `{wid}`" if hit else f"未找到 `{wid}`",
                             from_kb=True, write_kb=False)

    # ── 创建 ──（裸 /监听 走上方「列表」分支返回 list_empty+示例，无独立 usage 文案）

    mine = _WATCHER.list_watchers(sender)
    max_rules = int(_LIVE("watcher_max_per_user", _WATCH_MAX_PER_USER) or 10)
    if len(mine) >= max_rules:
        try:
            txt = _render_tpl(_WATCHER._watcher_tpl("limit_exceeded"), {
                "count": len(mine), "limit": max_rules})
            return HandlerResult(txt, from_kb=True, write_kb=False)
        except Exception:
            pass
        return HandlerResult(
            f"你已有 {len(mine)} 条监听规则，上限 {max_rules} 条。"
            "请先用 /监听删除 <id> 清理。", from_kb=True, write_kb=False)

    plan = _WATCHER.parse_watcher(body, group_id)
    if not plan.get("ok"):
        try:
            txt = _render_tpl(_WATCHER._watcher_tpl("parse_failed"), {
                "bot_display_name": _BOT_DISPLAY_NAME(),
                "ambiguity": plan.get("ambiguity", "")})
            return HandlerResult(txt, from_kb=True, write_kb=False)
        except Exception:
            pass
        return HandlerResult(
            f"🤖【{_BOT_DISPLAY_NAME()}·监听】没能理解这个触发规则：{plan.get('ambiguity')}\n"
            "请说清楚：谁（可省略）、说什么关键词、命中后做什么。",
            from_kb=True, write_kb=False)

    _WATCHER.stash_pending(chat_key, plan, sender, group_id, notify)
    return HandlerResult(_WATCHER.format_preview(plan, group_id),
                         from_kb=True, write_kb=False)


# 待确认阶段的三种批复：确认 / 取消 / 修改（修改必须带内容，裸"修改"也算）
_VERDICT_YES = ("是", "是的", "对", "对的对的", "好", "好的", "行", "可以", "同意",
                "确认", "创建", "yes", "y", "ok", "通过")
_VERDICT_NO = ("否", "取消", "不", "不要", "不用", "算了", "算了不用了",
               "no", "n", "cancel")
_MODIFY_RE = re.compile(r"^(修改|改一下|调整|revise|edit|modify)\b", re.I)


def _pending_verdict(text: str) -> str:
    """判断这条消息是不是对"待确认任务/规则"的批复。

    返回 "yes" / "no" / "modify"，不是批复返回空串。
    只认明确的短批复，避免待确认期间把正常提问也吞掉。
    """
    v = re.sub(r"^[@\s]+", "", text.strip()).strip()
    if not v or len(v) > 200:
        return ""
    low = v.lower()
    if _MODIFY_RE.match(low):
        return "modify"
    core = low.strip("。.!！~ ")
    if core in _VERDICT_YES:
        return "yes"
    if core in _VERDICT_NO:
        return "no"
    return ""


def handle_schedule(question, context, image_path, chat_key, sender, bot):
    """定时任务：创建 / 列表 / 详情 / 删除 / 暂停 / 恢复。"""
    ok, err = _schedule_perm(sender, chat_key)
    if not ok:
        return HandlerResult(err, from_kb=True, write_kb=False)

    body = re.sub(r"^/定时\s*", "", question).strip()
    low = body.lower()

    # 结果发送目标：私聊发自己；群聊发本群
    if chat_id_is_group(chat_key):
        receiver = {"type": "group", "id": chat_key[2:]}
    else:
        receiver = {"type": "private", "id": sender}

    # ── 管理命令 ──
    if body in ("列表", "list", ""):
        return HandlerResult(_SCHEDULE_USER.format_task_list(sender),
                             from_kb=True, write_kb=False)
    if low.startswith("详情"):
        tid = body[2:].strip()
        if not tid:
            return HandlerResult("用法：/定时详情 <id>", from_kb=True, write_kb=False)
        return HandlerResult(_SCHEDULE_USER.format_task_detail(sender, tid),
                             from_kb=True, write_kb=False)
    if low.startswith("删除") or low.startswith("delete"):
        tid = re.sub(r"^(删除|delete)", "", body, flags=re.I).strip()
        if not tid:
            return HandlerResult("用法：/定时删除 <id>", from_kb=True, write_kb=False)
        gone = _SCHEDULE_USER.remove_task(tid, sender)
        msg = f"✅ 已删除 `{tid}`" if gone else f"未找到任务 `{tid}`（或不属于你）"
        return HandlerResult(msg, from_kb=True, write_kb=False)
    if low.startswith("暂停") or low.startswith("pause"):
        tid = re.sub(r"^(暂停|pause)", "", body, flags=re.I).strip()
        hit = _SCHEDULE_USER.set_enabled(tid, sender, False)
        msg = f"⏸ 已暂停 `{tid}`" if hit else f"未找到 `{tid}`"
        return HandlerResult(msg, from_kb=True, write_kb=False)
    if low.startswith("恢复") or low.startswith("resume"):
        tid = re.sub(r"^(恢复|resume)", "", body, flags=re.I).strip()
        hit = _SCHEDULE_USER.set_enabled(tid, sender, True)
        msg = f"▶️ 已恢复 `{tid}`" if hit else f"未找到 `{tid}`"
        return HandlerResult(msg, from_kb=True, write_kb=False)

    # ── 创建 ──
    if not body:
        return HandlerResult(
            f"🤖【{_BOT_DISPLAY_NAME()}·定时】\n"
            "创建：直接说时间 + 要做什么，例如\n"
            "  @我 每天 9 点看看有没有待我检视的 MR\n"
            "管理：/定时列表｜/定时详情 <id>｜/定时暂停 <id>｜"
            "/定时恢复 <id>｜/定时删除 <id>",
            from_kb=True, write_kb=False)

    mine = _SCHEDULE_USER.list_user_tasks(sender)
    if len(mine) >= _SCHEDULE_MAX_PER_USER:
        return HandlerResult(
            f"你已有 {len(mine)} 个定时任务，上限 {_SCHEDULE_MAX_PER_USER} 个。"
            "请先用 /定时删除 <id> 清理。", from_kb=True, write_kb=False)

    plan = _SCHEDULE_USER.parse_schedule(body)
    if not plan.get("ok"):
        return HandlerResult(
            f"🤖【{_BOT_DISPLAY_NAME()}·定时】没能理解这个时间描述：{plan.get('ambiguity')}\n"
            "请说得更明确些，例如「每天 9 点」「每周一 10 点」「每 2 小时」。",
            from_kb=True, write_kb=False)

    _SCHEDULE_USER.stash_pending(chat_key, plan, sender, receiver)
    return HandlerResult(_SCHEDULE_USER.format_preview(plan, receiver),
                         from_kb=True, write_kb=False)


# ══════════════════════════════════════════════════════════
# 定时任务 Handler（自然语言创建 + 管理）
# ══════════════════════════════════════════════════════════


def _schedule_receiver(chat_key: str, sender: str) -> dict:
    """定时任务结果的投递目标。

    群聊 → 回本群；私聊 → 只发给自己（决策：私聊建任务只能发创建者）。
    """
    if chat_id_is_group(chat_key):
        return {"type": "group", "id": chat_key[2:]}
    return {"type": "private", "id": sender}


def _schedule_allowed(chat_key: str, sender: str) -> tuple[bool, str]:
    """群聊仅白名单可建；私聊任何人都可以（但只能发给自己）。
    （阶段四 4.2：白名单热加载）"""
    if not chat_id_is_group(chat_key):
        return True, ""
    if sender in frozenset(_LIVE("schedule_allowed", ())):
        return True, ""
    return False, ("定时任务在群聊中仅限管理员创建。"
                   "你可以私聊我创建，结果只会发给你自己。")


# ══════════════════════════════════════════════════════════
# 日志分析 Handler
# ══════════════════════════════════════════════════════════


def _extract_zip(zip_path: str) -> str:
    """解压 zip 到临时目录，返回目录路径。失败返回空字符串。

    下载文件可能是"边写边返回"（写盘延迟），解压失败时短重试几次扛过窗口。
    """
    import zipfile
    import tempfile
    last_err = None
    for attempt in range(3):
        try:
            extract_dir = tempfile.mkdtemp(prefix="log_analysis_")
            with zipfile.ZipFile(zip_path, "r") as zf:
                zf.extractall(extract_dir)
            print(f"[{now()}] 日志包已解压: {zip_path} → {extract_dir}")
            return extract_dir
        except Exception as e:
            last_err = e
            print(f"[{now()}] 解压失败(第{attempt + 1}/3次): {e}")
            time.sleep(2)
    return ""


def _is_large_log_zip(path: str, extract_dir: str = "") -> bool:
    """日志包是否算"大"（决定超时与提示语）。

    判断依据取两者较大：压缩包大小、解压后总大小。日志文本压缩比高，
    小 zip 解压后可能上 10MB，只看 zip 会误判成小包导致超时。
    解压目录未提供或计算失败时退回只看 zip。
    """
    if not path or not path.lower().endswith(".zip"):
        return False
    size_mb = 0.0
    try:
        size_mb = os.path.getsize(path) / 1048576
    except OSError:
        pass
    if extract_dir:
        try:
            total = 0
            for root, _dirs, names in os.walk(extract_dir):
                for n in names:
                    try:
                        total += os.path.getsize(os.path.join(root, n))
                    except OSError:
                        pass
            size_mb = max(size_mb, total / 1048576)
        except Exception:
            pass
    return size_mb > _LARGE_LOG_ZIP_MB


def handle_log_analysis(question, context, image_path, chat_key, sender, bot):
    """日志分析：下载的 zip 自动解压，传路径让 LLM 自行读取分析。
    每次 /日志分析+文件 开新 session，后续追问复用同一 session。
    大日志包（>10MB）放宽超时到 30 分钟。
    """
    ck = chat_key or f"g:{_GROUP_ID}"
    has_command = bool(re.match(r"^/(日志分析|log)\b", question.strip(), re.IGNORECASE))

    # 判断是首次分析还是后续追问。
    # 必须问 agent 层：会话 id 带 backend 前缀（sdk:/print:），直接读 STATE 拿不到。
    # MR ②：log 场景 key 走 router（tier 固化；无轮换——log 会话由 TTL 管理）
    log_key = skey(ck, Scene.LOG)
    is_followup = False
    agent = _AGENT_GETTER() if _AGENT_GETTER else None
    has_session = bool(agent and agent.has_session(log_key))
    if has_session and agent.session_age(log_key) < _LOG_SESSION_TTL:
        is_followup = not has_command  # 有命令前缀 = 新分析，无命令 = 追问
    elif has_session:
        agent.drop_session(log_key)                        # 过期清理

    if has_command:
        user_cmd = re.sub(r"^/(日志分析|log)\s*", "", question.strip(), flags=re.IGNORECASE).strip()
        if not user_cmd:
            user_cmd = "请分析日志中的异常和问题根因"
    else:
        user_cmd = question.strip()
        if not user_cmd:
            user_cmd = "请继续分析"

    attachment_hint = ""
    extract_dir = ""  # 无 zip 时保持空，供后面判断超时用
    if image_path:
        if image_path.lower().endswith(".zip"):
            extract_dir = _extract_zip(image_path)
            if extract_dir:
                attachment_hint = (
                    f"用户上传了一个日志压缩包，已解压到：{extract_dir}\n"
                    f"**重点关注 debug/ 下的 .txt 和 projects/ 下的 .jsonl。**\n"
                    f"**建议优先看时间更新的文件（文件名含日期如 2026-10-27，越新越优先），"
                    f"旧日志（如 10-21/10-22）需要时再看。**\n"
                    f"- debug/*.txt — 调试日志（关注 ERROR/WARN/异常堆栈/启动失败/鉴权）\n"
                    f"- projects/*.jsonl — 会话记录（关注工具调用链、assistant 回复、last-prompt）\n"
                    f"- projects/*/observability/obs.jsonl — 可观测性事件（context-prune、token 用量）\n"
                    f"可以先用 Bash `find {extract_dir} -type f` 列出文件（含大小和修改时间），"
                    f"据此从最相关的文件入手分析。\n\n"
                )
            else:
                attachment_hint = f"用户上传了一个 zip 文件但解压失败，原始文件路径：{image_path}\n请用 Read 工具尝试读取。\n\n"
        else:
            attachment_hint = f"用户上传了日志截图，文件路径：{image_path}\n请用 Read 工具查看图片内容并分析。\n\n"

    # prompt 外置（阶段二）：prompts/log-analysis.md / log-analysis-followup.md
    if is_followup:
        prompt = _PROMPTS.get("log-analysis-followup", {
            "user_cmd": user_cmd,
            "info_redline": _INFO_REDLINE(chat_key),
        })
    else:
        prompt = _PROMPTS.get("log-analysis", {
            "user_cmd": user_cmd,
            "attachment_hint": attachment_hint,
            "info_redline": _INFO_REDLINE(chat_key),
            "send_msg_path": str(_BASE_DIR / "scripts" / "send_msg.py"),
        })

    # 大日志包（压缩包或解压后 >10MB）给足 30 分钟；小包沿用原超时
    timeout = (_LARGE_LOG_TIMEOUT if _is_large_log_zip(image_path, extract_dir)
               else _ANSWER_TIMEOUT * 3)

    # 会话键带 log: 前缀，与群答疑上下文隔离；会话落 state.json，重启后可继续追问
    if not is_followup and agent:
        agent.drop_session(log_key)          # 新分析 = 强制新会话（含内存缓存）
    res = _ASK_AGENT_RESULT(prompt, chat_key=log_key, timeout=timeout, kind="log")

    answer = (res.text if res.ok else "") or "日志分析未能完成，请稍后再试。"
    return HandlerResult(answer, from_kb=True, write_kb=False)


def handle_teamwork(question, context, image_path, chat_key, sender, bot):
    """协作模式：/teamwork 进入后，后续消息直接对接 codeagent，不走意图路由。
    每次 /teamwork 开新 session，后续追问复用同一 session。
    """
    ck = chat_key or f"g:{_GROUP_ID}"
    info = bot._teamwork_sessions.get(ck) if bot else None

    # 判断是首次进入（session_id 为空）还是后续追问
    is_first = not (info and info.get("session_id"))

    # 提取实际消息内容
    if is_first:
        user_msg = _strip_command_prefix(question, "teamwork")
    else:
        user_msg = question.strip()
    if not user_msg:
        user_msg = "请开始。"

    if is_first:
        # 首次：开新 session（prompt 外置阶段二：prompts/teamwork.md）
        task_desc = info.get("task", "") if info else ""
        if task_desc:
            intro_line = f"群成员发起了以下任务：{task_desc}"
        else:
            intro_line = f"群成员说：{user_msg}"
        prompt = _PROMPTS.get("teamwork", {
            "intro_line": intro_line,
            "context": context[:200],
            "info_redline": _INFO_REDLINE(chat_key),
            "send_msg_path": str(_BASE_DIR / "scripts" / "send_msg.py"),
        })
        # MR ②：teamwork 场景 key 走 router（topic 槽可轮换——协作换任务=换话题）
        tw_key = skey(ck, Scene.TEAMWORK)
        res = _ASK_AGENT_RESULT(prompt, chat_key=tw_key, timeout=_ANSWER_TIMEOUT * 3,
                               kind="teamwork")
        if res.ok and bot:
            bot._teamwork_sessions[ck]["session_id"] = res.session_id
            bot._save_teamwork_state()
            print(f"[{now()}] 协作新会话: {ck} → {res.session_id}")
        answer = res.text if res.ok else ""
    else:
        # 追问：复用同一会话（prompt 外置阶段二：prompts/teamwork-followup.md）
        tw_key = skey(ck, Scene.TEAMWORK)
        prompt = _PROMPTS.get("teamwork-followup", {"user_msg": user_msg})
        res = _ASK_AGENT_RESULT(prompt, chat_key=tw_key, timeout=_ANSWER_TIMEOUT * 3,
                               kind="teamwork")
        # 会话失效已由 agent_client 内部重建一次；仍失败则清空状态让下次重开
        if not res.ok and res.error in ("http_404", "session_lost"):
            agent = _AGENT_GETTER() if _AGENT_GETTER else None
            if agent:
                agent.drop_session(tw_key)
            bot._teamwork_sessions[ck]["session_id"] = ""
            bot._save_teamwork_state()
        if bot and ck in bot._teamwork_sessions:
            bot._teamwork_sessions[ck]["ts"] = time.time()
            bot._save_teamwork_state()
        answer = res.text if res.ok else ""

    answer = answer or "协作处理未能完成，请稍后再试。"
    if len(answer) > _MAX_REPLY_LEN():
        answer = answer[:_MAX_REPLY_LEN()] + "…"
    return HandlerResult(answer, from_kb=True, write_kb=False)


def _unpack_result(r):
    """兼容旧 2-tuple 和新 HandlerResult。"""
    if isinstance(r, HandlerResult):
        return r.answer, r.from_kb, r.write_kb
    return r[0], r[1], True


# 意图 → handler 名注册表（标签集合不变——UC002 规则 4；
# "qa" 经装配注入的 answer_question（faq 域薄委托）解析）
INTENT_HANDLERS = {
    "help": "handle_help",
    "config": "handle_config",
    "session": "handle_session",
    "chitchat": "handle_chitchat",
    "codehub": "handle_codehub",
    "onebox": "handle_onebox",
    "wiki": "handle_wiki",
    "teamwork": "handle_teamwork",
    "log_analysis": "handle_log_analysis",
    "autofix": "handle_autofix",
    "schedule": "handle_schedule",
    "watch": "handle_watch",
    "qa": "answer_question",
}


def resolve_handler(name: str):
    """按注册表名解析 handler（earobot.handle_message 薄委托调用点）。

    本模块内的 handler 直接取模块命名空间；"qa"（answer_question，
    faq 域薄委托）经装配注入的引用解析。
    """
    if name == "answer_question":
        return _ANSWER_QUESTION
    return globals()[name]


# ── MR ② 阶段 C：/会话 命令族（设计 3.5；模板 session-formats.json） ──

_SESSION_TPL_CACHE: dict | None = None
_SESSION_TPL_MTIME: float = -1.0


def _session_tpl(key: str) -> str:
    """读 templates/session-formats.json 文案（mtime 缓存，热生效）。"""
    global _SESSION_TPL_CACHE, _SESSION_TPL_MTIME
    p = _BASE_DIR / "templates" / "session-formats.json"
    try:
        mtime = p.stat().st_mtime
    except OSError:
        return ""
    if _SESSION_TPL_CACHE is None or _SESSION_TPL_MTIME != mtime:
        try:
            _SESSION_TPL_CACHE = json.loads(p.read_text(encoding="utf-8-sig"))
            _SESSION_TPL_MTIME = mtime
        except Exception as e:
            print(f"[{now()}] [模板] session-formats.json 加载失败: {e}")
            _SESSION_TPL_CACHE, _SESSION_TPL_MTIME = {}, mtime
    return _SESSION_TPL_CACHE.get(key, "") or ""


def _session_render(key: str, **ctx) -> str:
    """渲染会话命令文案；模板缺失/渲染失败退化纯文本（不吞内容）。"""
    tpl = _session_tpl(key)
    if tpl:
        try:
            return _render_tpl(tpl, ctx)
        except Exception as e:
            print(f"[{now()}] [模板] session {key} 渲染失败({e})，退化纯文本")
    return f"[{key}] " + " ".join(str(v) for v in ctx.values())


def handle_session(question, context, image_path, chat_key, sender, bot):
    """/会话 命令族（MR ② 设计 3.5，评审定案：新话题/切槽全员、重置管理员或发起人）。

    /会话 / /会话列表   → 本会话点的会话清单（场景×话题×活跃时间）
    /新话题             → rotate（历史切断，旧槽保留可切回）
    /会话切 <tN>        → 切回话题槽
    /会话重置           → drop 当前 chat 会话（下一条消息重建）
    """
    ck = chat_key or f"g:{_GROUP_ID}"
    q = question.strip()

    # /新话题
    if q.startswith("/新话题"):
        if not _LIVE("session_topic_enabled", True):
            return HandlerResult(_session_render("topic_disabled"),
                                 from_kb=True, write_kb=False)
        topic = _ROUTER.rotate_topic(ck, Scene.CHAT)
        return HandlerResult(
            _session_render("topic_rotated", topic=topic),
            from_kb=True, write_kb=False)

    body = re.sub(r"^/会话(列表)?\s*", "", q).strip()

    # /会话切 <tN>
    if body.startswith("切"):
        arg = body[1:].strip()
        if not _LIVE("session_topic_enabled", True):
            return HandlerResult(_session_render("topic_disabled"),
                                 from_kb=True, write_kb=False)
        if _ROUTER.switch_topic(ck, Scene.CHAT, arg):
            return HandlerResult(
                _session_render("topic_switched", topic=arg),
                from_kb=True, write_kb=False)
        return HandlerResult(
            _session_render("topic_invalid", topic=arg or "?",
                            max=int(_LIVE("session_topic_max", 5) or 5)),
            from_kb=True, write_kb=False)

    # /会话重置
    if body.startswith("重置"):
        key = skey(ck, Scene.CHAT)
        if not _admin_override(sender):
            # 发起人判定：会话元数据里没有"发起人"概念（群会话是公共记忆），
            # 保守处理——非管理员一律拒绝（评审定案"管理员或发起人"中
            # 发起人仅适用私聊场景：私聊里 sender 即发起人）
            from eabot.conv_keys import is_dm_key, normalize_id, person_id_from_key
            # 新模型下群会话也是一人一场所，发起人可重置自己的会话；
            # 旧版整群共用键 g:{群} 仍仅管理员可重置。
            person = person_id_from_key(ck)
            if not (is_dm_key(ck) or (person and normalize_id(sender) == person)):
                return HandlerResult(_session_render("reset_denied"),
                                     from_kb=True, write_kb=False)
        agent = _AGENT_GETTER() if _AGENT_GETTER else None
        if agent:
            agent.drop_session(key)
        _SESSION_STORE.drop(key)
        return HandlerResult(
            _session_render("reset_done", session_key=key),
            from_kb=True, write_kb=False)

    # /会话 或 /会话列表（默认）——列本会话点
    rows = _ROUTER.list_sessions(ck)
    if not rows:
        return HandlerResult(
            _session_render("list_empty", bot_display_name=_BOT_DISPLAY_NAME()),
            from_kb=True, write_kb=False)
    lines = [_session_render("list_header",
                             bot_display_name=_BOT_DISPLAY_NAME(),
                             count=len(rows))]
    cur_topic = _ROUTER.current_topic(ck, Scene.CHAT)
    for r in rows[:10]:
        updated = time.strftime(
            "%m-%d %H:%M",
            time.localtime(r.get("updated_at") or 0)) if r.get("updated_at") else "-"
        mark = " ←当前" if (r["scene"] == "chat" and r["topic"] == cur_topic) else ""
        lines.append(_session_render(
            "list_item", scene=r["scene"], scope=r["scope"], tier=r["tier"],
            topic=r["topic"] + mark, updated=updated))
    lines.append(_session_render("list_footer"))
    return HandlerResult("\n".join(lines), from_kb=True, write_kb=False)


def handle_config(question, context, image_path, chat_key, sender, bot):
    """管理员运维命令（阶段四 4.4）：手动触发配置重载 + 当前生效值速览。

    仅管理员（admin_acct）可用；非管理员一律拒绝并提示。
    /config            → 立即热重载（等价于 watch 线程的下个周期）
    /config show       → 显示关键 L1 字段当前生效值
    """
    if not _admin_override(sender):
        return HandlerResult(f"🤖【{_BOT_DISPLAY_NAME()}】/config 仅管理员可用",
                             from_kb=True, write_kb=False)
    body = re.sub(r"^/config\b|^/配置\b", "", question, flags=re.IGNORECASE).strip().lower()
    if body.startswith("show") or body.startswith("查看"):
        cfg = _CONFIG_LOADER.current
        lines = [
            f"🤖【{_BOT_DISPLAY_NAME()}】当前生效配置（L1）",
            f"  group_id: {cfg['group_id']}",
            f"  group_ids: {len(_GROUP_IDS())} 个群",
            f"  internal_group_ids: {len(_INTERNAL_GROUP_IDS())} 个群",
            f"  bot_display_name: {_BOT_DISPLAY_NAME()}",
            f"  admin_acct: {_ADMIN_ACCT_GETTER()}",
            f"  max_reply_len: {_MAX_REPLY_LEN()}",
            f"  public_sender_max_rounds: {_PUBLIC_SENDER_MAX_ROUNDS()}",
            f"  enable_config_hot_reload: {cfg.get('enable_config_hot_reload', True)}",
            f"  _loaded_at: {time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(cfg._loaded_at or 0))}",
        ]
        return HandlerResult("\n".join(lines), from_kb=True, write_kb=False)
    cfg = _CONFIG_LOADER.check_reload()
    if cfg is None:
        # 再跑一次 load 强制刷新（mtime 无变化时 check_reload 返回 None）
        try:
            cfg = _CONFIG_LOADER.load()
            return HandlerResult(f"🤖【{_BOT_DISPLAY_NAME()}】配置已重载（内容无变化）",
                                 from_kb=True, write_kb=False)
        except ConfigError as e:
            return HandlerResult(f"🤖【{_BOT_DISPLAY_NAME()}】重载失败：{e}",
                                 from_kb=True, write_kb=False)
    return HandlerResult(f"🤖【{_BOT_DISPLAY_NAME()}】配置已热重载（L1 已生效；L0 变更需重启）",
                         from_kb=True, write_kb=False)
