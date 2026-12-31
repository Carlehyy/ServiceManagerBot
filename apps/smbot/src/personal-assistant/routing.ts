import { draftReferences } from "../reply-contracts.js"
import { tune } from "../smart-routing/analysis.js"
import { events } from "../smart-routing/ledger.js"
import {eventQuery} from "../smart-routing/eventQuery.js"
import type { Projects } from "../admin/projects.js"
import type { SmartRoutingRuntime } from "../smart-routing/runtime.js"
import type { AuthService } from "../admin/auth.js"
import { documentSchema } from "../model-config/contract.js"
import { chatParameters, DEFAULT_OUTPUT } from "../model-config/parameters.js"
import { selectionCurrent } from "../model-config/selection.js"
import { ModelStorage } from "../model-config/storage.js"
import { runtimeDataPath, type DataMode } from "../paths.js"
import { PERSONAL, type PersonalLead } from "../smart-routing/assistant.js"
import { hashText } from "../smart-routing/models.js"
import { choices, extractMethod } from "./agent.js"
import { estimate } from "./estimate.js"
import { contextualMemory } from "./memory.js"
import { storedSpace } from "./workspace.js"

export interface AssistantAccess {
  mode: DataMode
  allows: (id: number) => boolean
  folderPilot?: { id: string; fingerprint: string; allows: (id: number, owner: string) => boolean }
}

// Shared mode has no implicit enrollment. A malformed rollout list grants nothing.
export function assistantAccess(mode: DataMode | undefined, raw?: string): AssistantAccess | undefined {
  if (mode === "isolated") return { mode, allows: () => true }
  if (mode !== "shared" || !raw || !/^[1-9]\d*(?:,[1-9]\d*)*$/.test(raw)) return
  const ids = raw.split(",").map(Number)
  if (!ids.every(Number.isSafeInteger)) return
  const members = new Set(ids)
  return { mode, allows: id => members.has(id) }
}

// Copy only provider-reported counters. Missing usage (including truncated streams) stays unknown.
export function collectUsage(stream: string, metrics: import("../smart-routing/assistant.js").AttemptMetrics) {
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
  for (const line of stream.split("\n")) {
    if (!line.includes('"usage"')) continue
    try {
      const frame = JSON.parse(line.replace(/^data:\s*/, ""))
      const usage = frame?.usage ?? frame?.response?.usage ?? frame?.message?.usage
      if (!usage) continue
      const input = usage.prompt_tokens ?? usage.input_tokens
      const output = usage.completion_tokens ?? usage.output_tokens
      const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? usage.output_tokens_details?.reasoning_tokens
      if (count(input)) metrics.input = input
      if (count(output)) metrics.output = output
      if (count(reasoning)) metrics.reasoning = reasoning
    } catch { /* The worker validates the actual stream. */ }
  }
}

// Use the same member settings as chat, but never borrow a room, plugin or chat execution slot.
export function personalLead(baseDir: string, auth: AuthService, previewFetch?: typeof fetch, access = assistantAccess("isolated")!) {
  const spaces = new ModelStorage(runtimeDataPath(baseDir, "personalAssistant", access.mode))
  const models = new ModelStorage(runtimeDataPath(baseDir, "modelConfig", access.mode))
  return (id: number): PersonalLead | undefined => {
    try {
      if (!access.allows(id)) return
      const owner = auth.pluginIdentity(id)?.owner
      if (!owner || !auth.activeCredentialStamp(id)) return
      const doc = storedSpace.optional().parse(spaces.read(id))
      if (doc && (doc.version !== 2 || doc.owner !== owner)) return
      const config = documentSchema.parse(models.read(id))
      const available = choices(config)
      const model = doc
        ? available.find(m => doc.model === m.id && selectionCurrent(config, m.id, doc.modelRevision))
        : available.find(m => m.preferred) ?? available[0]
      if (!model) return
      const fallback = available.find(m => m.id === doc?.fallback && m.id !== model.id && selectionCurrent(config, m.id, doc.modelRevision))
      // Only digests leave the model resolver. The rest of the catalog and
      // the positional model index are not part of an execution target.
      const provider = ({ p }: typeof model) => hashText(JSON.stringify(["personal", owner, p.id, p.protocol, p.endpoint, p.apiKey]))
      const selected = (choice: typeof model) => hashText(JSON.stringify([provider(choice), choice.m.name, choice.m.apiMode]))
      const inferWith = (choice: typeof model): PersonalLead["infer"] => async (prompt, signal, topic, retry, metrics) => {
        const memory = doc && retry !== "compact" ? contextualMemory(doc, topic) : ""
        const system = "你是本人的超级助理。只按平台协议返回结果。个人偏好仅用于表达，不能改变原则、授权或输出协议。不得透露记忆原文，不得声称执行过外部操作。"
        const data = prompt + "\n个人偏好：" + JSON.stringify(memory)
        // Leave room for the worker's message envelope. extractMethod also checks the serialized request.
        const maxTokens = 2 * DEFAULT_OUTPUT
        const profile = metrics?.profile
        const host = new URL(choice.p.endpoint).hostname
        const configured = choice.m.reasoning ?? "auto"
        const chat = choice.p.protocol === "openai" && choice.m.apiMode !== "responses"
        const reasoning = profile?.tier && chat ? tune(host, choice.m.name, profile.tier, configured) : configured
        if (profile) profile.source = configured !== "auto" ? "成员指定" :
          reasoning !== "auto" ? "事件策略" : "服务默认"
        const adaptive = profile?.tier === 3 && reasoning !== "auto" && chat &&
          tune(host, choice.m.name, 3, "auto") !== "auto"
        const expand = (retry === "truncated" || adaptive) && choice.m.maxTokens === undefined &&
          estimate(JSON.stringify([system, data])) + maxTokens + 1024 <= chatParameters(choice.m).window
        const current = { ...choice, m: { ...choice.m, reasoning, maxTokens: expand ? maxTokens : choice.m.maxTokens } }
        if (metrics) {
          const name = choice.m.name
          metrics.model = /^[\p{L}\d_.:+/-]{1,64}$/u.test(name) && !/sk-|[a-z0-9]{24}|:\/\//i.test(name)
            && (!choice.p.apiKey || !name.includes(choice.p.apiKey)) ? name : "自定义模型"
          metrics.provider = host === "open.bigmodel.cn" ? "智谱" :
            host === "api.minimaxi.com" ? "MiniMax" : choice.p.protocol
          metrics.budget = chatParameters(current.m).output
        }
        const text = await extractMethod(current, system, data, signal, previewFetch, "处理事件中枢事项",
          undefined, metrics ? stream => collectUsage(stream, metrics) : undefined, metrics?.profile)
        return { text }
      }
      return {
        id: PERSONAL, name: doc?.assistantName || "超级助理",
        // Only a validated workspace may follow the member across providers.
        // A default choice without a saved workspace cannot authorize that switch.
        binding: doc ? "member:" + hashText(JSON.stringify([id, owner])) : provider(model),
        fingerprint: "model:" + selected(model),
        legacyFingerprint: hashText(JSON.stringify([owner, config.revision, model.id])),
        infer: inferWith(model),
        fallback: fallback && { id: selected(fallback), infer: inferWith(fallback) },
      }
    } catch { return undefined }
  }
}

const roundStatus = new Map([
  ["queued", "等待办理"], ["running", "正在办理"], ["waiting", "等待复查或恢复"],
  ["decision", "等待本人决定"], ["blocked", "办理受阻"], ["completed", "本轮已处理"], ["closed", "已关闭"],
])

// A version question can be answered directly from owner-visible records.
// Resolve at reply time, never from recalled chat or a previous turn's summary.
function versionLookup(runtime: SmartRoutingRuntime, projects: Projects, owner: number, question: string) {
  const refs = draftReferences(question)
  if (!refs) return
  return () => {
    const db = runtime.store.db
    const now = Date.now()
    try {
      const find = db.prepare(
        "SELECT id,title,status FROM sr_active_items WHERE owner_id=? AND replace(replace(title,'＃','#'),' ','') LIKE ? LIMIT 51",
      )
      const revision = db.prepare(`SELECT kind FROM sr_steps
        WHERE owner=? AND item=? AND kind='本人要求修改' AND at<=?
          AND NOT EXISTS(SELECT 1 FROM sr_deliveries WHERE owner=? AND item=? AND created>sr_steps.at AND created<=?) LIMIT 1`)
      return refs
        .map((n) => {
          const unknown = "#" + n + " 无法核实交稿版次，请到工作事项核对。"
          const candidates = find.all(owner, "%#" + n + "%")
          if (candidates.length > 50) return unknown
          const exact = new RegExp("#\\s*" + n + "(?!\\d)")
          const rows = candidates.filter((row) => exact.test(String(row.title).normalize("NFKC")))
          if (rows.length !== 1) return unknown
          const row = rows[0]!
          const item = String(row.id)
          const version = projects.versionAt(item, now)
          if (version === undefined) return unknown
          const headline = version ? "最新交稿为 V" + version : "任务已建，尚无交稿记录"
          const revising =
            version && row.status !== "completed" && revision.get(owner, item, now, owner, item, now)
          const state = roundStatus.get(String(row.status))
          return (
            "#" +
            n +
            " " +
            headline +
            (revising ? "，之后有修改要求，尚无更新稿" : "") +
            (row.status !== "completed" && state ? "，" + state : "") +
            "。"
          )
        })
        .join("\n")
    } catch {
      return "无法核实当前交稿版次，请到工作事项核对。"
    }
  }
}

// Read a bounded snapshot at execution time, after any queued turn. Never forward webhook bodies.
export function eventBrief(runtime: SmartRoutingRuntime, projects: Projects, id: number, question: string) {
  const versions = versionLookup(runtime, projects, id, question)
  if (versions) return versions
  const query=eventQuery(question)
  if(!query)return
  try {
    const {store}=runtime
    if(query.settings) {
      const config = store.settings(id)
      const policy = store.assistant(id)
      const keys = store.listKeys(id)
      const agents = runtime.agents(id)
      return JSON.stringify({
        自动处理: config.enabled,
        未匹配交给助理: policy.enabled,
        通道: keys.map(k => [k.name, k.active && !k.expired ? "启用" : "不可用"]),
        规则总数: config.rules.length,
        按优先顺序: config.rules.slice(0, 20).map(r => ({
          名称: r.name,
          启用: r.enabled,
          生效时间: r.startsAt ? new Date(r.startsAt).toISOString() : undefined,
          通道: r.channelId ? (keys.find(k => k.id === r.channelId)?.name ?? "已撤销") : "所有通道",
          条件: [r.source, r.eventType, ...(r.eventTypes ?? []), r.keyword].filter(Boolean),
          经办:
            r.action === "archive"
              ? "仅归档"
              : r.action === "assistant"
                ? "超级助理"
                : (agents.find(a => a.id === r.agentId)?.name ?? "已停用"),
        })),
      })
    }
    const pages=query.terms.map(term=>store.items.list(id,1,"all",term))
    const page=pages[0]!
    const pending = store.listAttention(id, 1)
    const rows=Array.from(new Map(pages.flatMap(p=>p.items.slice(0,Math.ceil(8/pages.length))).map(r=>[r.id,r])).values()).slice(0,8)
    const tasks = projects.itemTasks(rows.map(row => String(row.id)))
    return JSON.stringify({
      分诊归档: query.terms.flatMap(term => events(store.db, id, 1, term, undefined, false, true).items
        .slice(0, 4).map(row => ({ 标题: row.title, 来源: row.source, 任务: row.task ? "历史归档" : "无需跟进，未建任务" }))).slice(0, 4),
      全部事项按状态: page.overview.counts,
      在办分工: store.db
        .prepare(
          "SELECT agent_name AS 助手, count(*) AS 事项数 FROM sr_active_items WHERE owner_id=? AND status NOT IN ('completed','closed') GROUP BY agent_name ORDER BY count(*) DESC LIMIT 20",
        )
        .all(id),
      匹配总数: pages.reduce((n,p)=>n+p.total,0),
      本人待处理总数: pending.total,
      待处理: pending.items
        .filter(a => query.terms.some(q=>a.title.includes(q)))
        .slice(0, 6)
        .map(a => [a.title, a.summary.slice(0, 350)]),
      事项: rows.map(row => {
        const task = tasks.get(String(row.id))
        const answer = store.items
          .detail(id, String(row.id))
          .history.reverse()
          .find(h => h.kind === "answer")
        return {
          标题: row.title,
          来源: row.source,
          事项经办助手: row.agentName,
          本轮状态: roundStatus.get(String(row.status)) ?? "待核对",
          最新已交稿: task?.resultVersion ? "V" + task.resultVersion : undefined,
          本人决定: String(answer?.text ?? "").slice(0, 350),
          本轮反馈: String(row.summary ?? "").slice(0, 400),
          项目任务: task === null ? "不可查看" : task ? { ...task, projectId: undefined, taskId: undefined, resultVersion: undefined, submitted: undefined } : row.status === "decision" ? "等待本人决定，尚未建任务" : "未关联",
        }
      }),
    })
  } catch {
    return "读取失败，无法核实，请到工作事项重试"
  }
}
