# 07 系统配置：字段分类标注（现有已有 / 仅归位 / 未确认不做）

本页为「系统配置」Tab 的归位说明，不改共享的 `pages/admin/OWNERSHIP.md`。键位 → 小节映射见 `./sections.ts`；对照 `eabot_config/config.schema.json`（运行时文件，不入库）。

## 现有已有（本页保持可编辑）

- ① 身份与对话行为（21 键）：`bot_display_name`、`bot_mention_names`、`self_sender`、`admin_acct`（注明：真正的管理员名单在「用户配置」）、`group_id`、`session_idle_sec`、`group_context_max_messages`、`group_context_ttl_sec`、`public_sender_max_rounds`、`session_topic_enabled`、`session_topic_max`、`session_chitchat_split`、`session_migration_enabled`、`session_audit_enabled`、`answer_timeout_sec`、`max_reply_len`、`send_chunk_chars`、`reply_question_max_chars`、`context_window`、`router_timeout_sec`、`enable_intent_router`。
- ② 功能参数（57 键，现有已有）：全部 `mr_*`（36）、watcher 数值/文案参数（10，不含 `watcher_allowed`）、`duty_reminder_enabled`、`duty_reminder_group_id`、`schedule_max_per_user`、`pending_ttl_sec`、`internal_group_ids`、`account_patterns`、`group_behaviors`、`large_log_zip_mb`、`large_log_timeout_sec`、`module_scan_interval_sec`、`scheduler_agent_timeout_sec`。
- ③ Agent 与路径（L0 需重启，19 键）：`agent_backend`、`agent_permission_mode`、`agent_fallback_to_print`、`agent_global_slots`、`agent_log_session_ttl_sec`、`ws_url`、`callback_port`、`source_repo`、`codeagent`、`codeagent_cwd`、`codeagent_ca_cert`、`welinkbot_exe`、`welinkbot_config`、`records_dir`、`state_file`、`skill_path`、`data_files`、`path_search_hints`、`enable_config_hot_reload`。
- ④ 密钥（schema 内 4 键 + 运行时 `smbot_llm_api_key`）：只显「已配置（不回显）/未配置」；本页无密钥填写器，凭据写入走 `eabot_config/secrets.json`，接口侧对密钥键读写均拒绝（后端 `SECRET_KEYS` 防线不变）。

## 仅归位（自原「配置」「运行」页搬来，语义不变）

- ①–④ 各键的表单交互（含 L0/L1 徽章逻辑、搜索、只提交 dirty 键）。
- ⑤ L2 文案：`prompts/`、`templates/` 已有文件的查看与编辑（`GET /api/admin/l2`、`GET/PUT /api/admin/l2-file`）。仅修前端消费形状：后端 `/l2` 返回 `files: string[]`，前端原误按 `{path,size}[]` 渲染，已改为按字符串数组消费（后端形状不动）。
- ⑥ 运行与日志：进程/端口（UI 3111，现网 4080/4081/4082 只读探测）、6 个日志源（pm-out/pm-err/data/config-audit/tool-audit/admin-audit）、PM2 控制（仅 smbot、必须确认）。仅修前端日志契约：后端 `GET /api/admin/logs` 返回 `{ ok, source, path, lines: string[] }`，前端原误读 `content/missing` 导致永远显示「（空）」，已改为读 `lines`（后端形状不动）；未知源 `ok:false`（HTTP 200）亦如实展示错误与可用源。

## 未确认不做（不发明新能力）

- 新的监控、备份、告警类开关；新的环境变量编辑器。
- 新增/修改 schema 字段；新的 L0/L1 徽章规则（沿用字段 meta）。
- 新的密钥填写器或密钥回显；放宽接口对 SECRET_KEYS 的读写拒绝。
- `role_policies` / `team_workspace_root` 热加载接线（已列为后续增量，本轮不做）。
- PM2 边界扩大：不新增 action（仅 start/stop/restart）、不接受 `name !== smbot`、不放宽 `confirm=true`、不操作 denylist 应用、不做「就地重启非 PM2 进程」、不改现网监听端口占用。
- L2 白名单根（prompts/、templates/）之外的文件编辑；L2 变成知识治理（FAQ、第三方知识库不做）。
- 名单与角色编辑（`admins`、`team_members`、`role_policies`、`team_workspace_root`、`dm_*`、`group_*` 名单、`sender_*`、`schedule_allowed`、`watcher_allowed`——全部跳过，归「用户配置」，本页无第二套编辑器）。
- FAQ、定时任务、模型表、会话列表、运行总览模块图（各自归其它 Tab）。

## 展示层 nuance（不改 schema）

- `agent_backend` / `agent_permission_mode` / `agent_fallback_to_print`（及必填的 `answer_timeout_sec` / `max_reply_len`）在 schema 未标 `x-layer`，后端 `fieldMeta` 兜底为「L1 热加载」徽章；语义上它们是装配期快照，保存后需重启服务经理Bot 进程生效——已在 ③ 小节文字注明，徽章维持字段 meta 不另造标记。
- `enable_config_hot_reload` 层标 L1 但 `x-hot-reload:false`，徽章正确显示「L0 需重启」，归 ③ 小节。
