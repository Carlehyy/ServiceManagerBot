/**
 * 回调端口 /send、/review·默认停用（permission-governance）专用测试：
 * - 生产形态（disabled:true 或未注入 sendText）：/send、/review 一律 410（无身份通道不再开放）；
 * - 旧独立单测显式注入 legacy sendText（disabled 未设）：/send 保持旧直发行为；
 * - /review 旧注入语义仅在 disabled 未设时可用（生产 disabled:true 下 410）。
 */
import Fastify from "fastify"
import { describe, expect, it } from "vitest"
import { registerCallbackRoutes } from "../src/http/callback.js"

const ADMIN = "h00914276"

async function app(deps: Parameters<typeof registerCallbackRoutes>[1]) {
  const app = Fastify({ logger: false })
  await registerCallbackRoutes(app, deps)
  return app
}

describe("callback /send、/review·默认停用", () => {
  it("生产形态 disabled:true：/send、/review 一律 410（即便注入了 sendText）", async () => {
    const a = await app({
      disabled: true,
      sendText: async () => { throw new Error("不应被调用") },
      adminAcct: () => ADMIN,
    })
    const send = await a.inject({ method: "POST", url: "/send", payload: { account: ADMIN, text: "内容" } })
    expect(send.statusCode).toBe(410)
    expect(send.json().ok).toBe(false)
    const review = await a.inject({ method: "POST", url: "/review", payload: { sender: ADMIN, text: "补检 123" } })
    expect(review.statusCode).toBe(410)
    await a.close()
  })

  it("未注入 sendText（生产缺省形态）：/send 410；/review 仍按 adminAcct 旧门禁（非管理员 403）", async () => {
    const a = await app({ adminAcct: () => ADMIN })
    const send = await a.inject({ method: "POST", url: "/send", payload: { account: ADMIN, text: "内容" } })
    expect(send.statusCode).toBe(410)
    const review = await a.inject({ method: "POST", url: "/review", payload: { sender: "z00100001", text: "补检 123" } })
    expect(review.statusCode).toBe(403)
    await a.close()
  })

  it("旧独立单测显式注入 legacy sendText：/send 保持旧直发行为（合法 200 / 缺参 400 / 非法账号 400 / 失败 500）", async () => {
    const sent: Array<[string, string]> = []
    const a = await app({
      sendText: async (account, text) => { sent.push([account, text]) },
      adminAcct: () => ADMIN,
    })
    const ok = await a.inject({ method: "POST", url: "/send", payload: { account: ADMIN, text: "内容" } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ ok: true })
    expect(sent).toEqual([[ADMIN, "内容"]])
    expect((await a.inject({ method: "POST", url: "/send", payload: { account: "", text: "x" } })).statusCode).toBe(400)
    expect((await a.inject({ method: "POST", url: "/send", payload: { account: "bad-account!", text: "x" } })).statusCode).toBe(400)
    const boom = await app({ sendText: async () => { throw new Error("通道不可用") }, adminAcct: () => ADMIN })
    expect((await boom.inject({ method: "POST", url: "/send", payload: { account: ADMIN, text: "x" } })).statusCode).toBe(500)
    await boom.close()
    await a.close()
  })

  it("旧 /review 注入语义仅在 disabled 未设时可用：adminAcct 匹配受理，不匹配 403，缺参 400", async () => {
    const queued: Array<{ sender: string; text: string }> = []
    const a = await app({
      adminAcct: () => ADMIN,
      enqueueReview: async (p) => { queued.push({ sender: p.sender, text: p.text }) },
    })
    const ok = await a.inject({ method: "POST", url: "/review", payload: { sender: ADMIN, url: "https://x/1" } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().mode).toBe("queued")
    expect(queued).toHaveLength(1)
    expect(queued[0]!.sender).toBe(ADMIN)
    expect((await a.inject({ method: "POST", url: "/review", payload: { sender: "z00100001", text: "x" } })).statusCode).toBe(403)
    expect((await a.inject({ method: "POST", url: "/review", payload: { sender: ADMIN } })).statusCode).toBe(400)
    await a.close()
  })
})
