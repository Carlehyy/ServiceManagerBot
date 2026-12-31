// Only these categories cross the model boundary. Never attach the provider's
// response, request URL, credentials or the original exception.
export const inferenceReasons = {
  model_auth: "模型认证失败，请检查模型配置",
  model_rejected: "模型服务拒绝了请求，请检查模型和输入设置",
  model_busy: "模型服务暂时不可用，请稍后再试",
  model_rate: "模型请求受限，请检查配额或稍后再试",
  model_connection: "模型连接中断，请稍后再试",
  model_endpoint: "无法连接模型服务，请检查地址和网络",
  model_incomplete: "模型未返回完整结果，请稍后再试",
  model_output_limit: "已达到模型输出上限，请精简要求或提高最大输出",
  model_context_limit: "模型上下文不足，请精简要求或增大上下文窗口",
  model_reply: "无法读取模型回复，请检查模型与接口协议",
} as const

export class InferenceError extends Error {
  constructor(readonly code: keyof typeof inferenceReasons, readonly status?: number) {
    super(code)
  }

  get retryable() {
    return this.code === "model_connection" || this.code === "model_busy" ||
      this.code === "model_incomplete" || this.code === "model_output_limit"
  }

  static http(status: number) {
    if (status === 401 || status === 403) return new InferenceError("model_auth", status)
    if (status === 429) return new InferenceError("model_rate", status)
    if ([408, 500, 502, 503, 504].includes(status)) return new InferenceError("model_busy", status)
    return new InferenceError("model_rejected", status)
  }

  static transport(error: unknown) {
    if (error instanceof InferenceError) return error
    const cause = (error as Error | undefined)?.cause
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? (cause as NodeJS.ErrnoException | undefined)?.code
    if (code && ["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ERR_STREAM_PREMATURE_CLOSE",
      "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(code))
      return new InferenceError("model_connection")
    return new InferenceError("model_endpoint")
  }
}
