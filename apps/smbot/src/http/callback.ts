import type { FastifyInstance } from "fastify"
import { validAccount, DEFAULT_PATTERNS } from "../validators.js"
import { log } from "../logger.js"

export interface CallbackDeps {
  sendText: (account: string, text: string) => Promise<void>
  enqueueReview?: (payload: { sender: string; groupId: string; text: string; msgId: string }) => Promise<void>
  adminAcct: () => string
  accountPatterns?: { person?: RegExp | string; group?: RegExp | string }
}

export async function registerCallbackRoutes(app: FastifyInstance, deps: CallbackDeps): Promise<void> {
  app.post("/send", async (req, reply) => {
    const bodyObj = req.body
    const body = typeof bodyObj === "string" ? bodyObj : JSON.stringify(bodyObj ?? {})
    let data: Record<string, unknown> | null = null
    try { data = (typeof bodyObj === "object" && bodyObj) ? bodyObj as Record<string, unknown> : JSON.parse(body) as Record<string, unknown> } catch { data = null }
    const account = String((data?.account ?? "") as string).trim()
    const text = String((data?.text ?? "") as string).trim()
    if (!account || !text) {
      return reply.code(400).send({ ok: false, error: "account and text required, got body: " + body.slice(0, 200) })
    }
    if (!validAccount(account, deps.accountPatterns ?? DEFAULT_PATTERNS)) {
      log("回调", `账号格式无效被拒: ${JSON.stringify(account)}`)
      return reply.code(400).send({
        ok: false,
        error: `invalid account format: ${JSON.stringify(account)}。有效格式：拼音首字母+8位数字(如 h00914276) 或 拼音首字母+wx+数字(如 twx1159283)`,
      })
    }
    try {
      await deps.sendText(account, text)
      log("回调", `已发送给 ${account}: ${text.slice(0, 60)}`)
      return { ok: true }
    } catch (e) {
      log("回调", `发送失败: ${e}`)
      return reply.code(500).send({ ok: false, error: String(e) })
    }
  })

  app.post("/review", async (req, reply) => {
    const data = (req.body ?? {}) as Record<string, unknown>
    const sender = String(data.sender || deps.adminAcct()).trim()
    if (sender.toLowerCase() !== deps.adminAcct().toLowerCase()) {
      return reply.code(403).send({ ok: false, error: "forbidden" })
    }
    const url = String(data.url || "").trim()
    const mrId = String(data.mrId || "").trim()
    let text = String(data.text || "").trim()
    if (!text) {
      if (url) text = url
      else if (mrId) text = `补检 ${mrId}`
      else return reply.code(400).send({ ok: false, error: "url or mrId or text required" })
    }
    const gid = String(data.groupId || "").trim() || "0"
    const parsed = { groupId: gid, sender, text, msgId: `inject-${Date.now()}` }
    if (deps.enqueueReview) await deps.enqueueReview(parsed)
    log("注入", `sender=${sender} gid=${gid} text=${text.slice(0, 80)}`)
    return { ok: true, mode: "queued", note: "已按真实消息流程受理，结果见群/私信回执" }
  })
}
