/**
 * 旧回调端口（/send、/review）：**默认停用**（permission-governance）。
 *
 * - 生产装配传 `{ disabled: true }`（index.ts）：两个入口一律 410，不再提供
 *   任何无身份的主动发送/注入通道（管理员对外派发改走 AdminDeps.pushDispatch → Messenger.push）；
 * - `disabled` 未设且显式注入 `sendText`（旧独立单测专用）：/send 保持旧直发行为（sessions-e2e 兼容），
 *   /review 保持旧的注入语义；两者都只在旧独立测试里可用；
 * - 两者都不满足（未 disabled 也未注入 sendText 的生产缺省形态）：/send 一律 410。
 */
import type { FastifyInstance } from "fastify"
import { validAccount, DEFAULT_PATTERNS } from "../validators.js"
import { log } from "../logger.js"

export interface CallbackDeps {
  /** 显式停用（生产默认传 true）：/send、/review 一律 410（与是否注入 sendText 无关）。 */
  disabled?: boolean
  /** 旧直发通道：仅供旧独立单测显式注入（disabled 未设时生效）；生产不传。 */
  sendText?: (account: string, text: string) => Promise<void>
  enqueueReview?: (payload: { sender: string; groupId: string; text: string; msgId: string }) => Promise<void>
  /** 旧 /review 的管理员账号比对来源（治理模式下该入口整体停用，不再依赖）。 */
  adminAcct?: () => string
  accountPatterns?: { person?: RegExp | string; group?: RegExp | string }
}

const GONE = { ok: false, error: "此回调入口已默认停用（无身份的主动发送/注入通道不再开放）" }

export async function registerCallbackRoutes(app: FastifyInstance, deps: CallbackDeps): Promise<void> {
  const adminAcct = (): string => (deps.adminAcct ? deps.adminAcct() : "")

  app.post("/send", async (req, reply) => {
    if (deps.disabled || !deps.sendText) {
      log("回调", `POST /send 被停用拒绝（disabled=${String(deps.disabled ?? false)}，无 sendText 通道=${String(!deps.sendText)}）`)
      return reply.code(410).send(GONE)
    }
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
    if (deps.disabled) {
      log("回调", "POST /review 被停用拒绝（disabled=true）")
      return reply.code(410).send(GONE)
    }
    const data = (req.body ?? {}) as Record<string, unknown>
    const sender = String(data.sender || adminAcct()).trim()
    if (!adminAcct() || sender.toLowerCase() !== adminAcct().toLowerCase()) {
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
