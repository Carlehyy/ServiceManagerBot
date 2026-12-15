/** 协作模式（对拍 handlers.handle_teamwork + wsbot /teamwork 切换）：进入后消息直连 agent，再发 /teamwork 退出。 */
import { pyRegex } from "../pyre.js"
import { acpFailure, answerTimeout, botName, clip, infoRedline, kbReply, maxReplyLen, outboundHint, roleOf, type BotDeps, type HandlerInput, type HandlerResult } from "./context.js"
import { log } from "../logger.js"

interface TeamworkInfo {
  session_id: string
  ts: number
  task: string
}

const PREFIX = pyRegex("^/(teamwork|协作)\\s*", "i")

export class TeamworkService {
  constructor(private readonly d: BotDeps) {}

  private all(): Record<string, TeamworkInfo> {
    return this.d.store.section<Record<string, TeamworkInfo>>("teamwork", {})
  }

  private put(chatKey: string, info: TeamworkInfo | null): void {
    this.d.store.update<Record<string, TeamworkInfo>>("teamwork", (cur) => {
      const next = { ...(cur ?? {}) }
      if (info) next[chatKey] = info
      else delete next[chatKey]
      return next
    })
  }

  key(chatKey: string): string {
    return this.d.router.key(chatKey, "teamwork", "", this.d.live<string[]>("internal_group_ids", []))
  }

  /** 内存态或 agent 会话任一存在即活跃（首次 ask 失败时会话可能已建出）。 */
  isActive(chatKey: string): boolean {
    return Boolean(this.all()[chatKey]?.session_id) || this.d.agent.agent.hasSession(this.key(chatKey))
  }

  info(chatKey: string): TeamworkInfo | undefined {
    return this.all()[chatKey]
  }

  /**
   * /teamwork 切换：裸命令且已在协作 → 退出；否则进入（开新会话）。
   * 返回 { reply: 立即回执, task: 需要立刻执行的首条任务（可空） }。
   */
  toggle(chatKey: string, question: string): { reply: string; task: string; exited: boolean } {
    const task = question.trim().replace(PREFIX, "").trim()
    const bn = botName(this.d)
    if (!task && this.all()[chatKey]?.session_id) {
      this.put(chatKey, null)
      this.d.agent.agent.dropSession(this.key(chatKey))
      return { reply: `🤖【${bn}·协作】已退出协作模式，后续消息恢复正常路由。`, task: "", exited: true }
    }
    this.d.agent.agent.dropSession(this.key(chatKey))
    this.put(chatKey, { session_id: "", ts: Date.now() / 1000, task })
    return {
      reply: task ? `🤖【${bn}·协作】已进入协作模式。` : `🤖【${bn}·协作】已进入协作模式，请描述你要做的任务。`,
      task, exited: false,
    }
  }

  async handle(h: HandlerInput): Promise<HandlerResult> {
    const info = this.all()[h.chatKey]
    const first = !info?.session_id
    const userMsg = (first ? h.question.trim().replace(PREFIX, "").trim() || h.question.trim() : h.question.trim()) || "请开始。"
    const key = this.key(h.chatKey)
    const timeoutSec = answerTimeout(this.d) * 3
    let answer = ""
    if (first) {
      const intro = info?.task ? `群成员发起了以下任务：${info.task}` : `群成员说：${userMsg}`
      const prompt = this.d.prompts.get("teamwork", {
        intro_line: intro, context: h.context.slice(0, 200), info_redline: infoRedline(this.d, h.chatKey), outbound_hint: outboundHint(this.d, h.sender),
      })
      const res = await this.d.agent.askResult(prompt, key, { timeoutSec, kind: "teamwork", requesterId: h.sender, role: roleOf(this.d, h.sender), source: h.agentSource })
      const failure = acpFailure(h, res)
      if (failure) return failure
      if (res.ok) {
        this.put(h.chatKey, { session_id: res.sessionId, ts: Date.now() / 1000, task: info?.task ?? "" })
        log("协作", `新会话: ${h.chatKey} → ${res.sessionId}`)
      }
      answer = res.ok ? res.text : ""
    } else {
      const res = await this.d.agent.askResult(this.d.prompts.get("teamwork-followup", { user_msg: userMsg }), key, { timeoutSec, kind: "teamwork", requesterId: h.sender, role: roleOf(this.d, h.sender), source: h.agentSource })
      const failure = acpFailure(h, res)
      if (failure) return failure
      const cur = this.all()[h.chatKey]
      if (!res.ok && (res.error === "http_404" || res.error === "session_lost")) {
        this.d.agent.agent.dropSession(key)
        if (cur) this.put(h.chatKey, { ...cur, session_id: "" })
      }
      const now = this.all()[h.chatKey]
      if (now) this.put(h.chatKey, { ...now, ts: Date.now() / 1000 })
      answer = res.ok ? res.text : ""
    }
    return kbReply(clip(answer || "协作处理未能完成，请稍后再试。", maxReplyLen(this.d)))
  }
}
