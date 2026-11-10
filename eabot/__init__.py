"""EAbot 配置化基础包（阶段一产物）。

模块职责：
- config.py      Config 不可变快照 + ConfigLoader（schema 校验/默认值/凭据合并/路径解析/审计）
- paths.py       路径解析（替代散落的 _resolve_local_path 候选探测）
- template.py    模板渲染器（{{var}} / {{var|default}} / {{#if}} / {{#each}} / {{> partial}}）
- prompts.py     prompt 文件加载 + 渲染 + mtime 缓存
- validators.py  账号格式校验（单一事实来源，正则来自 config account_patterns）

阶段一约束：不改变现有运行行为——earobot.py 仅替换配置加载入口，
其余 handler/常量读取方式不动，逐步迁移在阶段二~三进行。
"""
