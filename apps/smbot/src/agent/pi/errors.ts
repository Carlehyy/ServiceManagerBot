/** Pi 权限门失败：拒绝启动该次 Agent，不回退到 ask，也不悄悄换后端。 */
export class PiGateError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = "PiGateError"
    this.code = code
  }
}

export const PI_GATE = {
  POLICY_PARSE: "policy_parse_failed",
  YOLO_FORBIDDEN: "yolo_forbidden",
  EXTENSION_NOT_LOADED: "permission_extension_not_loaded",
  EXTENSION_VERSION: "permission_extension_version_mismatch",
  EXTENSION_LOCATION: "permission_extension_not_forced",
  ACL_DENIED: "acl_denied",
  ASK_UNSUPPORTED: "ask_denied_no_ui",
  MODEL_NOT_CONFIGURED: "pi_model_not_configured",
  ROLE_POLICY: "role_policy_bind_failed",
  /** v1 访问策略未配置/损坏（readAccessPolicy → null）：Pi 对所有人关闭。 */
  ACCESS_POLICY: "access_policy_missing",
  /** v1 访问策略下工号未授权（未列名/黑名单/角色未开 agent 能力）：不拉起 Pi。 */
  ACCESS_DENIED: "access_denied",
  /** v1 访问策略在请求排队/执行期间撤销授权：结果不交付、会话丢弃。 */
  ACCESS_REVOKED: "access_revoked",
} as const
