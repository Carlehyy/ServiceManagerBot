export class PushError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

export function pushErrorResponse(error: unknown): { status: number; body: { code: string; error: string } } {
  return error instanceof PushError
    ? { status: error.status, body: { code: error.code, error: error.message } }
    : { status: 500, body: { code: "message_push_failed", error: "消息推送操作未完成" } }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
