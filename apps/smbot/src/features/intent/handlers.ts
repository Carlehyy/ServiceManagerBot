/** 意图 handler（对拍 eabot/intent/handlers.py 中 help/chitchat/skill/qa/session/config）。 */
import path from "node:path"
import { pyRegex } from "../../pyre.js"
import { DATA_FILE_DEFAULTS } from "../../paths.js"
import { groupIdFromKey, isDmKey, isGroupKey, normalizeId, personIdFromKey } from "../../session/keys.js"
import { fmtTime } from "../util.js"
import {
  adminAcct, answerTimeout, botName, clip, infoRedline, isAdmin, kbReply, maxReplyLen,
  outboundHint, roleOf,
  type BotDeps, type HandlerInput, type HandlerResult,
} from "../context.js"

export interface CoreHandlerDeps extends BotDeps {
  /** 群 → 行为模式（default / mr_review）。 */
  groupBehavior: (groupId: string) => string
  reloadConfig?: () => "changed" | "same" | { error: string }
  configSnapshot?: () => Record<string, unknown>
}

function absOrJoin(baseDir: string, p: string): string {
  return path.isAbsolute(p) ? p : path.join(baseDir, p)
}

const SKILL_FALLBACK: Record<string, string> = { codehub: "codehub-skill", onebox: "onebox-cli", wiki: "wiki-cli" }

export function stripCommandPrefix(text: string, intent: string): string {
  const s = text.trim().replace(pyRegex(`^/${intent}\\s*`, "i"), "").trim()
  return s || text
}

/** 群聊闲聊可独立成会话；私聊同一个人的闲聊与答疑共用一个会话，才能记得刚聊过什么。 */
export function chitchatScene(d: BotDeps, chatKey = ""): "chitchat" | "chat" {
  if (chatKey && isDmKey(chatKey)) return "chat"
  return d.live("session_chitchat_split", true) ? "chitchat" : "chat"
}

function key(d: BotDeps, chatKey: string, scene: string): string {
  return d.router.key(chatKey, scene, "", d.live<string[]>("internal_group_ids", []))
}

export function handleHelp(d: BotDeps): HandlerResult {
  return kbReply(d.templates.text("help-text.md") || "（能力清单模板缺失，请检查 templates/help-text.md）")
}

export async function handleChitchat(d: BotDeps, h: HandlerInput): Promise<HandlerResult> {
  const prompt = d.prompts.get("chitchat", {
    question: h.question, context: h.context.slice(0, isDmKey(h.chatKey) ? 2200 : 300), info_redline: infoRedline(d, h.chatKey),
    outbound_hint: outboundHint(d, h.sender),
  })
  const answer = (await d.agent.ask(prompt, key(d, h.chatKey, chitchatScene(d, h.chatKey)), { kind: "chat", requesterId: h.sender, role: roleOf(d, h.sender) })) || "收到～"
  return kbReply(clip(answer, maxReplyLen(d)))
}

export async function handleSkill(d: BotDeps, intent: string, h: HandlerInput): Promise<HandlerResult> {
  const names = d.templates.load("skill-names.json")
  const skill = typeof names[intent] === "string" ? String(names[intent]) : SKILL_FALLBACK[intent] ?? intent
  const prompt = d.prompts.get("skill-operation", {
    skill_name: skill, user_cmd: stripCommandPrefix(h.question, intent), context: h.context.slice(0, 200),
    info_redline: infoRedline(d, h.chatKey), outbound_hint: outboundHint(d, h.sender),
  })
  const answer = (await d.agent.ask(prompt, key(d, h.chatKey, "chat"), { timeoutSec: answerTimeout(d) * 2, kind: "chat", requesterId: h.sender, role: roleOf(d, h.sender) })) || "操作未能完成，请稍后再试。"
  return kbReply(clip(answer, maxReplyLen(d)))
}

/** 答疑（answer_question）：FAQ 优先 → 源码分析；私聊不限长，群聊截断。 */
export async function answerQuestion(d: CoreHandlerDeps, h: HandlerInput): Promise<HandlerResult> {
  const isPrivate = isDmKey(h.chatKey)
  const gid = isGroupKey(h.chatKey) ? groupIdFromKey(h.chatKey) : ""
  const mrFaq = gid && d.groupBehavior(gid) === "mr_review" ? path.join(d.baseDir, DATA_FILE_DEFAULTS.faq_mr_review) : ""
  const prompt = d.prompts.get("qa", {
    question: h.question,
    scope_line: isPrivate ? "私聊中有这么一个问题" : "群里有这么一个问题",
    length_line: isPrivate ? "最终输出完整、清晰的回答，可分段、可用列表，不要加字数限制。" : "最终只输出可直接发回群里的极简回答（100 字以内，最多 2 句话，不要列表）。",
    image_hint: h.imagePath ? `以下是用户发来的图片/文件路径，请用 Read 工具查看其内容：\n${h.imagePath}\n\n` : "",
    context: h.context,
    // live("faq_path") 在装配层已经是绝对路径；相对路径才拼 baseDir（直接 path.join 会得到 base\\base\\data\\FAQ.md 这种无效路径）。
    faq_path: absOrJoin(d.baseDir, String(d.live("faq_path", DATA_FILE_DEFAULTS.faq))),
    mr_faq_path: mrFaq,
    mr_knowledge_path: mrFaq ? path.join(d.baseDir, "prompts", "_shared", "mr-knowledge.md") : "",
    source_repo: String(d.live("source_repo", "")),
    modules_desc: String(d.live("modules_desc", "")),
    info_redline: infoRedline(d, h.chatKey),
    // send_msg.py 主动外发指引按角色条件化：仅管理员交办场景保留（说明书 §2.4/§7）
    outbound_hint: outboundHint(d, h.sender),
  })
  const answer = await d.agent.ask(prompt, key(d, h.chatKey, "chat"), { timeoutSec: answerTimeout(d) * 2, kind: "chat", requesterId: h.sender, role: roleOf(d, h.sender) })
  if (!answer) return { answer: "抱歉，这个问题处理超时或未能生成回答，请稍后重试，或简化问题后再问。", fromKb: false, writeKb: true }
  return { answer: isPrivate ? answer : clip(answer, maxReplyLen(d)), fromKb: false, writeKb: true }
}

const SESSION_FMT = "session-formats.json"

function sessionRender(d: BotDeps, k: string, ctx: Record<string, unknown>): string {
  return d.templates.render(SESSION_FMT, k, ctx, `[${k}] ` + Object.values(ctx).map(String).join(" "))
}

/** /会话 命令族：列表 / 新话题 / 切槽 / 重置（管理员或本人会话）。 */
export function handleSession(d: BotDeps, h: HandlerInput): HandlerResult {
  const ck = h.chatKey
  const q = h.question.trim()
  const topicOn = d.live("session_topic_enabled", true)
  if (q.startsWith("/新话题")) {
    if (!topicOn) return kbReply(sessionRender(d, "topic_disabled", {}))
    return kbReply(sessionRender(d, "topic_rotated", { topic: d.router.rotateTopic(ck, "chat") }))
  }
  const body = q.replace(/^\/会话(列表)?\s*/u, "").trim()
  if (body.startsWith("切")) {
    const arg = body.slice(1).trim()
    if (!topicOn) return kbReply(sessionRender(d, "topic_disabled", {}))
    if (d.router.switchTopic(ck, "chat", arg)) return kbReply(sessionRender(d, "topic_switched", { topic: arg }))
    return kbReply(sessionRender(d, "topic_invalid", { topic: arg || "?", max: Number(d.live("session_topic_max", 5)) || 5 }))
  }
  if (body.startsWith("重置")) {
    const k = key(d, ck, "chat")
    if (!isAdmin(d, h.sender)) {
      const person = personIdFromKey(ck)
      if (!(isDmKey(ck) || (person && normalizeId(h.sender) === person))) return kbReply(sessionRender(d, "reset_denied", {}))
    }
    d.agent.agent.dropSession(k)
    d.store.drop(k)
    return kbReply(sessionRender(d, "reset_done", { session_key: k }))
  }
  const rows = d.router.listSessions(ck)
  const bn = botName(d)
  if (!rows.length) return kbReply(sessionRender(d, "list_empty", { bot_display_name: bn }))
  const lines = [sessionRender(d, "list_header", { bot_display_name: bn, count: rows.length })]
  const cur = d.router.currentTopic(ck, "chat")
  for (const r of rows.slice(0, 10)) {
    const ts = Number(r.updated_at ?? 0)
    const updated = ts ? fmtTime(new Date(ts * 1000)).slice(5) : "-"
    const mark = r.scene === "chat" && r.topic === cur ? " ←当前" : ""
    lines.push(sessionRender(d, "list_item", { scene: r.scene, scope: r.scope, tier: r.tier, topic: String(r.topic) + mark, updated }))
  }
  lines.push(sessionRender(d, "list_footer", {}))
  return kbReply(lines.join("\n"))
}

/** /config：管理员热重载或查看关键生效值。 */
export function handleConfig(d: CoreHandlerDeps, h: HandlerInput): HandlerResult {
  const bn = botName(d)
  if (!isAdmin(d, h.sender)) return kbReply(`🤖【${bn}】/config 仅管理员可用`)
  const body = h.question.replace(pyRegex("^/config\\b|^/配置\\b", "i"), "").trim().toLowerCase()
  if (body.startsWith("show") || body.startsWith("查看")) {
    const cfg = d.configSnapshot?.() ?? {}
    const n = (k: string) => (Array.isArray(cfg[k]) ? (cfg[k] as unknown[]).length : 0)
    return kbReply([
      `🤖【${bn}】当前生效配置（L1）`,
      `  group_id: ${cfg.group_id ?? ""}`,
      `  group_ids: ${n("group_ids")} 个群`,
      `  internal_group_ids: ${n("internal_group_ids")} 个群`,
      `  bot_display_name: ${bn}`,
      `  admin_acct: ${adminAcct(d)}`,
      `  max_reply_len: ${maxReplyLen(d)}`,
      `  public_sender_max_rounds: ${cfg.public_sender_max_rounds ?? ""}`,
      `  enable_config_hot_reload: ${cfg.enable_config_hot_reload ?? true}`,
    ].join("\n"))
  }
  const r = d.reloadConfig?.() ?? "same"
  if (typeof r === "object") return kbReply(`🤖【${bn}】重载失败：${r.error}`)
  return kbReply(r === "changed" ? `🤖【${bn}】配置已热重载（L1 已生效；L0 变更需重启）` : `🤖【${bn}】配置已重载（内容无变化）`)
}
