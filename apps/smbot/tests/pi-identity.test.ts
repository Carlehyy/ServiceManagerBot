import path from "node:path"
import { describe, expect, it } from "vitest"
import { PromptStore } from "../src/templates/store.js"
import {
  BOT_IDENTITY_NAME,
  IDENTITY_SYSTEM_PROMPT,
  IDENTITY_CHITCHAT_FALLBACK,
  claimsWeitsmIdentity,
  composePiSystemPrompt,
  scrubChitchatIdentity,
} from "../src/agent/pi/identity.js"

describe("服务经理Bot 人设", () => {
  it("系统提示自称服务经理Bot，并禁止 WeITSM 自称", () => {
    expect(BOT_IDENTITY_NAME).toBe("服务经理Bot")
    expect(IDENTITY_SYSTEM_PROMPT).toContain("服务经理Bot")
    expect(IDENTITY_SYSTEM_PROMPT).toContain("服务经理团队")
    expect(IDENTITY_SYSTEM_PROMPT).toMatch(/不要自称 WeITSM/)
    expect(claimsWeitsmIdentity(IDENTITY_SYSTEM_PROMPT)).toBe(false)
  })

  it("compose 把平台人设放在工作区/默认系统提示前面", () => {
    const out = composePiSystemPrompt("You are a coding assistant.", "extra")
    expect(out.startsWith(IDENTITY_SYSTEM_PROMPT)).toBe(true)
    expect(out.indexOf("服务经理Bot")).toBeLessThan(out.indexOf("coding assistant"))
    expect(out).toContain("extra")
  })

  it("能识别把自身定位成 WeITSM 助手的回复，但不误伤提及业务系统", () => {
    expect(claimsWeitsmIdentity("你好呀，我是群里的小助手，主要负责帮忙处理 WeITSM 相关的事务和答疑～")).toBe(true)
    expect(claimsWeitsmIdentity("我是 WeITSM 助手")).toBe(true)
    expect(claimsWeitsmIdentity("我是WeITSM机器人")).toBe(true)
    expect(claimsWeitsmIdentity("你好呀～有什么需要帮忙的随时说，WeITSM 的问题或者日常事务都可以找我😄")).toBe(true)
    expect(claimsWeitsmIdentity("有什么 WeITSM 问题都可以问我")).toBe(true)
    expect(claimsWeitsmIdentity("我是服务经理Bot，可以协助处理 WeITSM 系统相关事务和答疑。")).toBe(false)
    expect(claimsWeitsmIdentity("服务经理团队的助手，WeITSM 是我们协助对接的业务系统。")).toBe(false)
    expect(claimsWeitsmIdentity("WeITSM 里这个模块是用来提单的")).toBe(false)
  })

  it("闲聊出站命中人设偏差时替换兜底，答疑不整段替换", () => {
    const bad = "你好呀～有什么需要帮忙的随时说，WeITSM 的问题或者日常事务都可以找我😄"
    expect(scrubChitchatIdentity("chitchat", bad)).toEqual({ text: IDENTITY_CHITCHAT_FALLBACK, changed: true })
    expect(scrubChitchatIdentity("qa", bad)).toEqual({ text: bad, changed: false })
    expect(scrubChitchatIdentity("chitchat", "你好，我是服务经理Bot。")).toEqual({ text: "你好，我是服务经理Bot。", changed: false })
  })

  it("chitchat / qa 提示词含服务经理Bot 人设，不含 WeITSM 自称", () => {
    const store = new PromptStore(path.resolve("prompts"))
    const chat = store.get("chitchat", { question: "你好，你是谁", context: "", info_redline: "", outbound_hint: "" })
    const qa = store.get("qa", { question: "你好，介绍一下你自己", scope_line: "私聊中有这么一个问题", length_line: "", image_hint: "", context: "", faq_path: "", mr_faq_path: "", mr_knowledge_path: "", source_repo: "", modules_desc: "", info_redline: "", outbound_hint: "" })
    for (const p of [chat, qa]) {
      expect(p.startsWith("你是「服务经理Bot」")).toBe(true)
      expect(p).toMatch(/不要自称 WeITSM 助手/)
      expect(claimsWeitsmIdentity(p)).toBe(false)
    }
    expect(chat).toMatch(/问候、寒暄时不要主动提起 WeITSM/)
  })
})
