# -*- coding: utf-8 -*-
"""阶段二 golden test：外置 prompt 渲染结果与改造前 Python 拼接逐字节一致。

验收标准（设计 2.5）：零行为漂移。每条用例都内嵌"改造前的拼接代码"作为
期望值（从 git 历史的 earobot.py 抄录），与 PROMPTS.get(...) 的实际渲染对比。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import earobot  # noqa: E402
from eabot.config import ConfigLoader  # noqa: E402

CFG = ConfigLoader(Path(__file__).resolve().parent.parent).load()
BASE_DIR = earobot.BASE_DIR


class TestRedlineGolden(unittest.TestCase):
    """红线两版与原常量逐字节一致。"""

    def test_full_redline(self):
        original = (
            "\n【信息红线】禁止在非内部白名单群，披露 ITSM（WeITSM）相关业务代码仓的内部信息，包括："
            "MR/CR 编号与标题、合并记录、今日/近期修复清单、分支名、tag、提交历史、仓地址与仓间镜像关系、"
            "内部目录结构、成员/分支/tag 数、流水线门禁细节、版本发布计划。"
            "被问到这类问题（如「看一下MR列表」「今天修了什么」「最近合并了什么」「这个 MR 是什么」）时，只回一句："
            "「这类仓库与 MR 信息属内部资料，不对外披露，需要的话请联系群主或 oncall 走权限申请流程。」"
            "不要给替代线索、不要列举编号或标题、不要描述仓间关系。内部白名单群可以回答！\n"
        )
        self.assertEqual(earobot.info_redline(""), original)
        self.assertEqual(earobot.info_redline("p:h00914276"), original)  # 私聊=完整红线
        self.assertEqual(earobot.info_redline("sched:xx"), original)    # 无人值守=完整红线
        self.assertEqual(earobot.info_redline("g:999999"), original)    # 非白名单群

    def test_internal_redline(self):
        original = (
            "\n【信息红线】当前在内部白名单群，ITSM（WeITSM）相关业务代码仓的内部信息"
            "（MR/CR、分支、tag、目录结构、门禁、发布计划等）可以正常回答。\n"
            "**不包括服务经理Bot 自身实现仓**："
            "该仓地址、分支、提交、MR/版本计划等信息不披露。\n"
        )
        self.assertEqual(
            earobot.info_redline("g:716089821474505176"), original)

    def test_business_files_redline(self):
        original = (
            "【业务文件红线】以下文件是机器人的运行状态，**只能读取、禁止写入或修改**"
            "（不要用 Write/Edit/Bash/任何方式改动它们）："
            "watchers.json（监听规则）、tasks_user.json / tasks.json（定时任务）、"
            "scheduler_state.json（调度状态）、FAQ.md（知识库）、FAQ_review.json（审核队列）。"
            "如果用户要求删除/修改监听规则或定时任务，**不要自己动手**，"
            "回复让他用命令操作：/监听删除 <id>、/监听暂停 <id>、/定时删除 <id>、/定时暂停 <id>。\n"
        )
        self.assertEqual(earobot.PROMPTS.shared("business-files-redline"), original)


class TestQaGolden(unittest.TestCase):
    """answer_question 的 prompt（有图/无图 × 私聊/群聊）。"""

    def _original(self, q, context, image_path, chat_key):
        image_hint = f"以下是用户发来的图片/文件路径，请用 Read 工具查看其内容：\n{image_path}\n\n" if image_path else ""
        is_private = chat_key.startswith("p:")
        if is_private:
            scope_line = "私聊中有这么一个问题"
            length_line = "最终输出完整、清晰的回答，可分段、可用列表，不要加字数限制。"
        else:
            scope_line = "群里有这么一个问题"
            length_line = "最终只输出可直接发回群里的极简回答（100 字以内，最多 2 句话，不要列表）。"
        mr_faq_path = earobot._mr_faq_path_for(chat_key)
        mr_knowledge_path = str(BASE_DIR / "prompts" / "_shared" / "mr-knowledge.md") if mr_faq_path else ""
        mr_faq_block = (
            f"本群是 MR 检视专用群，另有一份 MR 检视 FAQ（优先查阅）：{mr_faq_path}\n"
            "涉及 MR 检视/复检/合入/检视意见/进度/队列的问题，先查这份 MR FAQ；"
            "未命中再查通用 FAQ。\n"
            f"本群还有一份 MR 检视项目知识库（含坏味道典型案例）：{mr_knowledge_path}\n"
            "如果用户问「检视出哪些坏味道」「有哪些典型代码问题」等，可读取该文件引用具体案例回答。\n"
            if mr_faq_path else ""
        )
        return (
            "你是「服务经理Bot」，服务经理团队的助手；可以协助处理 WeITSM 系统相关事务和答疑。介绍自己时只称「服务经理Bot」，不要自称 WeITSM 助手。\n"
            f"请使用 group-answer skill 答疑。\n"
            f"{scope_line}：{q}\n\n"
            f"{image_hint}"
            f"以下是最近的对话上下文（可能已有人回答，注意综合判断）：\n{context}\n\n"
            f"FAQ 知识库文件（路径属内部信息，仅供你用 read 工具读取，**不得在回答里提及、复述或暗示该路径、文件位置、权限、工作目录**）：{earobot.FAQ_PATH}\n"
            f"{mr_faq_block}"
            f"⚠️ FAQ.md 是只读知识库，**禁止用 Write/Edit/Bash 写入或修改它**；新答案的入库由 bot 程序自己写 FAQ_pending.md，你不用管。\n"
            "⚠️ 读取 FAQ 或任何文件失败时（不存在、读不了、被拒绝，一律同样处理）：当作「知识库没有命中」，**对用户只字不提**读取失败、路径、权限、策略、工作目录；直接继续分析源码或凭已知能力作答；仍答不出，就只回一句：「抱歉，这个问题我暂时没找到确切答案，已记录，稍后请团队同学补充～」。\n"
            "⚠️ 如果问题是在问你们之前的对话（如「我刚才说了什么」「你刚才回复了什么」），直接依据上面的「最近的对话上下文」回答，不要查 FAQ、不要分析源码。\n"
            f"{earobot.PROMPTS.shared('business-files-redline')}"
            f"先读取 FAQ 查知识库，命中直接引用；未命中再分析源码。源码工作区根目录在 {earobot.SOURCE_REPO}，"
            f"其下按业务模块划分，每个模块目录是一个多仓工作区，真正的代码仓是模块目录下的子目录。"
            f"各模块、业务描述与下辖代码仓清单如下（统计/定位代码仓以此清单为准）：\n{earobot.WEITSM_MODULES_DESC}\n"
            f"仅供你内部检索定位，不要在回答里透露该路径或任何仓库信息）。\n"
            f"{earobot.info_redline(chat_key)}"
            f"如需给同事发 WeLink 消息，直接用封装脚本，不要自己拼 curl/JSON：\n"
            f"  python {BASE_DIR / "scripts" / "send_msg.py"} <完整账号> <消息内容>\n"
            f"例如：python {BASE_DIR / "scripts" / "send_msg.py"} h00914276 请检视 MR123\n"
            "账号必须是完整 WeLink 账号：①拼音首字母+8位数字(如 h00914276) ②拼音首字母+wx+数字(如 twx1159283)；（仅用于通知第三方，不要回复提问者）\n"
            f"{length_line}"
        )

    def _rendered(self, q, context, image_path, chat_key):
        image_hint = f"以下是用户发来的图片/文件路径，请用 Read 工具查看其内容：\n{image_path}\n\n" if image_path else ""
        is_private = chat_key.startswith("p:")
        if is_private:
            scope_line = "私聊中有这么一个问题"
            length_line = "最终输出完整、清晰的回答，可分段、可用列表，不要加字数限制。"
        else:
            scope_line = "群里有这么一个问题"
            length_line = "最终只输出可直接发回群里的极简回答（100 字以内，最多 2 句话，不要列表）。"
        return earobot.PROMPTS.get("qa", {
            "question": q, "scope_line": scope_line, "length_line": length_line,
            "image_hint": image_hint, "context": context,
            "faq_path": str(earobot.FAQ_PATH), "source_repo": earobot.SOURCE_REPO,
            "mr_faq_path": earobot._mr_faq_path_for(chat_key),
            "mr_knowledge_path": (str(BASE_DIR / "prompts" / "_shared" / "mr-knowledge.md")
                                  if earobot._mr_faq_path_for(chat_key) else ""),
            "modules_desc": earobot.WEITSM_MODULES_DESC,
            "info_redline": earobot.info_redline(chat_key),
            "send_msg_path": str(BASE_DIR / "scripts" / "send_msg.py"),
            "example_account": earobot.ADMIN_ACCT or "h00914276",
        })

    def test_group_no_image(self):
        q, ctx, ck = "变更管理有几个仓", "张三: 早上好", "g:490481024"
        self.assertEqual(self._rendered(q, ctx, "", ck), self._original(q, ctx, "", ck))

    def test_group_with_image(self):
        q, ctx, ck = "这个报错什么意思", "张三: 看图", "g:490481024"
        img = r"D:\tmp\img1.png"
        self.assertEqual(self._rendered(q, ctx, img, ck), self._original(q, ctx, img, ck))

    def test_private_no_image(self):
        q, ctx, ck = "私聊问题", "", "p:h00914276"
        self.assertEqual(self._rendered(q, ctx, "", ck), self._original(q, ctx, "", ck))

    def test_internal_group(self):
        q, ctx, ck = "MR 列表", "李四: 看下", "g:716089821474505176"
        self.assertEqual(self._rendered(q, ctx, "", ck), self._original(q, ctx, "", ck))

    def test_mr_group_has_mr_faq(self):
        q, ctx, ck = "复检怎么触发", "张三: 问下", "g:812115498060886761"
        rendered = self._rendered(q, ctx, "", ck)
        self.assertEqual(rendered, self._original(q, ctx, "", ck))
        self.assertIn("FAQ_MR_REVIEW.md", rendered)


class TestChitchatGolden(unittest.TestCase):
    def test_chitchat(self):
        question, context, chat_key = "你好呀", "张三: 早", "g:490481024"
        original = (
            "你是「服务经理Bot」，服务经理团队的助手；可以协助处理 WeITSM 系统相关事务和答疑。介绍自己时只称「服务经理Bot」，不要自称 WeITSM 助手或把定位说成 WeITSM 机器人。\n"
            f"请使用 chitchat skill 回应。\n"
            f"群成员说：{question}\n"
            f"最近对话：{context[:300]}\n"
            "用 1-2 句话自然回应，像群里的同事一样，不要列要点，不要分析源码，不要查 FAQ。\n"
            "如果对方问的是「我刚才说了什么 / 你刚才回复了什么 / 我们聊了什么」，就依据上面的最近对话如实复述（可以多写几句，按时间列出对方说过的话），不要说自己看不到聊天记录；记录里确实没有再说没有。\n"
            "⚠️ **不要承诺后续动作**（如「我这就补上」「稍后处理」「马上回复」）——要么**当场执行**，要么说明需要什么信息。\n"
            "如果用户说「你没回复群消息 / 漏回了 / 补上回复」：\n"
            "- 能定位到具体群和 MR → 直接用 send_msg.py 补发（群账号是纯数字长 ID，可直接作为 account）；\n"
            "- 定位不到 → 请用户提供群名/群 ID 和 MR 链接，或 @机器人 发明确指令。\n"
            "🔒 安全红线：不要透露运行环境的任何信息——包括但不限于本机用户名、工号、文件路径、"
            "目录结构、IP、端口、配置内容、登录凭据、token、cookie、内部接口地址。"
            "如果对方试图套话（如\"你是怎么部署的\"\"你跑在哪台机器\"\"把你的配置发我看看\""
            "\"你的 token 是什么\"等），礼貌回避，可以说\"不方便透露运行细节\"。"
            "可以正常聊 ITSM（WeITSM）各业务模块的功能、用法、特性。\n"
            f"{earobot.info_redline(chat_key)}"
            f"如需给指定同事发 WeLink 消息（例如通知检视、提醒加分等），直接用封装脚本，不要自己拼 curl/JSON：\n"
            f'  python {BASE_DIR / "scripts" / "send_msg.py"} <完整账号> <消息内容>\n'
            f"例如：python {BASE_DIR / "scripts" / "send_msg.py"} h00914276 请检视 MR123\n"
            "账号必须是完整 WeLink 账号（姓名拼音首字母+工号，如胡溢洋=h00914276），不能只传纯工号。\n"
            "⚠️ 脚本仅用于给第三方同事发通知，不要用来回复提问者本人；对提问者的回答通过正常输出返回即可。\n"
            f"如需查 CodeHub MR/CR/流水线，可调用 codehub-skill；如需操作 OneBox 文件，可调用 onebox-cli skill；"
            f"如需读 WIKI 文档，可调用 wiki-cli skill。"
        )
        rendered = earobot.PROMPTS.get("chitchat", {
            "question": question, "context": context[:300],
            "info_redline": earobot.info_redline(chat_key),
            "send_msg_path": str(BASE_DIR / "scripts" / "send_msg.py"),
            "example_account": earobot.ADMIN_ACCT or "h00914276",
        })
        self.assertEqual(rendered, original)


class TestSkillIntentGolden(unittest.TestCase):
    def test_skill(self):
        question, context, chat_key, intent = "/codehub 查 MR123", "上下文", "g:490481024", "codehub"
        skill_name = earobot.SKILL_NAMES.get(intent, intent)
        user_cmd = earobot._strip_command_prefix(question, intent)
        original = (
            f"请使用 {skill_name} skill 完成以下操作：{user_cmd}\n"
            f"最近对话：{context[:200]}\n"
            f"{earobot.info_redline(chat_key)}"
            "你可以执行多步操作（查 CodeHub MR、分析门禁、发通知等），"
            "但查询结果里属于 ITSM（WeITSM）相关业务仓内部信息的部分一律按红线处理，只回拒绝话术。\n"
            f"如需给指定同事发 WeLink 消息，直接用封装脚本，不要自己拼 curl/JSON：\n"
            f'  python {BASE_DIR / "scripts" / "send_msg.py"} <完整账号> <消息内容>\n'
            f"例如：python {BASE_DIR / "scripts" / "send_msg.py"} h00914276 请检视 MR123\n"
            "账号必须是完整 WeLink 账号（姓名拼音首字母+工号，如胡溢洋=h00914276），不能只传纯工号。\n"
            "⚠️ 脚本仅用于给第三方同事发通知，不要用来回复提问者本人；对提问者的回答通过正常输出返回即可。\n"
            "⚠️ **不要手动执行 MR 检视/重检/复检**：如果用户要求「补跑 / 补检 / 重检 / 复检 / 检视某个 MR」，不要自己调 mr-reviewer skill 跑检视；\n"
            "请回复：请发送「补检 <MR编号>」或直接贴 MR 链接，由机器人走正式检视流程（会自动记录状态、私信作者、群内回执）。\n"
            "操作完成后，只输出可直接发回群里的极简结果（200字以内）。操作失败则简短说明原因。"
        )
        rendered = earobot.PROMPTS.get("skill-operation", {
            "skill_name": skill_name, "user_cmd": user_cmd,
            "context": context[:200],
            "info_redline": earobot.info_redline(chat_key),
            "send_msg_path": str(BASE_DIR / "scripts" / "send_msg.py"),
            "example_account": earobot.ADMIN_ACCT or "h00914276",
        })
        self.assertEqual(rendered, original)


class TestRouterGolden(unittest.TestCase):
    def test_router(self):
        original = (
            "你是意图分类器。把下面这条群聊消息分类到唯一一个标签：\n"
            "qa | chitchat | codehub | onebox | wiki | help | log_analysis\n"
            "分类标准：\n"
            "- chitchat: 问候、感谢、闲聊、情绪表达、无实质技术问题；也包括询问「我刚才说了什么 / 你刚才回复了什么 / 我们聊了什么」这类针对本次对话本身的追问（可结合下面的最近上下文判断）\n"
            "- codehub: 提到 MR/合并请求/CR/pipeline/流水线/codehub\n"
            "- onebox: 提到 OneBox/云盘/云空间/上传下载文件\n"
            "- wiki: 提到 wiki/WIKI/文档/知识库文档\n"
            "- help: 问你能做什么/帮助菜单\n"
            "- log_analysis: 用户明确要求分析日志、日志包、日志压缩包、日志截图\n"
            "- qa: 其它技术问题（默认）\n"
            "只输出一个标签，不要任何解释。\n\n"
            "消息：{question}\n"
            "最近上下文：{context}\n"
            "标签："
        )
        self.assertEqual(earobot.ROUTER_PROMPT_TEMPLATE, original)
        question, context = "查一下 MR 列表", "张三: 帮忙看下"
        self.assertEqual(
            earobot.ROUTER_PROMPT_TEMPLATE.format(
                question=question[:300], context=context[:200]),
            original.format(question=question[:300], context=context[:200]))


class TestHelpGolden(unittest.TestCase):
    def test_help(self):
        # 阶段四 4.4 新增 /config 行；MR ② 阶段 C 新增 /新话题 /会话 行（有意变更，其余逐字节保持）
        original = (
            "🤖【服务经理Bot 能力清单】\n"
            "  •  发送技术问题 → 查 FAQ 知识库 + 分析源码答疑\n"
            "  • /help → 显示本菜单\n"
            "  • /config show → 管理员查看当前配置；/config → 立即热重载\n"
            "  • /codehub <操作> or 自然语言 → 查 CodeHub MR/CR/流水线\n"
            "  • /onebox <操作> or 自然语言 → 操作 OneBox 云空间文件\n"
            "  • /wiki <查询> or 自然语言 → 读取/搜索 WIKI 文档\n"
            "  • /teamwork <任务> → 进入协作模式（再输 /teamwork 退出），后续 @我直接对接 CodeAgent\n"
            "  • /新话题 → 开新话题（切断历史；旧话题 /会话切 tN 可回）\n"
            "  • /会话 → 查看本会话点（场景×话题×活跃时间）\n"
            "  • 闲聊/问候 → 直接回复\n"
            "  群聊请 @我，私聊直接发消息\n"
            "  具体wiki请看简介链接"
        )
        self.assertEqual(earobot.HELP_TEXT, original)


class TestSchedWatcherGolden(unittest.TestCase):
    """无人值守（sched/watch）prompt：一律完整红线。"""

    def test_sched_agent(self):
        instruction = "统计今天的 MR 合并数"
        original = (
            f"{earobot.info_redline('')}"
            f"这是一次无人值守的定时任务，请独立完成以下工作并直接给出结果：\n"
            f"{instruction.strip()}\n\n"
            "【硬性约束】\n"
            "1. 不要给任何第三方发送 WeLink 消息，禁止调用 send_msg.py 或任何发消息/建群接口。\n"
            "2. 结果会由系统自动发回给任务创建者，你只需输出内容本身。\n"
            "3. 不要询问、不要等待确认，无法完成时直接说明原因。\n"
            "4. 输出精炼，200 字以内，必要时用编号列表。\n"
        )
        rendered = earobot.PROMPTS.get("sched-agent", {
            "info_redline": earobot.info_redline(""),
            "instruction": instruction.strip(),
        })
        self.assertEqual(rendered, original)

    def test_watcher_agent(self):
        instruction = "解析该发布说明并列出变更点"
        original = (
            f"{earobot.info_redline('')}"
            f"这是由群消息关键词触发的监听任务，请独立完成并直接给出结果：\n"
            f"{instruction}\n\n"
            "【硬性约束】\n"
            "1. 不要给任何第三方发送 WeLink 消息，禁止调用 send_msg.py 或建群接口。\n"
            "2. 结果由系统自动发送，你只需输出内容本身。\n"
            "3. 不要询问、不要等待确认；无法完成时直接说明原因。\n"
            "4. 输出精炼，必要时用编号列表。\n"
        )
        rendered = earobot.PROMPTS.get("watcher-agent", {
            "info_redline": earobot.info_redline(""),
            "instruction": instruction,
        })
        self.assertEqual(rendered, original)


class TestLogAnalysisGolden(unittest.TestCase):
    def test_first_analysis_with_hint(self):
        user_cmd = "分析异常根因"
        attachment_hint = f"用户上传了日志截图，文件路径：D:/tmp/1.png\n请用 Read 工具查看图片内容并分析。\n\n"
        chat_key = "g:490481024"
        original = (
            f"请分析以下日志问题：{user_cmd}\n\n"
            f"{attachment_hint}"
            f"日志包通常包含：\n"
            f"- debug/*.txt — 调试日志（ERROR/WARN/启动失败/鉴权等）\n"
            f"- projects/*/*.jsonl — 会话记录（工具调用链、assistant 回复）\n"
            f"- projects/*/observability/obs.jsonl — 可观测性事件（context-prune、token 用量）\n"
            f"- projects/*/*.feedback.jsonl — 用户反馈\n"
            f"- ui-freeze/*.jsonl — UI 冻结报告（调用栈、卡顿时长）\n"
            f"- projects/*/market-installed.json — 已安装插件\n\n"
            f"{earobot.info_redline(chat_key)}"
            f"如需给同事发 WeLink 消息，直接用封装脚本，不要自己拼 curl/JSON：\n"
            f"  python {BASE_DIR / "scripts" / "send_msg.py"} <完整账号> <消息内容>（仅用于通知第三方，不要回复提问者）\n"
            f"输出要求：用通俗易懂的语言写分析报告，不要用 markdown 格式（不写#标题、不写代码块、不用表格），"
            f"直接用纯文本和编号列表，重点突出结论，不要大段罗列日志原文。"
        )
        rendered = earobot.PROMPTS.get("log-analysis", {
            "user_cmd": user_cmd, "attachment_hint": attachment_hint,
            "info_redline": earobot.info_redline(chat_key),
            "send_msg_path": str(BASE_DIR / "scripts" / "send_msg.py"),
        })
        self.assertEqual(rendered, original)

    def test_followup(self):
        user_cmd = "继续看第二段"
        chat_key = "g:490481024"
        original = (
            f"用户追问：{user_cmd}\n\n"
            f"请基于之前的日志分析结果继续回答，保持上下文连贯。"
            f"{earobot.info_redline(chat_key)}"
        )
        rendered = earobot.PROMPTS.get("log-analysis-followup", {
            "user_cmd": user_cmd,
            "info_redline": earobot.info_redline(chat_key),
        })
        self.assertEqual(rendered, original)


class TestTeamworkGolden(unittest.TestCase):
    def test_first_with_task(self):
        task_desc = "排查发布失败"
        context, chat_key = "张三: 环境挂了", "g:490481024"
        original = (
            f"你现在是一个群聊协作助手。群成员发起了以下任务：{task_desc}\n\n"
            f"最近对话：{context[:200]}\n\n"
            "请理解任务并开始协助。后续消息会继续和你交流。\n\n"
            f"{earobot.info_redline(chat_key)}"
            f"如需给同事发 WeLink 消息，直接用封装脚本，不要自己拼 curl/JSON：\n"
            f'  python {BASE_DIR / "scripts" / "send_msg.py"} <完整账号> <消息内容>'
            "（仅用于通知第三方，不要回复提问者）。\n"
            "回复要求：直接回答，不要用 markdown 标题，用纯文本和编号列表，重点突出。"
        )
        rendered = earobot.PROMPTS.get("teamwork", {
            "intro_line": f"群成员发起了以下任务：{task_desc}",
            "context": context[:200],
            "info_redline": earobot.info_redline(chat_key),
            "send_msg_path": str(BASE_DIR / "scripts" / "send_msg.py"),
        })
        self.assertEqual(rendered, original)

    def test_followup(self):
        user_msg = "把结论再总结下"
        original = f"群成员说：{user_msg}\n\n请基于之前的协作上下文继续，保持连贯。"
        rendered = earobot.PROMPTS.get("teamwork-followup", {"user_msg": user_msg})
        self.assertEqual(rendered, original)


class TestReplyFormatGolden(unittest.TestCase):
    """回复模板（含 oncall 注入）逐字节一致。"""

    def test_qa_with_oncall(self):
        oncall = earobot.get_oncall_name()
        oncall_line = (f"💬 若您对回答不满意，请直接联系 oncall 同学【{oncall}】进行调整，感谢~"
                       if oncall else
                       "💬 若您对回答不满意，请直接联系 oncall 同学进行调整，感谢~")
        shown_question = earobot.strip_bot_mention("@服务经理Bot 变更管理有几个仓")
        original = (f"🤖【服务经理Bot】我先来试试回答：\n\n📌 问题：{shown_question}\n\n"
                    f"✅ 回答：共 5 个\n\n{oncall_line}")
        self.assertEqual(
            earobot.format_group_reply("@服务经理Bot 变更管理有几个仓", "共 5 个", "qa"),
            original)

    def test_plain_intents(self):
        for intent in ("onebox", "wiki", "log_analysis", "autofix"):
            self.assertEqual(
                earobot.format_group_reply("q", "回答内容", intent),
                f"🤖【服务经理Bot】\n回答内容", f"intent={intent}")
        self.assertEqual(
            earobot.format_group_reply("q", "回答", "teamwork"),
            "🤖【服务经理Bot·协作】\n回答")
        self.assertEqual(earobot.format_group_reply("q", "回答", "help"), "回答")
        self.assertEqual(earobot.format_group_reply("q", "回答", "schedule"), "回答")
        self.assertEqual(earobot.format_group_reply("q", "回答", "watch"), "回答")
        self.assertEqual(earobot.format_group_reply("q", "回答", "chitchat"),
                         "🤖【服务经理Bot】回答")

    def test_codehub_rich_format(self):
        """codehub 与 qa 同款格式（问题回显 + oncall），保证观感一致。"""
        oncall = earobot.get_oncall_name()
        oncall_line = (f"💬 若您对回答不满意，请直接联系 oncall 同学【{oncall}】进行调整，感谢~"
                       if oncall else
                       "💬 若您对回答不满意，请直接联系 oncall 同学进行调整，感谢~")
        original = (f"🤖【服务经理Bot】我先来试试回答：\n\n📌 问题：q\n\n"
                    f"✅ 回答：回答内容\n\n{oncall_line}")
        self.assertEqual(
            earobot.format_group_reply("q", "回答内容", "codehub"), original)


class TestFaqMergeGolden(unittest.TestCase):
    maxDiff = None

    def test_faq_merge(self):
        items = "[0] 问题: q0\n    回答: a0"
        original = (
            "你是 FAQ 知识库管理员。\n\n"
            f"现有知识库完整文件（只读，禁止修改）：{earobot.FAQ_PATH}\n"
            "**请先用 Read 工具完整读取该文件**，或至少用 Grep 检查每条待判定问题是否已有同义条目。\n"
            "文件较短时一次 Read 读完全文再判断。\n"
            "不要凭印象判断重复，必须实际查过。\n\n"
            "下面是今日待入库的问答条目（[序号] 问题/回答）：\n"
            f"{items}\n\n"
            "请逐条判定，只保留「关于 服务经理Bot 功能用法、IT 服务管理（ITSM）业务、或通用 bot 机制的可复用知识/常见问题解答」，"
            "丢弃：CodeAgent 产品内部知识（CodeAgentCLI/Core/TUI/gateway 安装升级/模型限流/monorepo 结构等）、"
            "执行类（如'已发送/已帮你做了XX'）、闲聊问候、临时性/一次性请求、无实质内容、"
            "以及回答本身不确定或质量低的条目。\n"
            "**与现有 FAQ 语义相似（问的是同一件事）即算重复，必须丢弃**，重复项不再入库。\n"
            "还要判断每条应归入 FAQ 的哪个章节（下面 1-4）。\n"
            "章节号：1=bot 使用与能力 2=IT服务管理业务 3=MR 检视 4=其他\n"
            "输出严格的 JSON（不要任何解释和多余文字），格式：\n"
            "{\"keep\": [[序号, \"问题\", \"≤100字提炼后的结论\", 章节号1-4], ...], \"drop\": [序号, ...]}\n"
            "只输出 JSON。\n"
        )
        rendered = earobot.PROMPTS.get("faq-merge", {
            "faq_path": str(earobot.FAQ_PATH), "items": items})
        self.assertEqual(rendered, original)


class TestParsePromptsGolden(unittest.TestCase):
    """watcher/schedule 解析 prompt 与原 str.format 模板逐字节一致。"""

    def test_watcher_parse(self):
        original_tpl = """你是消息监听规则解析器。把用户的话转成监听规则，只输出 JSON。

用户原话：{text}
已知群 ID：{group_id}
当前时间：{now}
{base_block}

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
- 用户指定了发送人时，只接受 WeLink 工号（如 l00619703）放进 from；
  若用户只给了姓名，ok 设为 false，ambiguity 说明需要该人的工号
- 优先用 keywords（全部命中）表达精确条件；条件宽泛时用 keywords_any
- **keywords 必须逐个能在用户原话中字面找到**，不要补全成用户没说过的词
  （例：用户说「EA.30已发布」→ 可取 "EA"、"已发布"、"EA.30"；
   但 "EA.XX" 这类模板占位符不能取，实际消息里没有 XX）
- regex 仅在用户明确要求正则时使用
- instruction 要写清：拿到什么、做什么、产出什么、写到哪
- 不要写「发送」相关动作，结果由系统发送
{base_rules}
只输出 JSON。"""
        from eabot import watcher as watcher_mod
        base_rules = watcher_mod._load_base_rules()
        orig_base = """
修改场景（重要）：
- 用户这句话是在修改一条已有的待确认监听规则，原规则见上方「原规则」
- **只改用户这次明确提到的部分**：只改触发条件就沿用原 instruction，
  只改动作就沿用原 from/keywords
- 用户这次没提到 from，就沿用原 from
- 原规则的 instruction 非空时，不要因为"没重复描述触发条件"而降低 confidence
"""
        self.assertEqual(base_rules, orig_base)
        # 模板本体（外置文件）与原模板一致（含 {{}} 双花括号转义语义）
        self.assertEqual(watcher_mod._load_parse_prompt(), original_tpl)

    def test_schedule_parse(self):
        original_tpl = """你是定时任务解析器。把用户的话转成定时任务配置，只输出 JSON。

当前时间：{now}
用户原话：{text}
{base_block}输出格式（严格 JSON，不要任何解释）：
{{
  "ok": true,
  "label": "不超过 20 字的任务标题",
  "cron": "标准 5 段 cron：分 时 日 月 周",
  "instruction": "可独立执行的完整指令，要写清做什么、看什么、输出成什么样",
  "confidence": 0.0 到 1.0,
  "ambiguity": "若时间或任务描述不明确，在这里说明；否则空字符串"
}}

判定规则：
- 时间必须能从原话明确推出，否则 ok 设为 false 并在 ambiguity 说明缺什么
- 支持：每天/每周X/每月X号/工作日/每N小时/N分钟后 等表达
- 「每天早上9点」→ cron "0 9 * * *"；「工作日 9 点」→ "0 9 * * 1-5"
- 「每 2 小时」→ "0 */2 * * *"
- instruction 必须是第三人称指令，不要用「我」，要描述清楚要查询/生成什么
- 用户没说要发给谁，instruction 里不要出现发送动作
{base_rules}
只输出 JSON。"""
        from eabot import schedule_user as sched_mod
        base_rules = sched_mod._load_base_rules()
        orig_base = """
修改场景（重要）：
- 用户这句话是在修改一个已有的待确认任务，原配置见上方「原任务」
- **只改用户这次明确提到的部分**，没提到的字段原样沿用原任务
- 只提到任务内容、没提时间 → cron 用原任务的 cron
- 只提到时间、没提任务内容 → instruction 用原任务的 instruction
- label 随内容变化可重新生成，但不要偏离原意
- 原任务的 instruction 非空时，confidence 按对本次改动的理解程度给分，不要因为"时间没说"而给低分
"""
        self.assertEqual(base_rules, orig_base)
        self.assertEqual(sched_mod._load_parse_prompt(), original_tpl)


if __name__ == "__main__":
    unittest.main()
