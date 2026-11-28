/** 消息监听（对拍 eabot/watcher.py + scheduler_tasks.run_watcher_action + handlers.handle_watch）。 */
import { randomBytes } from "node:crypto"
import { pyRegex } from "../pyre.js"
import { pyFormat } from "../templates/render.js"
import { sessionKey, deriveTier } from "../session/router.js"
import { accountKind } from "../validators.js"
import { log } from "../logger.js"
import { PendingQueue } from "./pending.js"
import { botName, infoRedline, isAdmin, kbReply, receiverFor, roleOf, type BotDeps, type HandlerInput, type HandlerResult } from "./context.js"
import { compactStamp, extractJsonObject, fmtTime, pyRepr, readJsonFile, writeJsonFile } from "./util.js"
import { groupIdFromKey, isGroupKey } from "../session/keys.js"

export interface Watcher {
  id: string
  enabled?: boolean
  group_id?: string
  from?: string[]
  keywords?: string[]
  keywords_any?: string[]
  regex?: string
  cooldown_sec?: number
  action?: string
  instruction?: string
  label?: string
  timeout_sec?: number
  notify?: { type?: string; id?: string }
  created_by?: string
  created_at?: string
  /** 创建人角色快照（延后执行沿用创建人角色，说明书 §2.3）；存量规则缺失时按最保守策略执行。 */
  creator_role?: string
  tier?: string
}

export interface WatcherPlan {
  ok: boolean
  label?: string
  from?: string[]
  keywords?: string[]
  keywords_any?: string[]
  regex?: string
  instruction?: string
  confidence?: number
  ambiguity?: string
}

const FMT = "watcher-formats.json"

export class WatcherStore {
  constructor(readonly file: string) {}
  load(): Watcher[] {
    const data = readJsonFile<{ watchers?: unknown }>(this.file, {})
    const items = Array.isArray(data.watchers) ? data.watchers : []
    return items.filter((w): w is Watcher => Boolean(w && typeof w === "object" && (w as Watcher).id))
  }
  save(ws: Watcher[]): void {
    writeJsonFile(this.file, { watchers: ws })
  }
  list(owner = ""): Watcher[] {
    return this.load().filter((w) => !owner || w.created_by === owner)
  }
  find(id: string, owner = ""): Watcher | undefined {
    return this.load().find((w) => w.id === id && (!owner || w.created_by === owner))
  }
  add(w: Watcher): void {
    this.save([...this.load(), w])
  }
  /** owner 为空 = 管理员跨人操作（调用方已鉴权）。 */
  remove(id: string, owner: string): boolean {
    const items = this.load()
    const left = items.filter((w) => !(w.id === id && (!owner || w.created_by === owner)))
    if (left.length === items.length) return false
    this.save(left)
    return true
  }
  setEnabled(id: string, owner: string, enabled: boolean): boolean {
    const items = this.load()
    let hit = false
    for (const w of items) if (w.id === id && (!owner || w.created_by === owner)) {
      w.enabled = enabled
      hit = true
    }
    if (hit) this.save(items)
    return hit
  }
}

/** 是否形如 WeLink 工号（person 模式精确匹配，不接受群号）。 */
export function isValidAccount(s: string): boolean {
  return accountKind((s || "").trim()) === "person"
}

export function splitSenders(senders: string[]): [string[], string[]] {
  const ok: string[] = []
  const bad: string[] = []
  for (const s of senders ?? []) {
    const v = (s || "").trim()
    if (v) (isValidAccount(v) ? ok : bad).push(v)
  }
  return [ok, bad]
}

/** 命中判定：群 → 发送人（工号精确）→ 正则 / 全部关键词 / 任一关键词。 */
export function matchWatcher(w: Watcher, groupId: string, sender: string, text: string): [boolean, string] {
  if (w.enabled === false) return [false, ""]
  if (w.group_id && w.group_id !== groupId) return [false, "群不匹配"]
  const senders = w.from ?? []
  if (senders.length && !senders.some((s) => sender === (s || "").trim())) return [false, "发送人不匹配"]
  const body = text || ""
  const rx = (w.regex || "").trim()
  if (rx) {
    let m: RegExpExecArray | null
    try {
      m = pyRegex(rx).exec(body)
    } catch (e) {
      log("监听", `${w.id} 正则非法: ${String(e)}`)
      return [false, "正则非法"]
    }
    return m ? [true, `regex=${m[0].slice(0, 40)}`] : [false, "正则未命中"]
  }
  const all = (w.keywords ?? []).filter(Boolean)
  if (all.length) return all.every((k) => body.includes(k)) ? [true, `keywords=${pyRepr(all)}`] : [false, "关键词未全命中"]
  const any = (w.keywords_any ?? []).filter(Boolean)
  if (any.length) {
    const hit = any.filter((k) => body.includes(k))
    return hit.length ? [true, `keywords_any=${pyRepr(hit)}`] : [false, "关键词未命中"]
  }
  return [false, "未配置匹配条件"]
}

export class Cooldown {
  private last = new Map<string, number>()
  constructor(private readonly now = () => Date.now() / 1000) {}
  ok(w: Watcher): boolean {
    const cd = Number(w.cooldown_sec ?? 0) || 0
    if (cd <= 0) return true
    if (this.now() - (this.last.get(w.id) ?? 0) < cd) return false
    this.last.set(w.id, this.now())
    return true
  }
  reset(id = ""): void {
    if (id) this.last.delete(id)
    else this.last.clear()
  }
}

export function buildInstruction(w: Watcher, sender: string, text: string, maxChars = 500): string {
  const ctx = `触发来源：WeLink 群 ${w.group_id ?? ""}，发送人 ${sender}，消息内容：\n${(text || "").trim().slice(0, maxChars)}\n\n`
  return ctx + (w.instruction ?? "").trim()
}

function baseBlock(plan: WatcherPlan | null): string {
  if (!plan) return ""
  return "原规则（供沿用，本次没提到的字段保持不变）：\n"
    + `  label: ${plan.label ?? ""}\n  from: ${pyRepr(plan.from ?? [])}\n  keywords: ${pyRepr(plan.keywords ?? [])}\n`
    + `  keywords_any: ${pyRepr(plan.keywords_any ?? [])}\n  regex: ${plan.regex ?? ""}\n  instruction: ${plan.instruction ?? ""}\n`
}

/** 校验模型解析结果（与 parse_watcher 的全部拒绝条件一致）。 */
export function validateWatcherPlan(data: Record<string, unknown>, srcText: string, opts: { minConfidence?: number; labelMax?: number } = {}): WatcherPlan {
  if (!data.ok) return { ok: false, ambiguity: String(data.ambiguity || "无法理解触发条件") }
  const kws = ((data.keywords as string[]) ?? []).filter(Boolean)
  const kwsAny = ((data.keywords_any as string[]) ?? []).filter(Boolean)
  const rx = String(data.regex ?? "").trim()
  const senders = ((data.from as unknown[]) ?? []).map((x) => String(x).trim()).filter(Boolean)
  const [goodFrom, badFrom] = splitSenders(senders)
  if (badFrom.length) {
    return { ok: false, ambiguity: `发送人必须是 WeLink 工号（如 l00619703），无法识别：${badFrom.join("、")}。请补充对应工号后重新创建。` }
  }
  const missing = [...kws, ...kwsAny].filter((k) => !(srcText || "").includes(k))
  if (missing.length) {
    return { ok: false, ambiguity: `这些关键词在你的描述里找不到：${missing.join("、")}。请把要匹配的原话用「」括起来，例如「EA.30已发布」，我会按原文提取关键词。` }
  }
  if (!(kws.length || kwsAny.length || rx)) {
    return { ok: false, ambiguity: "没能从你的描述里提取出可匹配的关键词，请把要匹配的原话加上引号，例如「EA.30已发布」" }
  }
  if (rx) {
    try { pyRegex(rx) } catch (e) { return { ok: false, ambiguity: `生成的正则非法: ${(e as Error).message}` } }
  }
  const instruction = String(data.instruction ?? "").trim()
  if (!instruction) return { ok: false, ambiguity: "生成的指令为空" }
  const conf = Number(data.confidence ?? 0) || 0
  if (conf < (opts.minConfidence ?? 0.6)) return { ok: false, ambiguity: String(data.ambiguity || "置信度不足") }
  return {
    ok: true, label: String(data.label ?? "").slice(0, opts.labelMax ?? 20) || "监听规则",
    from: goodFrom, keywords: kws, keywords_any: kwsAny, regex: rx, instruction, confidence: conf, ambiguity: "",
  }
}

export class WatcherService {
  readonly pending: PendingQueue<WatcherPlan>
  readonly cooldown: Cooldown
  readonly inflight = new Set<Promise<unknown>>()

  constructor(private readonly d: BotDeps, readonly store: WatcherStore) {
    const now = d.now ?? (() => Date.now() / 1000)
    this.pending = new PendingQueue(() => Number(d.live("pending_ttl_sec", 300)) || 300, now)
    this.cooldown = new Cooldown(now)
  }

  private name(): string {
    return botName(this.d)
  }

  async parse(text: string, groupId: string, base: WatcherPlan | null = null): Promise<WatcherPlan> {
    let prompt: string
    try {
      prompt = pyFormat(this.d.prompts.raw("watcher-parse"), {
        text: text.trim(), group_id: groupId || "（私聊）", now: fmtTime(new Date(), { seconds: true }),
        base_block: baseBlock(base), base_rules: base ? this.d.prompts.shared("watcher-base-rules") : "",
      })
    } catch (e) {
      return { ok: false, ambiguity: `解析调用失败: ${String(e)}` }
    }
    const reply = await this.d.agent.askOnce(prompt, Number(this.d.live("watcher_parse_timeout_sec", 120)) || 120)
    const j = extractJsonObject(reply)
    if (!j.ok) return { ok: false, ambiguity: j.error }
    return validateWatcherPlan(j.data, text, {
      minConfidence: Number(this.d.live("watcher_min_confidence", 0.6)) || 0.6,
      labelMax: Number(this.d.live("watcher_label_max_chars", 20)) || 20,
    })
  }

  build(plan: WatcherPlan, groupId: string, owner: string, notify: { type: string; id: string }): Watcher {
    const now = new Date()
    return {
      id: `watch_${owner}_${compactStamp(now)}_${randomBytes(2).toString("hex")}`,
      enabled: true, group_id: groupId, from: plan.from ?? [], keywords: plan.keywords ?? [],
      keywords_any: plan.keywords_any ?? [], regex: plan.regex ?? "",
      cooldown_sec: Number(this.d.live("watcher_default_cooldown_sec", 300)) || 300,
      action: "agent", instruction: plan.instruction ?? "", label: plan.label ?? "监听规则",
      timeout_sec: Number(this.d.live("watcher_default_timeout_sec", 1800)) || 1800,
      notify, created_by: owner, created_at: fmtTime(now, { seconds: true }),
      // 延后执行沿用创建人角色（说明书 §2.3：不换面孔）；执行时透传给 agent 边界
      creator_role: roleOf(this.d, owner),
    }
  }

  formatList(owner = ""): string {
    const items = this.store.list(owner)
    const bn = this.name()
    if (!items.length) {
      const ex = String(this.d.live("watcher_usage_example", "有人问「变更管理怎么提单」时，记录到 FAQ_pending"))
      return this.d.templates.render(FMT, "list_empty", { bot_display_name: bn, usage_example: ex },
        `🤖【${bn}·监听】你还没有配置监听规则。\n用法：/监听 ${ex}`)
    }
    const lines = [`🤖【${bn}·监听】共 ${items.length} 条：`]
    for (const w of items) {
      const cond = w.regex || (w.keywords?.length ? w.keywords : w.keywords_any ?? []).join("/") || "-"
      lines.push(`\n▸ \`${w.id}\`  ${w.label || "监听规则"}`)
      lines.push(`   ${w.enabled !== false ? "启用" : "已暂停"} | 条件=\`${cond}\` | 群=${w.group_id || "全部"}`)
      lines.push(`   冷却 ${w.cooldown_sec ?? 0}s`)
    }
    lines.push("\n详情：/监听详情 <id>")
    return lines.join("\n")
  }

  formatDetail(id: string, owner = ""): string {
    const w = this.store.find(id, owner)
    if (!w) return `未找到监听规则 \`${id}\`（或不属于你）`
    const lst = (v?: string[]) => (v && v.length ? pyRepr(v) : "-")
    const lines = [
      `🤖【${this.name()}·监听】${w.label || id}`,
      `状态：${w.enabled !== false ? "启用" : "已暂停"}`,
      `群：${w.group_id || "（全部群）"}`,
      `发送人：${(w.from ?? []).join(", ") || "（任何人）"}`,
      `正则：${w.regex || "-"}`,
      `关键词(全部)：${lst(w.keywords)}`,
      `关键词(任一)：${lst(w.keywords_any)}`,
      `冷却：${w.cooldown_sec ?? 0} 秒`,
      `动作：${w.action ?? "None"}`,
    ]
    if (w.instruction) lines.push(`指令：${w.instruction.slice(0, 200)}`)
    lines.push(`结果发送：${w.notify?.type ?? "-"}=${w.notify?.id ?? "-"}`)
    return lines.join("\n")
  }

  formatPreview(plan: WatcherPlan, groupId: string): string {
    const froms = (plan.from ?? []).join(", ") || "任何人"
    const cond = plan.regex ? `正则 \`${plan.regex}\``
      : plan.keywords?.length ? "且包含 " + plan.keywords.map((k) => `「${k}」`).join(" / ")
      : "或包含 " + (plan.keywords_any ?? []).map((k) => `「${k}」`).join(" / ")
    const ttlMin = Math.max(1, Math.round((Number(this.d.live("pending_ttl_sec", 300)) || 300) / 60))
    const bn = this.name()
    return this.d.templates.render(FMT, "preview", {
      bot_display_name: bn, label: plan.label, group: groupId || "（未指定）", from: froms, cond, instruction: plan.instruction, pending_ttl_min: ttlMin,
    }, `🤖【${bn}·监听】请确认下面的规则：\n\n📌 标题：${plan.label}\n👀 监听群：${groupId || "（未指定）"}\n👤 发送人：${froms}\n🔍 条件：${cond}\n⚙️ 命中后执行：${plan.instruction}\n\n回复「是」创建，「否」取消，「修改 <新描述>」调整（只改触发条件或只改动作都可以，未提到的部分沿用原规则，${ttlMin} 分钟内有效）`)
  }

  /**
   * 监听属「待归类」能力（说明书 §3.2）：当前仅管理员可创建/管理。
   * 旧 watcher_allowed/schedule_allowed 名单成员已并入团队成员名单派生（acl/roles.ts），
   * 团队角色默认拒绝并提示待归类；既有规则保持运行（grandfathered）。
   */
  private perm(sender: string): [boolean, string] {
    if (isAdmin(this.d, sender)) return [true, ""]
    return [false, `🤖【${this.name()}·监听】监听规则会触发无人值守动作，属待归类能力，当前仅管理员可配置（待管理员归类）。`]
  }

  /** /监听 命令族（handle_watch）。 */
  async handle(h: HandlerInput): Promise<HandlerResult> {
    const [ok, err] = this.perm(h.sender)
    if (!ok) return kbReply(err)
    const body = h.question.replace(/^\/监听\s*/u, "").trim()
    const low = body.toLowerCase()
    const notify = receiverFor(h.chatKey, h.sender)
    const groupId = isGroupKey(h.chatKey) ? groupIdFromKey(h.chatKey) : ""
    const scope = isAdmin(this.d, h.sender) ? "" : h.sender
    if (body === "" || body === "列表" || body === "list") return kbReply(this.formatList(h.sender))
    if (low.startsWith("详情")) {
      const id = body.slice(2).trim()
      return kbReply(id ? this.formatDetail(id, h.sender) : "用法：/监听详情 <id>")
    }
    const sub = (re: RegExp) => body.replace(re, "").trim()
    if (low.startsWith("删除") || low.startsWith("delete")) {
      const id = sub(/^(删除|delete)/i)
      if (!id) return kbReply("用法：/监听删除 <id>")
      return kbReply(this.store.remove(id, scope) ? `✅ 已删除 \`${id}\`` : `未找到监听规则 \`${id}\`（或不属于你）`)
    }
    if (low.startsWith("暂停") || low.startsWith("pause")) {
      const id = sub(/^(暂停|pause)/i)
      return kbReply(this.store.setEnabled(id, scope, false) ? `⏸ 已暂停 \`${id}\`` : `未找到 \`${id}\``)
    }
    if (low.startsWith("恢复") || low.startsWith("resume")) {
      const id = sub(/^(恢复|resume)/i)
      return kbReply(this.store.setEnabled(id, scope, true) ? `▶️ 已恢复 \`${id}\`` : `未找到 \`${id}\``)
    }
    const mine = this.store.list(h.sender)
    const max = Number(this.d.live("watcher_max_per_user", 10)) || 10
    if (mine.length >= max) {
      return kbReply(this.d.templates.render(FMT, "limit_exceeded", { count: mine.length, limit: max },
        `你已有 ${mine.length} 条监听规则，上限 ${max} 条。请先用 /监听删除 <id> 清理。`))
    }
    const plan = await this.parse(body, groupId)
    if (!plan.ok) {
      return kbReply(this.d.templates.render(FMT, "parse_failed", { bot_display_name: this.name(), ambiguity: plan.ambiguity ?? "" },
        `🤖【${this.name()}·监听】没能理解这个触发规则：${plan.ambiguity}\n请说清楚：谁（可省略）、说什么关键词、命中后做什么。`))
    }
    this.pending.stash(h.chatKey, { plan, sender: h.sender, group_id: groupId, notify })
    return kbReply(this.formatPreview(plan, groupId))
  }

  /** 待确认批复（wsbot 中监听分支）：返回要回复的文本；null 表示无待确认项。 */
  async handleVerdict(chatKey: string, sender: string, kind: "yes" | "no" | "modify", modifyBody: string): Promise<string | null> {
    if (!this.pending.owner(chatKey)) return null
    const bn = this.name()
    if (kind === "modify") {
      const orig = this.pending.pop(chatKey, sender)
      if (!modifyBody) {
        if (orig) {
          this.pending.stash(chatKey, orig)
          return `🤖【${bn}·监听】请把新的监听描述发我，例如：\n「修改 有人说到 MR 检视时提醒我」\n原预览：\n` + this.formatPreview(orig.plan, String(orig.group_id ?? ""))
        }
        return `🤖【${bn}·监听】待确认规则已失效，请重新创建。`
      }
      const gid = String(orig?.group_id ?? "")
      const plan = await this.parse(modifyBody, gid, orig?.plan ?? null)
      if (!plan.ok) {
        if (orig) this.pending.stash(chatKey, orig)
        return `🤖【${bn}·监听】没理解这次修改：${plan.ambiguity || "描述不明确"}\n可只改触发条件或只改动作，未提到的部分会沿用原规则。原规则还在待确认。`
      }
      this.pending.stash(chatKey, { plan, sender: orig?.sender ?? sender, group_id: gid, notify: orig?.notify ?? receiverFor(chatKey, sender) })
      return `🤖【${bn}·监听】已按新描述更新，请再次确认：\n` + this.formatPreview(plan, gid)
    }
    if (kind === "yes") {
      const item = this.pending.pop(chatKey, sender)
      if (!item) return null
      const w = this.build(item.plan, String(item.group_id ?? ""), item.sender, item.notify as { type: string; id: string })
      this.store.add(w)
      const cond = w.keywords?.length ? pyRepr(w.keywords) : w.keywords_any?.length ? pyRepr(w.keywords_any) : w.regex
      return `🤖【${bn}·监听】✅ 已创建\n📌 ${w.label}\n🔍 条件：${cond}\nID：${w.id}\n用 /监听详情 ${w.id} 查看，/监听删除 ${w.id} 删除`
    }
    this.pending.pop(chatKey, sender)
    return `🤖【${bn}·监听】已取消，未创建规则。`
  }

  /** 群消息逐条检查监听规则，命中且冷却通过则后台执行（不阻塞消息泵）。 */
  check(groupId: string, sender: string, text: string): Watcher[] {
    const fired: Watcher[] = []
    for (const w of this.store.load()) {
      const [hit, why] = matchWatcher(w, groupId, sender, text)
      if (!hit || !this.cooldown.ok(w)) continue
      log("监听", `命中 ${w.id}（${why}）sender=${sender}`)
      fired.push(w)
      const p = this.run(w, sender, text).catch(() => undefined).finally(() => this.inflight.delete(p))
      this.inflight.add(p)
    }
    return fired
  }

  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.all([...this.inflight])
  }

  watchKey(w: Watcher): string {
    const tier = w.tier === "internal" || w.tier === "public" ? w.tier
      : w.group_id ? deriveTier(`group_${w.group_id}_x`, this.d.live<string[]>("internal_group_ids", [])) : "public"
    return sessionKey({ scene: "watch", scope: `watch:${w.id}`, tier })
  }

  /** run_watcher_action：执行指令并把结果卡片发到 notify 目标。 */
  async run(w: Watcher, sender: string, text: string): Promise<{ status: string; message: string }> {
    const started = Date.now()
    let answer: string
    let status = "ok"
    let icon = "✅"
    try {
      const instruction = buildInstruction(w, sender, text, Number(this.d.live("watcher_trigger_ctx_max_chars", 500)) || 500)
      const prompt = this.d.prompts.get("watcher-agent", { info_redline: infoRedline(this.d, ""), instruction })
      // 延后执行沿用创建人身份与角色（说明书 §2.3）；存量规则无 creator_role 时缺省传，
      // agent 侧按最保守策略处理（fail-closed，见 agent/clients.ts AskOptions.role 注释）。
      answer = (await this.d.agent.ask(prompt, this.watchKey(w), {
        timeoutSec: Number(w.timeout_sec || this.d.live("watcher_default_timeout_sec", 1800)) || 1800, kind: "watch",
        requesterId: w.created_by || undefined,
        role: w.creator_role || undefined,
      })) || "（智能后端无有效输出）"
    } catch (e) {
      answer = `${(e as Error).name}: ${(e as Error).message}`
      status = "failed"
      icon = "❌"
    }
    const cost = Date.now() - started
    log("监听", `${w.id} 结束 status=${status} 耗时 ${cost}ms`)
    const max = Number(this.d.live("watcher_answer_max_chars", 1500)) || 1500
    const body = (answer || "（无输出）").slice(0, max)
    const label = w.label || w.id
    const message = this.d.templates.render(FMT, "notify_result", { icon, label, sender, cost, answer: body },
      `${icon}【监听触发】${label}\n触发人：${sender}\n耗时 ${cost}ms\n\n${body}`)
    const target = w.notify?.id ?? ""
    if (target) await this.d.messenger.sendText(message, target)
    return { status, message }
  }
}
