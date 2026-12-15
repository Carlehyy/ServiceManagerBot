/**
 * 07 系统配置：键位小节归位定义。
 *
 * 映射依据：`eabot_config/config.schema.json` 全部 properties（116 键）逐键归入下方小节，
 * 另有运行时密钥 `smbot_llm_api_key`（不在 schema，值形如 `{secret:true,configured}`，
 * 见 `apps/smbot/src/config/loader.ts` 的 SECRET_KEYS）一并归「密钥」小节，只显状态。
 * 分类标注（现有已有 / 仅归位 / 未确认不做）见同目录 `NOTES.md`。
 */

/**
 * 系统配置表单跳过的权限字段（人员名单与已退役的旧群名单键，归属见 pages/admin/OWNERSHIP.md）。
 * `group_ids` 不在其中：群接入卡片下线后它是 MR 进度摘要目标群的唯一界面编辑入口，归 ② 功能参数。
 */
export const USERS_OWNED_CONFIG_KEYS = new Set([
  'admins', 'team_members', 'role_policies', 'team_workspace_root',
  'dm_whitelist', 'dm_blacklist',
  'group_whitelist', 'group_blacklist',
  'group_member_whitelist', 'group_member_blacklist',
  'sender_whitelist', 'sender_blacklist',
  'schedule_allowed', 'watcher_allowed',
])

/** ① 身份与对话行为（含必填的 answer_timeout_sec / max_reply_len） */
export const IDENTITY_KEYS = new Set([
  'bot_display_name', 'bot_mention_names', 'self_sender', 'admin_acct', 'group_id',
  'session_idle_sec', 'group_context_max_messages', 'group_context_ttl_sec',
  'public_sender_max_rounds', 'session_topic_enabled', 'session_topic_max',
  'session_chitchat_split', 'session_migration_enabled', 'session_audit_enabled',
  'answer_timeout_sec', 'max_reply_len', 'send_chunk_chars', 'reply_question_max_chars',
  'context_window', 'router_timeout_sec', 'enable_intent_router',
])

/** ③ Agent 与路径（L0 需重启；agent_* 数值键按语义归本节，徽章仍以 schema meta 为准） */
export const AGENT_PATH_KEYS = new Set([
  'agent_backend', 'agent_permission_mode', 'agent_fallback_to_print',
  'agent_global_slots', 'agent_log_session_ttl_sec',
  'ws_url', 'callback_port', 'source_repo',
  'codeagent', 'codeagent_cwd', 'codeagent_ca_cert',
  'welinkbot_exe', 'welinkbot_config',
  'records_dir', 'state_file', 'skill_path', 'data_files', 'path_search_hints',
  'enable_config_hot_reload',
])

/**
 * ④ 密钥（只显已配置/未配置，不回显、不可经本页写入）。
 * 与后端 SECRET_KEYS（loader.ts）保持一致；后端 GET /config 对这些键只回 {secret:true,configured}，
 * PUT /config 与 loader.writeFileConfig 双保险拒绝写入，本页不提供第二套填写器。
 */
export const SECRET_STATUS_KEYS = new Set([
  'agent_app_id', 'agent_api_key', 'ws_secret', 'codehub_token', 'smbot_llm_api_key',
])

export type SectionId = 'identity' | 'feature' | 'agentPath'

/** 未落入 ①③ 的其他可编辑字段归 ② 功能参数，密钥状态单独归 ④。 */
export function sectionOf(key: string, value: unknown): SectionId | 'secret' {
  if (SECRET_STATUS_KEYS.has(key) || (value && typeof value === 'object' && (value as any).secret)) return 'secret'
  if (IDENTITY_KEYS.has(key)) return 'identity'
  if (AGENT_PATH_KEYS.has(key)) return 'agentPath'
  return 'feature'
}
