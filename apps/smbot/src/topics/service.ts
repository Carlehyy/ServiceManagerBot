import { DatabaseSync } from "node:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { randomUUID } from "node:crypto"
import { Configuration, Conflict } from "./settings.js"
import { analyze, events, hour, hash, publicArticle, type RecordRow } from "./editor.js"
import { duplicateOf, identity, sketch } from "./reprints.js"
import { codeText, fencedCharts, isFlowchart, maxDiagramLength } from "./flowchart.js"
import { chooseCover, supplement, type Outage } from "./reader.js"
import { ImageUnavailable } from "./image-health.js"
import { dueSources, recordFeed } from "./health.js"
import { parseFeed, decorative, canRead } from "./feed.js"
import { InvalidOutput, TopicError, transient, createTransport, isPublic, type Transport } from "./transport.js"
import type { Activity, Dashboard, Details, Content, Material, NewsPage, Settings, Source } from "./types.js"

// A converted table of contents may point every link at the same empty redirect.
// Keep mixed lists, including inline explanations, media and working references.
function emptyDirectory(node: Content) {
  if (typeof node === "string" || !["ul", "ol"].includes(node.tag)) return false
  let count = 0
  function empty(n: Content): boolean {
    if (typeof n === "string") return !n.trim()
    if (n.tag === "a" && n.href === "https://link.juejin.cn/?target=" && n.nodes?.every((t) => typeof t === "string")) {
      count++
      return true
    }
    return ["ul", "ol", "li", "p"].includes(n.tag) && !!n.nodes?.every(empty)
  }
  return empty(node) && count >= 3
}

// The reader already displays the source headline. Preserve other headings.
function readingNodes(material: Material) {
  const { nodes, title } = material
  const normalize = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim()
  const index = nodes.findIndex((n) => typeof n !== "string" && (n.tag === "h1" || n.tag === "h2"))
  return nodes
    .filter((node, i) => {
      if (
        i === index &&
        typeof node !== "string" &&
        node.nodes?.every((n) => typeof n === "string") &&
        normalize(node.nodes.join("")) === normalize(title)
      )
        return false
      return !emptyDirectory(node)
    })
    .flatMap(fencedCharts)
}

function* codeBlocks(nodes: Content[]): Generator<string> {
  for (const n of nodes) {
    if (typeof n === "string" || !n.nodes) continue
    if (n.tag === "pre") yield codeText(n.nodes).trim()
    else yield* codeBlocks(n.nodes)
  }
}

function codeExcerpt(nodes: Content[]) {
  const privateText = /password|passwd|secret|api[_-]?key|authorization|token|private key|bearer\s|https?:\/\//i
  let code: string | undefined
  for (const block of codeBlocks(nodes)) {
    if (isFlowchart(block)) {
      // Truncated graphs can silently lose branches. Check the entire payload.
      if (block.length <= maxDiagramLength && !privateText.test(block)) return { diagram: block }
      continue
    }
    if (code) continue
    const lines = block.split(/\r?\n/, 6)
    const sample = lines.join("\n")
    if (
      lines.length >= 2 &&
      sample.length <= 500 &&
      lines.every((line) => line.length <= 110) &&
      !privateText.test(sample)
    )
      code = sample
  }
  return { code }
}

function excerpt(row: RecordRow, material: Material) {
  const images: number[] = []
  let video: number | undefined, audio: number | undefined
  material.media.forEach(({ kind, url, detailOnly }, i) => {
    if (kind === "video") video ??= i
    if (kind === "audio") audio ??= i
    if (kind === "image" && !detailOnly && !decorative(url)) {
      if (material.cover === i) images.unshift(i)
      else images.push(i)
    }
  })
  const { code, diagram } = codeExcerpt(material.nodes.flatMap(fencedCharts))
  if (images.length || video !== undefined || audio !== undefined || code || diagram)
    return {
      id: row.id,
      version: row.fingerprint,
      images,
      video,
      audio,
      diagram,
      code: video === undefined && audio === undefined ? code : undefined,
    }
}

class DailyLimit extends TopicError {}

export class NewsService {
  private readonly configuration: Configuration
  private readonly io: Transport
  private db: DatabaseSync
  private timer?: NodeJS.Timeout
  private stopped = false
  private busy = false
  constructor(
    file: string,
    io?: Transport,
    private clock = Date.now,
  ) {
    mkdirSync(dirname(file), { recursive: true })
    this.configuration = new Configuration(file + ".settings")
    this.db = new DatabaseSync(file)
    try {
      if (Number(this.db.prepare("PRAGMA user_version").get()?.user_version) > 1) throw Error()
      this.db.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS articles(id TEXT PRIMARY KEY, metadata TEXT NOT NULL, material TEXT NOT NULL); CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, info TEXT); CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY,at INTEGER, result TEXT,tokens INTEGER DEFAULT 0); CREATE INDEX IF NOT EXISTS calls_by_time ON calls(at); PRAGMA user_version=1",
      )
      this.io = io ?? createTransport(this.db)
    } catch (e) {
      this.db.close()
      throw e
    }
  }
  start() {
    if (this.timer || this.stopped) return
    const tick = () => {
      if (this.stopped) return
      void this.probeImages().catch(() => {})
      if (!this.busy) void this.run().catch(() => {})
    }
    this.timer = setInterval(tick, 60000)
    this.timer.unref()
    tick()
  }
  // Sample only current, published public images, independently of the model queue.
  // Older reports can also recover on demand. No second copy of signed links is kept.
  private async probeImages() {
    const { imageProbeDue, checkImage } = this.io
    if (!imageProbeDue?.() || !checkImage) return
    const cfg = this.configuration.read()
    if (!cfg.enabled || cfg.legacy) return
    const allowed = new Set(cfg.sources.filter((s) => s.enabled && s.mode === "report" && isPublic(s)).map((s) => s.id))
    const recent = this.db.prepare("SELECT metadata,material FROM articles ORDER BY rowid DESC LIMIT 100")
    for (const data of recent.iterate()) {
      const row = JSON.parse(String(data.metadata)) as RecordRow
      if (!allowed.has(row.sourceId) || row.status !== "已发布" || row.time > this.clock()) continue
      const { media } = JSON.parse(String(data.material)) as Material
      for (const asset of media) {
        if (asset.kind === "image" && imageProbeDue(asset.url)) {
          // Finish the SQLite iterator before waiting on the network.
          return checkImage(asset.url)
        }
      }
    }
  }
  close() {
    if (this.stopped) return
    this.stopped = true
    clearInterval(this.timer)
    this.db.close()
  }
  private rows(settings = this.configuration.read()) {
    const sources = new Map(settings.sources.map((s) => [s.id, s]))
    return this.db
      .prepare("SELECT metadata FROM articles ORDER BY rowid DESC")
      .all()
      .map((r) => {
        const row = JSON.parse(String(r.metadata)) as RecordRow
        const src = sources.get(row.sourceId)
        if (src) {
          row.owner = src.owner.toLowerCase()
          row.role = src.mode
          row.source = src.name
        }
        return row
      })
  }
  private get(id: string) {
    const r = this.db.prepare("SELECT * FROM articles WHERE id=?").get(id)
    if (!r) return
    return { row: JSON.parse(String(r.metadata)) as RecordRow, material: JSON.parse(String(r.material)) as Material }
  }
  private put(row: RecordRow, material: Material) {
    this.db
      .prepare("INSERT OR REPLACE INTO articles VALUES(?,?,?)")
      .run(row.id, JSON.stringify(row), JSON.stringify(material))
  }
  private activity(): Record<string, Activity> {
    return Object.fromEntries(
      this.db
        .prepare("SELECT * FROM runs")
        .all()
        .map((r) => [r.id, JSON.parse(String(r.info))]),
    )
  }
  private usage() {
    const midnight = new Date(this.clock()).setHours(0, 0, 0, 0)
    const r = this.db.prepare("SELECT count(*) AS calls, sum(tokens) AS tokens FROM calls WHERE at>=?").get(midnight)!
    return { calls: Number(r.calls), tokens: Number(r.tokens) }
  }
  dashboard(page = 1, query = ""): Dashboard {
    const settings = this.configuration.view()
    const rows = this.rows(settings).filter(
      (r) => !query || [r.original, r.source, r.title, r.status].some((s) => s.includes(query)),
    )
    return {
      settings,
      activity: this.activity(),
      ...this.usage(),
      running: this.busy,
      articles: rows.slice((page - 1) * 30, page * 30).map((row) => {
        const src = settings.sources.find((s) => s.id === row.sourceId)
        return {
          ...publicArticle(row),
          canEnrich: !!src && canRead(src, { withdrawn: row.status === "已撤回", url: row.url }),
        }
      }),
      total: rows.length,
    }
  }
  private guard() {
    if (this.busy || this.stopped) throw new TopicError("正在处理，请稍后重试")
  }
  save(data: unknown) {
    this.guard()
    const previous = this.configuration.read()
    this.configuration.write(data)
    for (const source of this.configuration.read().sources) {
      const before = previous.sources.find((s) => s.id === source.id)
      if (
        before &&
        (before.url !== source.url ||
          before.format !== source.format ||
          before.mapping !== source.mapping ||
          isPublic(before) !== isPublic(source))
      ) {
        this.db.prepare("DELETE FROM runs WHERE id=?").run(source.id)
      }
    }
  }
  private async exclusive<T>(work: () => Promise<T>) {
    this.guard()
    this.busy = true
    try {
      return await work()
    } finally {
      this.busy = false
    }
  }
  private async call(cfg: Settings, model: string, prompt: string, step: string) {
    if (this.stopped) throw Error()
    if (!cfg.key) throw new TopicError("请先配置模型密钥")
    const id = hash(cfg.endpoint, model, prompt, step)
    const cached = this.db.prepare("SELECT result FROM calls WHERE id=?").get(id)
    if (cached?.result === "") throw new InvalidOutput("模型未返回完整结果")
    if (cached?.result) return String(cached.result)
    if (cached) throw new TopicError("上次请求未完成，请核对后手动重试")
    if (this.usage().calls >= cfg.daily) throw new DailyLimit("已达每日调用上限")
    this.db.prepare("INSERT INTO calls(id,at) VALUES(?,?)").run(id, this.clock())
    const response = await this.io.chat(cfg, model, prompt).catch((e) => {
      if (!this.stopped && (e instanceof InvalidOutput || transient(e)))
        this.db.prepare("UPDATE calls SET result='' WHERE id=?").run(id)
      throw e
    })
    if (this.stopped) throw Error()
    this.db.prepare("UPDATE calls SET result=?,tokens=? WHERE id=?").run(response.result, response.tokens, id)
    return response.result
  }
  // Operations has its own quota and encrypted records. Only reuse the platform
  // transport and credential, never the article cache, source keys or prompts.
  analysisModels() {
    if (this.stopped) return []
    const cfg = this.configuration.read()
    if (!cfg.key) return []
    return Array.from(new Set([cfg.model, cfg.review].filter(Boolean)), (name) => {
      const id = hash("topics", cfg.endpoint, name)
      return {
        id,
        name,
        revision: cfg.revision,
        label: "智谱 · " + name + (cfg.endpoint.includes("/coding/") ? " · Coding" : " · 标准"),
        infer: async (system: string, data: string, signal: AbortSignal) => {
          signal.throwIfAborted()
          const current = this.configuration.read()
          if (
            this.stopped ||
            current.revision !== cfg.revision ||
            current.endpoint !== cfg.endpoint ||
            !current.key ||
            ![current.model, current.review].includes(name)
          ) throw new Conflict()
          return (await this.io.chat(current, name, data, { system, signal })).result
        },
      }
    })
  }

  async probe(revision: number) {
    return this.exclusive(async () => {
      const cfg = this.configuration.read()
      if (cfg.revision !== revision) throw new Conflict()
      for (const model of new Set([cfg.model, cfg.review].filter(Boolean))) {
        const result = await this.call(cfg, model, '只输出 JSON 对象 {"ok":true}', randomUUID())
        if (JSON.parse(result)?.ok !== true) throw new TopicError("模型未通过结构化输出测试")
      }
    })
  }
  async preview(id: string, revision: number, withModel: boolean) {
    return this.exclusive(async () => {
      const cfg = this.configuration.read()
      if (cfg.revision !== revision) throw new Conflict()
      const src = cfg.sources.find((s) => s.id === id)
      if (!src) throw new TopicError("信源不存在")
      const { items, skipped } = parseFeed(src, await this.io.feed(src), this.clock())
      const first = items.findIndex((m) => !m.withdrawn)
      if (first >= 0) items[first] = await supplement(this.io, src, items[first]!)
      const sample = items[first]
      const rows = this.rows(cfg)
      const itemsForPreview = items.slice(0, 8).map((m) => {
        const key = identity(src, m)
        return {
          title: m.title,
          time: m.time,
          media: m.media.length,
          enriched: !!m.enriched,
          duplicate: rows.some((r) => r.id === key.id) || !!duplicateOf(rows, key),
        }
      })
      const analysis =
        withModel && sample
          ? await analyze(cfg, sample, rows, (model, prompt, step) => this.call(cfg, model, prompt, step))
          : null
      return {
        total: items.length,
        skipped,
        analysis,
        items: itemsForPreview,
      }
    })
  }
  // Older records have no sketch field. A null sketch marks an already checked short article.
  private async refreshMaterial(prev: RecordRow, s: Source, input: Material, rows: RecordRow[]) {
    const saved = this.get(prev.id)!.material
    let material = saved
    const outage: Outage = {}
    if ((prev.retryArticle || (prev.sketch === undefined && saved.enriched)) && canRead(s, input)) {
      const next = await supplement(this.io, s, input, true, outage)
      if (this.stopped) throw Error()
      if (next.enriched && (!saved.media.length || next.media.length)) material = next
    }
    if (material === saved && !prev.coverChecked && canRead(s, input)) {
      material = await chooseCover(this.io, saved, [], true, outage)
      if (this.stopped) throw Error()
    }
    const updated = {
      ...prev,
      retryArticle: outage.article,
      coverChecked: !outage.cover && canRead(s, input),
      feedHash: prev.feedHash ?? prev.fingerprint,
      fingerprint: hash(material),
      contentHash: hash(material.text || material.title),
      sketch: sketch(material.text),
    }
    const duplicate = duplicateOf(rows, updated)
    if (prev.sketch === undefined && duplicate && !prev.manual && prev.featureOverride == null) {
      updated.status = "重复"
      updated.event = duplicate.event
      updated.reason = "已收录相同内容或链接 · " + duplicate.source
      updated.featured = false
    }
    const changed = updated.status !== prev.status || updated.fingerprint !== prev.fingerprint
    if (changed) updated.revision++
    this.put(updated, material)
    Object.assign(prev, updated)
    return changed
  }
  private async process(cfg: Settings, s: Source, m: Material, rows: RecordRow[], retry = "", onRepair?: () => void) {
    const id = hash(s.id, m.external)
    const prev = rows.find((r) => r.id === id)
    const legacyFailure =
      prev &&
      !prev.validationVersion &&
      !prev.manual &&
      prev.status === "待处理" &&
      /^(摘要包含待核对的数字|模型未返回完整结果|模型结果格式错误)/.test(prev.reason)
    const feedHash = retry && prev ? (prev.feedHash ?? prev.fingerprint) : hash(m)
    if (
      prev &&
      (prev.feedHash ?? prev.fingerprint) === feedHash &&
      !retry &&
      !legacyFailure &&
      (!prev.retryAfter || this.clock() < prev.retryAfter)
    ) {
      if (
        prev.status === "已发布" &&
        s.mode === "report" &&
        (prev.sketch === undefined || ((!prev.coverChecked || prev.retryArticle) && canRead(s, m)))
      )
        return this.refreshMaterial(prev, s, m, rows)
      return false
    }
    const outage: Outage = {}
    if (!prev?.manual || prev.status !== "已撤回") m = await supplement(this.io, s, m, false, outage)
    if (this.stopped) throw Error()
    const fingerprint = hash(m)
    const row: RecordRow = {
      ...identity(s, m),
      event: prev && prev.status !== "重复" ? prev.event : randomUUID(),
      revision: (prev?.revision ?? 0) + 1,
      owner: s.owner.toLowerCase(),
      source: s.name,
      fingerprint,
      feedHash,
      validationVersion: 1,
      retryArticle: outage.article,
      coverChecked: !outage.cover && canRead(s, m),
      manual: prev?.manual ?? false,
      featureOverride: prev?.featureOverride ?? null,
      status: "待处理",
      featured: false,
      original: m.title || prev?.original || "已撤回",
      title: m.title,
      topic: "",
      summary: "",
      reason: "",
      score: 0,
      time: m.time,
    }
    const duplicate = duplicateOf(rows, row)
    if (prev) {
      rows.splice(rows.indexOf(prev), 1)
    }
    rows.push(row)
    // Invalidate superseded material before waiting for the provider.
    this.put(row, m)
    if (m.withdrawn || (prev?.status === "已撤回" && prev.manual)) row.status = "已撤回"
    else if (duplicate && !row.manual) {
      row.status = "重复"
      row.event = duplicate.event
      row.reason = "已收录相同内容或链接 · " + duplicate.source
    } else if (!m.text) {
      row.reason = "缺少正文，需人工确认"
    } else {
      try {
        let repaired = false
        const a = await analyze(cfg, m, rows, (model, prompt, step) => {
          if (step.endsWith("-retry") || step === "copy" || step === "translate") repaired = true
          return this.call(cfg, model, prompt, step + retry)
        })
        if (repaired && a.relation !== "roundup") onRepair?.()
        const related = rows.find((r) => r.id === a.related)
        row.title = a.title
        row.topic = a.topic
        row.summary = a.summary
        row.reason = a.reason
        row.score = a.score
        if (related && !row.manual) row.event = related.event
        row.status = !a.relevant ? "已过滤" : a.relation === "roundup" ? "待处理" : "已发布"
        row.featured =
          row.featureOverride ?? (a.score >= cfg.threshold && (a.relation !== "same" || !related?.featured))
      } catch (e) {
        if (e instanceof DailyLimit) row.retryAfter = new Date(this.clock()).setHours(24, 0, 0, 0)
        row.reason = e instanceof TopicError ? e.message : "模型调用失败，请检查配置后重试"
        this.put(row, m)
        throw e
      }
    }
    this.put(row, m)
    return true
  }
  launch(id: string, revision: number) {
    this.guard()
    const cfg = this.configuration.read()
    if (cfg.revision !== revision) throw new Conflict()
    if (!cfg.sources.some((s) => s.id === id)) throw new TopicError("信源不存在")
    if (!cfg.key) throw new TopicError("请先保存模型密钥")
    void this.run(id, revision).catch(() => {})
  }
  async run(sourceId?: string, revision?: number) {
    return this.exclusive(async () => {
      const cfg = this.configuration.read()
      if (revision !== undefined && revision !== cfg.revision) throw new Conflict()
      if (!sourceId && !cfg.enabled) return
      const activity = this.activity()
      const sources = sourceId
        ? cfg.sources.filter((s) => s.id === sourceId)
        : dueSources(cfg.sources, activity, this.clock())
      if (sourceId && !sources.length) throw new TopicError("信源不存在")
      if (!sources.length) return
      const rows = this.rows(cfg)
      for (const s of sources) {
        if (this.stopped) return
        let readable = false,
          error: unknown
        let message = "",
          ok = false
        try {
          const raw = await this.io.feed(s)
          const { items, skipped } = parseFeed(s, raw, this.clock())
          readable = !skipped || items.length > 0
          if (this.stopped) return
          let changed = 0,
            repaired = 0,
            failures = 0,
            lastError = ""
          for (const m of items) {
            if (this.stopped) return
            if (changed + failures >= s.limit && !m.withdrawn) break
            try {
              if (await this.process(cfg, s, m, rows, "", () => repaired++)) changed++
            } catch (e) {
              if (this.stopped) return
              failures++
              lastError = e instanceof TopicError ? e.message : "处理失败"
              if (e instanceof DailyLimit || failures >= 3) break
            }
          }
          ok = !failures && readable
          message =
            "获取 " +
            items.length +
            "，更新 " +
            changed +
            "，跳过 " +
            skipped +
            (repaired ? "，自动修复 " + repaired : "") +
            (failures ? "，失败 " + failures + " · " + lastError : "")
        } catch (e) {
          error = e
          message = e instanceof TopicError ? e.message : "获取失败，请检查地址、响应格式和字段映射"
        }
        if (this.stopped) return
        const at = this.clock()
        const result: Activity = { at, ok, message, lastOk: ok ? at : activity[s.id]?.lastOk }
        recordFeed(s, activity[s.id], result, readable, error, s.enabled && cfg.enabled)
        this.db.prepare("INSERT OR REPLACE INTO runs VALUES(?,?)").run(s.id, JSON.stringify(result))
      }
      this.db.prepare("DELETE FROM calls WHERE at<?").run(this.clock() - 30 * 24 * hour)
    })
  }
  async moderate(input: {
    id: string
    revision: number
    action: string
    target?: string
    title?: string
    summary?: string
    teamValue?: string
  }) {
    return this.exclusive(async () => {
      const data = this.get(input.id)
      if (!data || data.row.revision !== input.revision) throw new Conflict()
      const { row, material } = data
      const cfg = this.configuration.read()
      if (material.withdrawn) throw new TopicError("上游已撤回")
      if (input.action === "enrich") {
        const src = cfg.sources.find((s) => s.id === row.sourceId)
        if (!src || !canRead(src, material) || row.status === "已撤回")
          throw new TopicError("仅支持已允许补采的公开 HTTPS 正式报道")
        const next = await supplement(this.io, src, material, true)
        if (this.stopped) throw Error()
        if (next === material) throw new TopicError("原站未提供可用正文，已保留现有内容")
        row.feedHash ??= row.fingerprint
        row.fingerprint = hash(next)
        row.contentHash = hash(next.text || next.title)
        row.sketch = sketch(next.text)
        delete row.retryArticle
        row.coverChecked = true
        row.revision++
        this.put(row, next)
        return
      }
      if (input.action === "retry") {
        const src = cfg.sources.find((s) => s.id === row.sourceId)
        if (!src || row.status === "已撤回") throw new TopicError("不能重试已撤回或无来源的内容")
        await this.process(cfg, src, material, this.rows(), randomUUID())
        return
      }
      if (input.action === "withdraw") {
        row.status = "已撤回"
        row.manual = true
      } else if (input.action === "publish") {
        if (!input.title || !input.summary) throw new TopicError("发布前请补充标题和摘要")
        row.title = input.title
        row.summary = input.summary
        // A pending row's reason can be an internal processing error, never a member-facing recommendation.
        row.reason = input.teamValue ?? (row.status === "已发布" ? row.reason : "")
        row.status = "已发布"
      } else if (input.action === "feature") {
        if (row.status !== "已发布" || !cfg.sources.some((s) => s.id === row.sourceId && s.mode === "report"))
          throw new TopicError("仅正式报道可设为精选")
        row.featured = !row.featured
        row.featureOverride = row.featured
      } else if (input.action === "split" || input.action === "merge") {
        if (input.action === "merge") {
          const target = this.get(input.target ?? "")?.row
          if (target?.status !== "已发布" || target.id === row.id) throw new TopicError("请选择其他已发布报道")
          row.event = target.event
        } else row.event = randomUUID()
        row.manual = true
      } else throw new TopicError("未知操作")
      row.revision++
      this.put(row, material)
    })
  }
  // Only expose the names of public mirrors. They do not add a report or a vote to the event.
  private memberEvents(cfg: Settings, rows: RecordRow[], now: number, representatives = new Map<string, RecordRow>()) {
    const items = events(rows, now, representatives)
    const publicReports = new Set(
      cfg.sources.filter((s) => s.mode === "report" && !s.internal && !s.key && !s.mediaAuth).map((s) => s.id),
    )
    const byId = new Map(items.map((item) => [item.id, item]))
    for (const row of rows) {
      if (row.status !== "重复" || row.time > now) continue
      const item = byId.get(row.event)
      const main = representatives.get(row.event)
      if (
        !item ||
        item.count !== 1 ||
        !main ||
        !publicReports.has(main.sourceId) ||
        !publicReports.has(row.sourceId) ||
        item.sources.includes(row.source)
      )
        continue
      if (duplicateOf([main], row)) item.sources.push(row.source)
    }
    return items
  }
  // Filter only the view. Keep original indices, versions and captions intact for recovery.
  private forDisplay(row: RecordRow, cfg: Settings) {
    const material = this.get(row.id)!.material
    const source = cfg.sources.find((s) => s.id === row.sourceId)
    const available = this.io.imageAvailable
    if (!source || !isPublic(source) || !available) return material
    const scope = hash(row.id, row.fingerprint)
    const hidden = new Set<number>()
    material.media.forEach((asset, i) => {
      if (asset.kind === "image" && !available(asset.url, scope)) {
        hidden.add(i)
        asset.detailOnly = true
      }
    })
    if (hidden.size) {
      let notified = false
      const captions = new Set<string>()
      function filter(nodes: Content[]): Content[] {
        return nodes.flatMap((node): Content[] => {
          if (typeof node === "string") return [node]
          if (node.tag === "image" && node.index !== undefined && hidden.has(node.index)) {
            const caption = node.alt?.trim() ?? ""
            const label =
              /^(?:https?:\/\/|(?:header|banner|cover|img|image|figure|photo|screenshot)[_-]|原文封面$|配图$)|\.(?:jpe?g|png|gif|webp|avif|svg)$/i.test(
                caption,
              )
            const alt = label || captions.has(caption) ? "" : caption
            if (alt) captions.add(alt)
            const text = notified ? alt : [alt, "部分配图暂不可用，可在原文查看"].filter(Boolean).join(" · ")
            notified = true
            return text ? [{ tag: "em", nodes: [text] }] : []
          }
          return [node.nodes ? { ...node, nodes: filter(node.nodes) } : node]
        })
      }
      material.nodes = filter(material.nodes)
    }
    return material
  }
  list(view: string, source: string, topic: string, page: number, query = ""): NewsPage {
    const cfg = this.configuration.read()
    if (cfg.legacy) return { legacy: true, items: [], total: 0, topics: [], sources: [], updated: 0, stale: false }
    const now = this.clock()
    const rows = this.rows(cfg)
    const representatives = new Map<string, RecordRow>()
    const all = this.memberEvents(cfg, rows, now, representatives)
    const keyword = query.trim().toLowerCase()
    const items = all.filter(
      (e) =>
        (!source || e.sources.includes(source)) &&
        (!topic || e.topics.includes(topic)) &&
        (!keyword || [e.title, e.summary, ...e.topics].some((text) => text.toLowerCase().includes(keyword))) &&
        (view === "latest" || (view === "hot" ? e.heat > 0 || e.time > now - 48 * hour : e.selected)),
    )
    if (view === "hot") {
      // Preserve independent coverage as the primary ranking. A single publisher gets
      // only its best recent report, never a bonus for mirrors, signals or volume.
      const singles = new Map<string, number>()
      for (const row of rows) {
        if (row.status !== "已发布" || row.role !== "report" || row.time > now || row.time <= now - 48 * hour) continue
        const rank = row.score * 0.5 ** ((now - row.time) / (24 * hour))
        singles.set(row.event, Math.max(rank, singles.get(row.event) ?? 0))
      }
      items.sort(
        (a, b) =>
          b.heat - a.heat ||
          (a.heat === 0 ? (singles.get(b.id) ?? 0) - (singles.get(a.id) ?? 0) : 0) ||
          b.time - a.time,
      )
      items.splice(10)
    }
    const activity = this.activity()
    const runs = cfg.sources.flatMap((s) => (activity[s.id] ? [activity[s.id]!] : []))
    const stale = cfg.sources.some((s) => s.enabled && activity[s.id]?.ok === false)
    if (stale) for (const e of items) e.rising = false
    // Read material only for this page, from the same representative report as the headline.
    const visible = items.slice((page - 1) * 20, page * 20)
    for (const item of visible) {
      const main = representatives.get(item.id)
      if (main) item.media = excerpt(main, this.forDisplay(main, cfg))
    }
    return {
      legacy: false,
      items: visible,
      total: items.length,
      topics: [...new Set(all.flatMap((e) => e.topics))],
      sources: [...new Set(all.flatMap((e) => e.sources))],
      updated: Math.max(0, ...runs.map((r) => r.lastOk || 0)),
      stale,
    }
  }
  detail(id: string): Details | undefined {
    const cfg = this.configuration.read()
    if (cfg.legacy) return
    const rows = this.rows(cfg).filter((r) => r.event === id)
    const item = this.memberEvents(cfg, rows, this.clock())[0]
    if (!item) return
    const reports = rows
      .filter((r) => r.role === "report" && r.status === "已发布" && r.time <= this.clock())
      .sort((a, b) => b.time - a.time)
    return {
      item,
      reports: reports.map((r) => {
        const material = this.forDisplay(r, cfg)
        return {
          id: r.id,
          source: r.source,
          original: r.original,
          time: r.time,
          url: r.url,
          summary: r.summary,
          version: r.fingerprint,
          nodes: readingNodes(material),
          enriched: !!material.enriched,
        }
      }),
    }
  }
  // Some publishers issue expiring CDN links. Refresh only the exact same public asset,
  // coalescing concurrent gallery requests without rewriting article content or model results.
  private readonly refreshed = new Map<string, { until: number; links: Promise<Material["media"]> }>()
  private async mediaUrl(version: string, src: Source, m: Material, asset: Material["media"][number]) {
    const url = new URL(asset.url)
    const expires = Number(url.searchParams.get("x-expires"))
    if (
      !m.enriched ||
      !canRead(src, m) ||
      !expires ||
      expires * 1000 > this.clock() + 30000 ||
      !url.hostname.endsWith(".byteimg.com") ||
      new URL(m.url).hostname !== "juejin.cn"
    )
      return asset.url
    let cached = this.refreshed.get(version)
    if (!cached || cached.until <= this.clock()) {
      if (this.refreshed.size >= 32) this.refreshed.delete(this.refreshed.keys().next().value!)
      // Renew signed URLs only. Cover scoring can take several more round trips.
      cached = {
        until: this.clock() + 300000,
        links: supplement({ ...this.io, checkImage: undefined }, src, m, true).then((fresh) => fresh.media),
      }
      this.refreshed.set(version, cached)
    }
    // Keep the shared refresh alive for the next read even if this caller stops waiting.
    let timer: NodeJS.Timeout | undefined
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ImageUnavailable()), 2000)
    })
    const links = await Promise.race([cached.links, expired]).finally(() => clearTimeout(timer))
    return (
      links.find((l) => {
        const u = new URL(l.url)
        return l.kind === asset.kind && u.origin === url.origin && u.pathname === url.pathname
      })?.url ?? asset.url
    )
  }
  async media(id: string, version: string, index: number, range?: string) {
    const find = () => {
      const data = this.get(id)
      if (!data || data.row.status !== "已发布" || data.row.time > this.clock() || data.row.fingerprint !== version)
        return
      const asset = data.material.media[index]
      const cfg = this.configuration.read()
      if (cfg.legacy) return
      const src = cfg.sources.find((s) => s.id === data.row.sourceId && s.mode === "report")
      if (asset && src) return { asset, src, material: data.material }
    }
    const info = find()
    if (!info) return
    const { asset, src } = info
    const imageScope = asset.kind === "image" && isPublic(src) && !range ? hash(id, version) : undefined
    if (imageScope && this.io.imageAvailable?.(asset.url, imageScope) === false) throw new ImageUnavailable()
    const url = new URL(await this.mediaUrl(version, src, info.material, asset))
    if (this.stopped || !find()) return
    const origin = info.material.enriched ? { ...src, key: undefined, internal: false, mediaAuth: false } : src
    // Older public feeds still publish HTTP media paths. Never request these over plaintext.
    if (!origin.internal && url.protocol === "http:" && !url.port) url.protocol = "https:"
    const requestSource = imageScope ? { ...origin, imageScope } : origin
    const res = await this.io.media(requestSource, url.href, asset.kind, range)
    try {
      if (this.stopped || !find()) {
        res.destroy()
        return
      }
    } catch (e) {
      res.destroy()
      throw e
    }
    return { kind: asset.kind, res }
  }
}
