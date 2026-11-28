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
} as const
