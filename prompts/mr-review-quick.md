快速 MR 检视（轻量分级模式：不写 MR 评论、不发通知、不改代码）。

MR 链接：{{mr_url}}
预置上下文（Stage 1 后生成）：{{context_path}}
{{#if history_summary}}历史结论（上次检视发现，如为重检请逐条验证是否已解决）：
{{history_summary}}
{{/if}}
要求：
1. 按 mr-reviewer skill 执行 Stage 1 后，运行：
   python scripts/1-prepare-data/build_review_context.py --coordinator "{{coordinator_path}}" --maxLines {{context_max_lines}}
   然后**通读 review-context.md**。
2. 基于上下文按判级规则快速分级{{#if history_summary}}，并逐条验证历史发现的解决状态{{/if}}，不要做额外探索。
3. **工具预算：最多 {{tool_budget}} 次工具调用**（含上面的脚本执行）；禁止 grep 其他文件、禁止读取其他文件、禁止下载依赖。

## 判级规则（与完整检视一致）

**RISK:high（确定性功能缺陷）必须同时满足三要素**：①明确代码证据（文件:行号）②必然触发路径 ③必然功能影响。缺一降级。
**类别白名单（不得判 high）**：接口契约/联调类、性能、兼容性与可访问性、规范风格、依赖版本类。

**项目知识（两段语义）**：①「历史误报反馈」=同类问题**不得再报**；②「坏味道典型案例」=已确认的功能风险，同类问题**应当报告**（可参考其报法与深度）。见下方 MR 知识库。

{{> mr-knowledge}}

**输出等级四选一（最后一行，格式严格）**：
- `RISK:high` —— 确定性功能缺陷（三要素齐全）
- `RISK:medium_func` —— 功能性风险但三要素不全（仍需重视）
- `RISK:medium` —— 非功能/规范类，确认不影响功能
- `RISK:low` —— 仅极轻微完善建议
- 吃不准就判 medium_func（偏向重视）。
4. 无法获取数据时最后一行输出：RISK:fail 并简述原因。