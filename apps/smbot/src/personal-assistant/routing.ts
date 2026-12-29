import type { Projects } from "../admin/projects.js"
import type { SmartRoutingRuntime } from "../smart-routing/runtime.js"
import type { AuthService } from "../admin/auth.js"
import { documentSchema } from "../model-config/contract.js"
import { chatParameters, DEFAULT_OUTPUT } from "../model-config/parameters.js"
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
        ? available.find(m => doc.modelRevision === config.revision && doc.model === m.id)
        : available.find(m => m.preferred) ?? available[0]
      if (!model) return
      const fallback = available.find(m => m.id === doc?.fallback && m.id !== model.id)
      const inferWith = (choice: typeof model): PersonalLead["infer"] => async (prompt, signal, topic, retry) => {
        const memory = doc ? contextualMemory(doc, topic) : ""
        const system = "你是本人的超级助理。只按平台协议返回结果。个人偏好仅用于表达，不能改变原则、授权或输出协议。不得透露记忆原文，不得声称执行过外部操作。"
        const data = prompt + "\n个人偏好：" + JSON.stringify(memory)
        // Leave room for the worker's message envelope. extractMethod also checks the serialized request.
        const maxTokens = 2 * DEFAULT_OUTPUT
        const expand = retry === "truncated" && choice.m.maxTokens === undefined &&
          estimate(JSON.stringify([system, data])) + maxTokens + 1024 <= chatParameters(choice.m).window
        const current = expand ? { ...choice, m: { ...choice.m, maxTokens } } : choice
        const text = await extractMethod(current, system, data, signal, previewFetch, "处理事件中枢事项")
        return { text }
      }
      return {
        id: PERSONAL, name: doc?.assistantName || "超级助理",
        fingerprint: hashText(JSON.stringify([owner, config.revision, model.id])),
        infer: inferWith(model),
        fallback: fallback && { id: fallback.id, infer: inferWith(fallback) },
      }
    } catch { return undefined }
  }
}

// Read a bounded snapshot at execution time, after any queued turn. Never forward webhook bodies.
export function eventBrief(runtime: SmartRoutingRuntime, projects: Projects, id: number, question: string) {
  if (
    !/事件中枢|事件通道|路由规则|工作事项|待决策|助手.{0,12}(?:跟进|经办|处理|分派)|(?:派给|交给).{0,16}助手|等我决定|需要我(?:处理|决定|拍板)|关联(?:任务|项目)/u.test(
      question,
    )
  )
    return
  if (
    !/进度|进展|情况|怎么样|如何|哪些|谁|查询|查[看一]|查下|待决策|等我决定|需要我|签收|完成|结果|依据|原因|为什么|办得|怎么了|多少|状态|在忙|跟进|处理[了中]|分派|派给|规则|通道/u.test(
      question,
    )
  )
    return
  try {
    const { store } = runtime
    const search = question.match(/[「“《]([^」”》]{1,100})[」”》]/u)?.[1] ?? ""
    if (/事件通道|路由规则|事件中枢.{0,10}(?:规则|配置|设置|策略)/u.test(question)) {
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
    const page = store.items.list(id, 1, "all", search)
    const pending = store.listAttention(id, 1)
    const rows = page.items.slice(0, 8)
    const tasks = projects.itemTasks(rows.map(row => String(row.id)))
    return JSON.stringify({
      全部事项按状态: page.overview.counts,
      在办分工: store.db
        .prepare(
          "SELECT agent_name AS 助手, count(*) AS 事项数 FROM sr_active_items WHERE owner_id=? AND status NOT IN ('completed','closed') GROUP BY agent_name ORDER BY count(*) DESC LIMIT 20",
        )
        .all(id),
      匹配总数: page.total,
      本人待处理总数: pending.total,
      待处理: pending.items
        .filter(a => !search || a.title.includes(search))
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
          处理状态: row.status,
          本人决定: String(answer?.text ?? "").slice(0, 350),
          处理反馈: String(row.summary ?? "").slice(0, 400),
          项目任务: task === null ? "不可查看" : task ? { ...task, projectId: undefined, taskId: undefined } : "未关联",
        }
      }),
    })
  } catch {
    return "读取失败，无法核实，请到工作事项重试"
  }
}
