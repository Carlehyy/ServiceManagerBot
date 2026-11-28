/**
 * FAQ 知识库（对拍 mr_review/faq.py）：
 * 答疑检索、pending 入库、午夜合并进审核队列、管理员批复写入 FAQ。
 * 隔离模式只读写 data/smbot-dev/ 下的副本，绝不覆盖现网 data/FAQ.md。
 */
import { existsSync, readFileSync, writeFileSync, copyFileSync, statSync, mkdirSync } from "node:fs"
import path from "node:path"
import { DATA_FILE_DEFAULTS, isolatedOrShared, type DataMode } from "../paths.js"
import { log } from "../logger.js"
import { guestFaqMissText } from "../acl/roles.js"
import { extractJsonObject, fmtTime, readJsonFile, writeJsonFile } from "./util.js"
import type { AgentService } from "../agent/service.js"
import type { PromptStore } from "../templates/store.js"
import type { Messenger } from "../chat/sender.js"

export function faqPath(baseDir: string, configured: string = DATA_FILE_DEFAULTS.faq): string {
  return path.isAbsolute(configured) ? configured : path.join(baseDir, configured)
}

export function loadFaq(baseDir: string, configured: string = DATA_FILE_DEFAULTS.faq): string {
  const p = faqPath(baseDir, configured)
  return existsSync(p) ? readFileSync(p, "utf8") : ""
}

/** 简单按标题/正文关键词抽取 FAQ 段落，供答疑优先检索。 */
export function lookupFaq(markdown: string, question: string, limit = 4): string[] {
  const q = question.trim().toLowerCase()
  if (!q || !markdown.trim()) return []
  const tokens = q.split(/[\s,，。？?、]+/).filter((t) => t.length >= 2)
  const sections = markdown.split(/^#{1,3}\s+/m).map((s) => s.trim()).filter(Boolean)
  const scored = sections.map((sec) => {
    const low = sec.toLowerCase()
    let score = 0
    for (const t of tokens) if (low.includes(t)) score += 1
    return { sec, score }
  }).filter((x) => x.score > 0)
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map((x) => x.sec)
}

/**
 * 已发布 FAQ 命中直引（游客与团队成员共用；说明书 §3.1/§3.2）：只检索已发布 FAQ，
 * 命中直接引用返回；未命中返回 null，由调用方走各自兜底文案。
 * 绝不调用 agent（不拉起 Pi）、不读 FAQ 之外的任何文件、不写任何文件。
 */
export function faqDirectAnswer(faq: FaqService | undefined, question: string, limit = 4): string | null {
  const hits = lookupFaq(faq?.loadAllKb() ?? "", question, limit)
  if (!hits.length) return null
  return `根据已发布的 FAQ：\n\n${hits.join("\n\n")}`
}

/**
 * 游客公开问答（说明书 §3.1）：FAQ 命中直接引用，未命中明确告知。
 * 绝不调用 agent（不拉起 Pi）、不读 FAQ 之外的任何文件、不写任何文件。
 */
export function guestFaqAnswer(faq: FaqService | undefined, botDisplayName: string, question: string, limit = 4): string {
  return faqDirectAnswer(faq, question, limit) ?? guestFaqMissText(botDisplayName)
}

export const FAQ_SECTION_TITLES: Record<number, string> = {
  1: "一、安装与版本升级", 2: "二、会话管理", 3: "三、模型与限流",
  4: "四、功能使用", 5: "五、UI / 渲染 / 性能", 6: "六、MCP / Skill / 插件", 7: "七、其他",
}

export interface PendingEntry { question: string; answer: string; meta: string }
export interface ReviewItem {
  no: number
  question: string
  answer: string
  section: number
  suggest: "keep" | "drop" | string
  origin: string
}

export function parsePendingEntries(text: string): PendingEntry[] {
  const entries: PendingEntry[] = []
  let cur: PendingEntry | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "")
    if (line.startsWith("### 自动问答: ")) {
      cur = { question: line.slice("### 自动问答: ".length).trim(), answer: "", meta: "" }
      entries.push(cur)
    } else if (cur) {
      if (line.startsWith("- **解答**：")) cur.answer = line.slice("- **解答**：".length).trim()
      else if (line.startsWith("- **待确认**：")) cur.meta = line.trim()
      else if (line) cur.answer = cur.answer ? `${cur.answer}\n${line}`.trim() : line
    }
  }
  return entries
}

export function nextFaqQnum(text: string): number {
  const nums = [...text.matchAll(/^### Q(\d+):/gm)].map((m) => Number(m[1]))
  return nums.length ? Math.max(...nums) + 1 : 1
}

/** 解析管理员批复：[要保留的编号] | null 表示无法识别。 */
export function parseReviewReply(text: string, queue: ReviewItem[]): [number[] | null, string] {
  const t = (text || "").trim()
  if (!t) return [null, "空回复"]
  const low = t.toLowerCase().trim()
  const NUM_LIST = "[\\d\\s,，、;；]+"
  if (/^(all|all\s*keep|keep\s*all|全部保留|都留|全留|保留全部|全部都留|全部|都要)$/i.test(low)) {
    return [queue.filter((it) => it.suggest === "keep").map((it) => it.no), ""]
  }
  if (/^(n[o0]+\w{0,2}|drop\s*all|全部丢弃|全丢|都不要|全部不要|都丢掉)$/i.test(low)) return [[], ""]
  const drop = low.match(new RegExp(`^(?:drop|丢弃|去掉|删除|不要|排除)\\s*[:：]?\\s*(${NUM_LIST})$`))
  if (drop) {
    const nos = new Set((drop[1]!.match(/\d+/g) ?? []).map(Number))
    return [queue.filter((it) => !nos.has(it.no)).map((it) => it.no), ""]
  }
  if (new RegExp(`^${NUM_LIST}$`).test(low)) {
    const wanted = new Set((low.match(/\d+/g) ?? []).map(Number))
    return [queue.filter((it) => wanted.has(it.no)).map((it) => it.no), ""]
  }
  return [null, "未能识别批复格式"]
}

export function formatReviewRequest(newItems: ReviewItem[], total: number): string {
  const lines = [
    `【FAQ 待审核】本次新增 ${newItems.length} 条，队列累计 ${total} 条。`, "",
    "回复方式（任选其一）：",
    "  • 序号：3,5,7        → 只保留这些编号",
    "  • 序号取反：drop 3,5  → 丢弃这些编号，其余保留",
    "  • all / 全部保留      → 全部按建议执行",
    "  • none / 全部丢弃     → 全部不要",
    "不回复则一直挂起，FAQ 不会变动。", "",
  ]
  for (const it of newItems) {
    const mark = it.suggest === "keep" ? "建议保留" : "建议丢弃"
    const sec = FAQ_SECTION_TITLES[it.section] ?? FAQ_SECTION_TITLES[7]
    lines.push(`[${it.no}] ${mark} | 归入「${sec}」`, `  问：${it.question}`, `  答：${it.answer}`)
    if (it.suggest === "drop" && it.origin !== it.question) lines.push(`  原问：${it.origin}`)
    lines.push("")
  }
  return lines.join("\n")
}

const PENDING_HEADER = "# 待确认 FAQ 条目（每日午夜自动合并到 FAQ.md）\n\n"

export interface FaqPaths {
  faq: string
  pending: string
  review: string
  /** 现网 FAQ（只读兜底，隔离模式下不写入）。 */
  productionFaq?: string
}

export function faqPathsFor(baseDir: string, mode: DataMode, cfg: { faq?: string; pending?: string; review?: string } = {}): FaqPaths {
  const prod = faqPath(baseDir, cfg.faq ?? DATA_FILE_DEFAULTS.faq)
  if (mode === "shared") {
    return {
      faq: prod,
      pending: faqPath(baseDir, cfg.pending ?? DATA_FILE_DEFAULTS.faq_pending),
      review: faqPath(baseDir, cfg.review ?? DATA_FILE_DEFAULTS.faq_review),
    }
  }
  return {
    faq: isolatedOrShared(baseDir, DATA_FILE_DEFAULTS.faq, mode),
    pending: isolatedOrShared(baseDir, DATA_FILE_DEFAULTS.faq_pending, mode),
    review: isolatedOrShared(baseDir, DATA_FILE_DEFAULTS.faq_review, mode),
    productionFaq: prod,
  }
}

export class FaqService {
  private cache: { path: string; mtime: number; text: string } | null = null

  constructor(
    readonly paths: FaqPaths,
    private readonly opts: { prompts?: PromptStore; agent?: AgentService; messenger?: Messenger; adminAcct?: () => string; now?: () => string } = {},
  ) {}

  bind(more: { prompts?: PromptStore; agent?: AgentService; messenger?: Messenger; adminAcct?: () => string; now?: () => string }): this {
    Object.assign(this.opts, more)
    return this
  }

  private now(): string {
    return this.opts.now ? this.opts.now() : fmtTime(new Date(), { seconds: true })
  }

  /** 读 FAQ 全文（mtime 缓存）。隔离模式下若副本不存在，只读现网 FAQ，不复制。 */
  loadAllKb(): string {
    const p = existsSync(this.paths.faq) ? this.paths.faq : (this.paths.productionFaq ?? this.paths.faq)
    try {
      const mtime = statSync(p).mtimeMs
      if (this.cache && this.cache.path === p && this.cache.mtime === mtime) return this.cache.text
      const text = readFileSync(p, "utf8")
      this.cache = { path: p, mtime, text }
      return text
    } catch {
      return ""
    }
  }

  private invalidate(): void {
    this.cache = null
  }

  /** 确保隔离副本存在：首次写入时从现网只读复制，之后只改副本。 */
  private ensureWritableFaq(): boolean {
    if (existsSync(this.paths.faq)) return true
    mkdirSync(path.dirname(this.paths.faq), { recursive: true })
    if (this.paths.productionFaq && existsSync(this.paths.productionFaq)) {
      copyFileSync(this.paths.productionFaq, this.paths.faq)
      return true
    }
    return false
  }

  writeKb(question: string, answer: string, sender = ""): void {
    mkdirSync(path.dirname(this.paths.pending), { recursive: true })
    if (!existsSync(this.paths.pending)) writeFileSync(this.paths.pending, PENDING_HEADER, "utf8")
    const cur = readFileSync(this.paths.pending, "utf8")
    if (cur.includes(question)) return
    writeFileSync(this.paths.pending, cur + `\n### 自动问答: ${question}\n\n- **解答**：${answer}\n- **待确认**：由 ${sender || "未知"} 于 ${this.now()} 提出，等待午夜合并审核。\n`, "utf8")
  }

  loadReviewQueue(): ReviewItem[] {
    const data = readJsonFile<unknown>(this.paths.review, [])
    return Array.isArray(data) ? data as ReviewItem[] : []
  }

  saveReviewQueue(queue: ReviewItem[]): void {
    mkdirSync(path.dirname(this.paths.review), { recursive: true })
    writeJsonFile(this.paths.review, queue)
  }

  insertFaqEntry(section: number, question: string, answer: string): number {
    if (!this.ensureWritableFaq()) return 0
    const text = readFileSync(this.paths.faq, "utf8")
    const title = FAQ_SECTION_TITLES[section] ?? FAQ_SECTION_TITLES[7]!
    let heading = `## ${title}`
    let start = text.indexOf(heading)
    if (start < 0) {
      heading = `## ${FAQ_SECTION_TITLES[7]}`
      start = text.indexOf(heading)
      if (start < 0) return 0
    }
    const nxt = text.indexOf("\n## ", start + heading.length)
    const end = nxt > 0 ? nxt : text.length
    const body = text.slice(start, end)
    const sep = body.lastIndexOf("\n---")
    const insertAt = start + (sep > 0 ? sep : body.length)
    const qnum = nextFaqQnum(text)
    const block = `\n### Q${qnum}: ${question}\n\n- **解答**：${answer}\n`
    const neu = text.slice(0, insertAt).replace(/\n+$/, "") + "\n" + block + "\n" + text.slice(insertAt).replace(/^\n+/, "")
    writeFileSync(this.paths.faq, neu, "utf8")
    this.invalidate()
    return qnum
  }

  applyReviewReply(text: string): string {
    const queue = this.loadReviewQueue()
    if (!queue.length) return "当前没有待审核的 FAQ 条目。"
    const [keepNos, err] = parseReviewReply(text, queue)
    if (keepNos == null) return `审核批复解析失败（${err}）。可用格式：编号 3,5,7 / drop 3,5 / all / none。`
    const keep = new Set(keepNos)
    const applied: string[] = [], dropped: string[] = []
    for (const it of queue) {
      if (keep.has(it.no)) {
        const qnum = this.insertFaqEntry(it.section, it.question, it.answer)
        const sec = FAQ_SECTION_TITLES[it.section] ?? FAQ_SECTION_TITLES[7]
        applied.push(qnum ? `Q${qnum} [${sec}] ${it.question}` : `（未写入）${it.question}`)
      } else dropped.push(it.question)
    }
    this.saveReviewQueue([])
    const lines = [`【FAQ 审核完成】写入 ${applied.length} 条，丢弃 ${dropped.length} 条。`]
    if (applied.length) lines.push("\n【已写入】", ...applied)
    if (dropped.length) lines.push("\n【已丢弃】", ...dropped.map((d) => `- ${d}`))
    return lines.join("\n")
  }

  /** 合并 pending → 审核队列（不直接改 FAQ.md）。返回说明；可选把审核请求私发给管理员。 */
  async mergePending(): Promise<string> {
    if (!existsSync(this.paths.pending)) return "pending 为空，无需合并"
    const entries = parsePendingEntries(readFileSync(this.paths.pending, "utf8")).filter((e) => e.answer)
    if (!entries.length) return "pending 无可合并条目"
    if (!this.opts.agent || !this.opts.prompts) return "未配置 agent，跳过合并"
    const items = entries.map((e, i) => `[${i}] 问题: ${e.question.replace(/\n/g, " ").slice(0, 200)}\n    回答: ${e.answer.replace(/\n/g, " ").slice(0, 600)}`).join("\n")
    const prompt = this.opts.prompts.get("faq-merge", { faq_path: this.paths.faq, items })
    log("合并", `调 agent 审核 ${entries.length} 条 pending 条目...`)
    const text = await this.opts.agent.askOnce(prompt, 600)
    const j = extractJsonObject(text)
    if (!j.ok) {
      log("合并", "agent 未返回有效 JSON，跳过本次合并")
      return "智能后端未返回有效 JSON，跳过"
    }
    const keep = Array.isArray(j.data.keep) ? j.data.keep as unknown[] : []
    const dropIdx = new Set((Array.isArray(j.data.drop) ? j.data.drop as unknown[] : []).map(Number).filter((n) => Number.isFinite(n)))
    const queue = this.loadReviewQueue()
    const startNo = (queue.reduce((m, it) => Math.max(m, it.no), 0) || 0) + 1
    const newItems: ReviewItem[] = []
    for (const row of keep) {
      if (!Array.isArray(row) || row.length < 3) continue
      const idx = Number(row[0]), q = String(row[1]), summary = String(row[2])
      const section = row.length > 3 ? Number(row[3]) : 7
      if (!Number.isFinite(idx) || idx < 0 || idx >= entries.length) continue
      newItems.push({ no: startNo + newItems.length, question: q.trim(), answer: summary.trim(), section: Number.isFinite(section) ? section : 7, suggest: "keep", origin: entries[idx]!.question.replace(/\n/g, " ") })
    }
    for (const i of [...dropIdx].sort((a, b) => a - b)) {
      if (i < 0 || i >= entries.length) continue
      const e = entries[i]!
      newItems.push({ no: startNo + newItems.length, question: e.question.replace(/\n/g, " "), answer: e.answer.replace(/\n/g, " "), section: 7, suggest: "drop", origin: e.question.replace(/\n/g, " ") })
    }
    this.saveReviewQueue([...queue, ...newItems])
    writeFileSync(this.paths.pending, PENDING_HEADER, "utf8")
    const report = formatReviewRequest(newItems, queue.length + newItems.length)
    const admin = this.opts.adminAcct?.() ?? ""
    if (admin && this.opts.messenger) await this.opts.messenger.sendText(report, admin)
    log("合并", `待审核 ${newItems.length} 条，队列总计 ${queue.length + newItems.length} 条`)
    return `待审核 ${newItems.length} 条，队列总计 ${queue.length + newItems.length} 条`
  }
}
