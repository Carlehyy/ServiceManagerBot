/**
 * 后台「平台配置」可编辑键与键名归一（以实际装配为依据：assembleBot 及运行时 live()/loader 消费）。
 *
 * 共享 schema（eabot_config/config.schema.json）与磁盘上的旧键留给 Python / 回滚：
 * - ADMIN_CONFIG_KEYS 是 TypeScript 后台实际消费的生效字段全集，通用配置接口对其中键
 *   永远可编辑（即便共享 schema 落后一个版本），保证键名迁移（如单数扫描周期）平滑；
 * - 治理键（GOVERNED_CONFIG_KEYS）在新版权限策略接线后由 /api/admin/access-policy 管理，
 *   通用配置接口不再读写；严格轨（治理模式）下 MR 专属账号名单（STRICT_MR_ACCOUNT_KEYS）
 *   同样禁改——权限一律走新版消息路由，不再按配置名单放行；
 * - 退役键（RETIRED_CONFIG_KEYS）随功能下线，任何模式都不再提供后台编辑；
 *   磁盘旧值仅作兼容读取（如 pi_cwd 只用于已知历史路径的出站脱敏）；
 * - 键名别名在 config/loader.ts 单点维护：读取兼容旧拼写，显示/保存都归一到现行键。
 *
 * 默认群与提示词的真实消费者核验（2026-12 ACP 收口）：
 * - `group_id`（默认群 ID）TypeScript 侧无消费者，仅 Python chat_key 兜底使用 → 不入本清单；
 * - 提示词/文案无配置键：现行项 prompts/acp-qa.md 与 templates/acp-help-text.md、
 *   共享回退项 prompts/qa.md 与 templates/help-text.md（留给现网 Python）走后台 L2 文件接口编辑。
 */
const ADMIN_CONFIG_KEYS: ReadonlySet<string> = new Set([
  // 身份与称呼
  "bot_display_name", "bot_mention_names", "self_sender", "admin_acct",
  // 群与接入控制（group_ids 仍被 MR 进度摘要消费，由通用配置接口编辑；群白/黑名单与群内成员名单已退役，见 RETIRED_CONFIG_KEYS）
  "group_ids",
  "group_behaviors", "internal_group_ids", "public_sender_max_rounds",
  // 会话与群上下文
  "session_idle_sec", "group_context_max_messages", "group_context_ttl_sec",
  "session_topic_enabled", "session_topic_max", "session_chitchat_split",
  // 回复整形与意图路由
  "answer_timeout_sec", "max_reply_len", "send_chunk_chars", "reply_question_max_chars",
  "router_timeout_sec", "enable_intent_router",
  // Agent 运行（ACP 唯一后端：全局并发槽 / 日志分析追问有效期 / 待确认状态有效期）
  "agent_global_slots", "agent_log_session_ttl_sec", "pending_ttl_sec",
  // MR 检视与进度（features/mr-review 实际消费面；账号名单键严格轨禁改，见 STRICT_MR_ACCOUNT_KEYS）
  "mr_progress_allowed", "mr_progress_allowed_by_group",
  "mr_progress_intent_max_chars", "mr_progress_intent_mode", "mr_progress_intent_timeout_sec",
  "mr_queue_enabled", "mr_queue_max", "mr_queue_ttl_sec",
  "mr_review_context_max_lines", "mr_review_dedup_window_sec", "mr_review_depth",
  "mr_review_emoji_map", "mr_review_max_concurrent", "mr_review_summary_reply",
  "mr_review_timeout_sec", "mr_review_tool_budget", "mr_review_trigger_accounts",
  // 扫描与记录（L0，需重启）
  "source_repo", "module_scan_interval_sec", "records_dir",
  // 说明：enable_config_hot_reload 不入本清单——TS 进程的 5 秒热加载（loader.checkReload）
  // 并不受该键控制，提供编辑即是对界面的错误承诺；键本身留给 Python 侧按需消费。
])

/** 旧键名 → 现行键名的读取兼容与落盘归一在 config/loader.ts 单点维护（写入时同步清旧键）。 */
export { canonicalConfigKey, canonicalConfigRecord } from "../config/loader.js"

/** 新版权限策略接线后由 /api/admin/access-policy 管理的旧名单键：通用配置接口不再读写。 */
export const GOVERNED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "admins", "team_members",
  "dm_whitelist", "dm_blacklist",
  "sender_whitelist", "sender_blacklist",
])

/** 严格轨（治理模式）禁改的 MR 专属账号名单键：触发/进度权限一律走新版消息路由。 */
export const STRICT_MR_ACCOUNT_KEYS: ReadonlySet<string> = new Set([
  "mr_progress_allowed", "mr_progress_allowed_by_group", "mr_review_trigger_accounts",
])

/**
 * 已退役键：随功能下线不再提供后台编辑。磁盘旧值仅作兼容读取：
 * - role_policies / team_workspace_root：Pi 会话策略与团队工作区随 ACP 升级下线；
 * - faq_path：答疑知识改为 prompts/acp-qa.md（ACP 助手自带知识），不再注入旧 FAQ 文件路径；
 * - pi_cwd：仅出站脱敏仍读磁盘旧值（已知历史路径），不提供编辑；
 * - group_whitelist / group_blacklist / group_member_whitelist / group_member_blacklist：
 *   旧群门禁已下线，群聊与私聊统一按 access_policy 的工号黑白名单管控；磁盘旧值留给
 *   Python 回退与迁移预览（群白/黑名单汇总为群列表，群内黑名单并入黑名单建议），后台不再读写。
 */
export const RETIRED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "role_policies", "team_workspace_root", "faq_path", "pi_cwd",
  "group_whitelist", "group_blacklist", "group_member_whitelist", "group_member_blacklist",
])

/** 该键是否为 TypeScript 后台实际消费的生效配置字段（以装配为依据，不依赖共享 schema 版本）。 */
export function isAdminConfigKey(key: string): boolean {
  return ADMIN_CONFIG_KEYS.has(key)
}

/**
 * 只限进程环境变量的保留命名空间：WeKnora 知识治理的设置（上游地址、两把上游密钥、两个向量模型 ID、
 * 后台入口 origin）只从环境变量读取，不属于 config.json / local.json。操作员误写进旧配置文件时，
 * 通用配置接口既不回显也不接受——按整个命名空间判定，不逐项枚举，其中两项是上游密钥。
 * Windows 的环境变量名不区分大小写，判定同样不区分。
 */
const RESERVED_ENV_CONFIG_PREFIX = ["SMBOT_WEKNORA_", "SMBOT_HINDSIGHT_"]

/** 该键是否落在只限环境变量的保留命名空间（大小写不敏感）。 */
export function isReservedEnvConfigKey(key: string): boolean {
  return RESERVED_ENV_CONFIG_PREFIX.some(prefix => key.toUpperCase().startsWith(prefix))
}
