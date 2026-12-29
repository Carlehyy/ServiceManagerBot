import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { InferenceError, inferenceReasons } from "../model-config/inference-error.js"
import { log } from "../logger.js"

const delays = [6000, 18000]
const messages = {
  ...inferenceReasons,
  timeout: "模型在 60 秒内未完成拟稿",
  json: "模型返回的内容不是有效的 JSON",
  missing: "模型没有返回回复正文",
  invalid: "模型返回的回复正文格式无效或超过 4000 字",
  format: "模型返回的草稿格式不完整",
  unavailable: "对话模型配置已变化，请重新选择模型",
  worker: "拟稿服务暂时不可用",
}
type Reason = keyof typeof messages
export type Failure = { reason: Reason; retryable: boolean; status?: number }

export function failure(error: unknown, timedOut: boolean): Failure {
  if (timedOut) return { reason: "timeout", retryable: true }
  if (error instanceof SyntaxError) return { reason: "json", retryable: true }
  if (error instanceof z.ZodError) return { reason: "format", retryable: true }
  if (error instanceof InferenceError) {
    return { reason: error.code, status: error.status,
      retryable: error.retryable || ["model_rate", "model_reply", "model_endpoint"].includes(error.code) ||
        (error.status !== undefined && error.status >= 500 && error.status < 600) }
  }
  return { reason: "worker", retryable: true }
}

export function retryStatus(reason: string, waiting: boolean, attempts: number, generation: number, status: number) {
  if (waiting && generation) return "正在重新拟回复"
  const detail = Object.hasOwn(messages, reason) ? messages[reason as Reason] : messages.worker
  const code = Number.isInteger(status) && status >= 400 && status < 600 ? `（HTTP ${status}）` : ""
  const result = waiting ? "将自动重试生成草稿" : generation ? "重新拟回复失败"
    : attempts > delays.length ? "已重试两次，仍未生成草稿" : "未生成草稿"
  return result + "。" + detail + code + "。"
}

export type Pair = { recipient: number; sender: number }

export function cancelRetry(db: DatabaseSync, pair: Pair) {
  db.prepare("DELETE FROM chat_reply_attempts WHERE recipient=? AND sender=?").run(pair.recipient, pair.sender)
}

// Record only the identifiers of the original batch. No copied private text, model output or error details.
export function recordAttempt(db: DatabaseSync, pair: Pair, batch: number[], model: string, revision: number,
  attempt: number, now: number, generation: number, problem?: Failure) {
  const { recipient, sender } = pair
  const last = batch[batch.length - 1]!
  const delay = !generation && problem?.retryable ? delays[attempt - 1] : undefined
  if (problem) {
    db.prepare(`
      INSERT OR REPLACE INTO chat_reply_attempts(recipient,sender,last,batch,model,revision,attempts,reason,due,generation,http_status)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
    `).run(recipient, sender, last, JSON.stringify(batch), model, revision, attempt, problem.reason, delay ? now + delay : null,
      generation, problem.status ?? null)
  } else if (attempt > 1 || generation) cancelRetry(db, pair)
  if (problem || attempt > 1 || generation) log("私聊拟稿", JSON.stringify({
    attempt, generation, reason: problem?.reason ?? "recovered", status: problem?.status, retryInMs: delay,
  }))
}
