import { describe, expect, it } from "vitest"
import { USER, makeBot, msg } from "./helpers.js"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe("连发消息插入当前会话", () => {
  it("上一条还在生成时，新消息立刻入会话并取消当前回复，合并后继续，不丢第一条", async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let answering = 0
    const { bot, outbox, agent } = makeBot({
      reply: async (p) => {
        if (p.includes("意图分类器")) return "qa"
        answering += 1
        if (answering === 1) {
          await gate
          return "第一份答案"
        }
        return "合并后的答案"
      },
    })
    const p1 = bot.orchestrator.safeHandle(msg({ text: "问题一" }))
    for (let i = 0; i < 50 && answering === 0; i++) await sleep(10)
    expect(answering).toBe(1)
    const p2 = bot.orchestrator.safeHandle(msg({ text: "问题二" }))
    await p2
    release()
    await p1
    await bot.orchestrator.idle()

    const texts = outbox.frames.map((f) => String(f.params.text ?? f.params.replyContent ?? ""))
    expect(texts.some((t) => t.includes("第一份答案"))).toBe(false)
    expect(texts.some((t) => t.includes("合并后的答案"))).toBe(true)
    const qa = agent.calls.filter((c) => !c.once && !c.prompt.includes("意图分类器"))
    expect(qa.some((c) => c.prompt.includes("问题一") && c.prompt.includes("问题二"))).toBe(true)
    bot.close()
  })

  it("不同会话仍然并行，互不等待", async () => {
    const order: string[] = []
    let releaseA!: () => void
    const gateA = new Promise<void>((r) => { releaseA = r })
    const { bot, outbox } = makeBot({
      reply: async (p, key) => {
        if (p.includes("意图分类器")) return "qa"
        if (key.includes("dm_z00100001") || p.includes("甲的问题")) {
          order.push("A-start")
          await gateA
          order.push("A-end")
          return "答甲"
        }
        order.push("B")
        return "答乙"
      },
    })
    const a = bot.orchestrator.safeHandle(msg({ sender: "z00100001", text: "甲的问题" }))
    for (let i = 0; i < 50 && !order.includes("A-start"); i++) await sleep(10)
    const b = bot.orchestrator.safeHandle(msg({ sender: "h00914276", text: "乙的问题" }))
    await b
    expect(order).toContain("B")
    expect(order).not.toContain("A-end")
    releaseA()
    await a
    const texts = outbox.frames.map((f) => String(f.params.text ?? f.params.replyContent ?? ""))
    expect(texts.some((t) => t.includes("答甲"))).toBe(true)
    expect(texts.some((t) => t.includes("答乙"))).toBe(true)
    bot.close()
  })
})
