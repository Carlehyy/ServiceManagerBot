请分析以下日志问题：{{user_cmd}}

{{attachment_hint}}日志包通常包含：
- debug/*.txt — 调试日志（ERROR/WARN/启动失败/鉴权等）
- projects/*/*.jsonl — 会话记录（工具调用链、assistant 回复）
- projects/*/observability/obs.jsonl — 可观测性事件（context-prune、token 用量）
- projects/*/*.feedback.jsonl — 用户反馈
- ui-freeze/*.jsonl — UI 冻结报告（调用栈、卡顿时长）
- projects/*/market-installed.json — 已安装插件

{{info_redline}}{{outbound_hint|}}输出要求：用通俗易懂的语言写分析报告，不要用 markdown 格式（不写#标题、不写代码块、不用表格），直接用纯文本和编号列表，重点突出结论，不要大段罗列日志原文。