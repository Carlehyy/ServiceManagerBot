/** 服务经理智能团队 异常分类。 */
export class SmbotError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SmbotError"
  }
}

export class ConfigError extends SmbotError {
  constructor(message: string) {
    super(message)
    this.name = "ConfigError"
  }
}
