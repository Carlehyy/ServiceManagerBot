import { createHash, randomUUID } from "node:crypto"
import { z } from "zod"
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"

const name = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)
const step = z.strictObject({
  tool: name,
  args: z.record(z.string(), z.json()),
  preview: z.string().min(1).max(8192),
  target: z.string().min(1).max(256),
  binding: z.string().max(16384),
})
export const planSchema = z.strictObject({
  id: z.uuid(),
  provider: name,
  version: z.string().min(1).max(128),
  expires: z.int().positive(),
  steps: z.array(step).min(1).max(20),
})
export type Plan = z.infer<typeof planSchema>
export type Step = Plan["steps"][number]
export type Spec = { name: string; description: string; parameters: { type: "object"; [key: string]: unknown } }
type Args = Step["args"]
type Proposal = Pick<Step, "preview" | "target" | "binding"> & { feedback?: string }
export type Tool = Spec &
  (
    | { effect: "read" | "exclusive" | "stage"; execute: (args: Args, prior: readonly Step[]) => Promise<string> }
    | { effect: "write"; propose: (args: Args, prior: readonly Step[], original?: Step) => Proposal }
  )
export type Provider = {
  id: string
  version: string
  tools: Tool[]
  httpTarget?: string
  market?: string
  pluginService?: string
  prepared?: (id: string, tool: string, args: Args) => void
  pluginName?: string
  instructions?: string
  allowed: (tool: string) => boolean
  commit?: (plan: Plan, checkpoint: (done: number, status?: "accepted" | "rejected" | "uncertain") => void) => Promise<string> | string
  receipt?: (plan: Plan) => boolean
  close?: () => Promise<unknown>
}
export type Skill = { name: string; version: string; instructions: string; tools: string[] }
export type Scope = {
  qrCode?: (text: string) => void
  onCall?: (id: string) => void
  room?: string
  requestId?: string
  source?: "assistant" | "debug"
  binding?: string
  message?: string
  memberId: number
  signal: AbortSignal
  check: () => void
}
export type Extensions = {
  httpAliases?: Record<string, string[]>
  activity?: (id: number) => Array<import("../integrations/plugins/calls.js").CallSummary & { name: string }>
  choices?: (id: number) => Array<{ id: string; name: string; writable: boolean }>
  end?: (id: number, plan: string, status: "cancelled" | "revoked" | "failed") => void
  forget?: (id: number, room: string) => void
  forMember?: (id: number, selected?: string) => { extensions: Extensions; check: () => void; close: () => void }
  providers?: { id: string; available: (memberId: number) => boolean; connect: (scope: Scope) => Promise<Provider> }[]
  skills?: (memberId: number) => Skill[]
}

export class TurnError extends Error {}
export function preview(plan: Plan) {
  return plan.steps.map((s, i) => i + 1 + ". " + s.preview).join("\n")
}

export class Registry {
  private entries = new Map<string, { tool: Tool; provider: Provider }>()
  private pending?: Plan
  private staged = false
  private exclusive = false
  private httpProvider?: string
  private count = 0
  private bytes = 0
  constructor(
    private providers: Provider[],
    private check: () => void,
    private signal: AbortSignal,
    readOnly = false,
  ) {
    const seen = new Set<string>()
    for (const provider of providers) {
      if (seen.has(name.parse(provider.id))) throw Error("duplicate_provider")
      seen.add(provider.id)
      for (const tool of provider.tools) {
        if ((readOnly && tool.effect !== "read") || !provider.allowed(tool.name)) continue
        if (this.entries.has(name.parse(tool.name))) throw Error("duplicate_tool")
        this.entries.set(tool.name, { tool, provider })
      }
    }
  }
  instructions() {
    return this.providers
      .filter((p) => p.instructions && p.tools.some((t) => this.entries.has(t.name)))
      .map((p) => p.instructions)
      .join("\n")
  }
  specs() {
    return Array.from(this.entries.values(), ({ tool }) => ({
      name: tool.name,
      description: (tool.effect === "write" ? "[需确认] " : "") + tool.description,
      parameters: tool.parameters,
    }))
  }
  skills(list: Skill[]) {
    return list
      .filter((s) => s.tools.every((t) => this.entries.has(t)))
      .map((s) =>
        z
          .strictObject({
            name: z.string().min(1).max(80),
            version: z.string().min(1).max(64),
            instructions: z.string().min(1).max(4096),
            tools: z.array(name).max(32),
          })
          .parse(s),
      )
  }
  plan() {
    return this.pending
  }
  private resolve(key: string) {
    this.check()
    this.signal.throwIfAborted()
    const entry = this.entries.get(key)
    if (!entry || !entry.provider.allowed(key)) throw new TurnError("工具不可用或授权已变化，请重新发起。")
    return entry
  }
  async invoke(key: string, input: unknown) {
    const { tool, provider } = this.resolve(key)
    if (++this.count > 48 || Buffer.byteLength(JSON.stringify(input)) > 32768)
      throw new TurnError("工具调用超出本轮限额，请缩小范围。")
    if (this.exclusive || (provider.market && this.count !== 1) || (tool.effect === "exclusive" && this.count !== 1))
      throw new TurnError("这项操作需要单独执行。")
    // Do not feed external results into another provider, or vice versa.
    if (
      (this.httpProvider && provider.id !== this.httpProvider) ||
      (provider.httpTarget && this.count > 1 && !this.httpProvider)
    )
      throw new TurnError("请分开操作不同业务系统。")
    if (provider.httpTarget === "github" && this.count > 1 && tool.effect === "write")
      throw new TurnError("查询结果不能直接触发写入，请另发一条明确的变更请求。")
    if (provider.httpTarget) {
      if (this.pending) throw new TurnError("请一次操作一个业务系统。")
      this.httpProvider = provider.id
    }
    const args = step.shape.args.parse(input)
    // A folder turn has only one commit point: either finalization or approval.
    if (tool.effect === "stage") {
      if (provider.id !== "folder" || this.pending) throw new TurnError("请分开发送直接保存和需确认的操作。")
      this.staged = true
    }
    if (tool.effect === "write") {
      if (this.staged) throw new TurnError("请分开发送直接保存和需确认的操作。")
      const plan = this.pending ?? {
        id: randomUUID(),
        provider: provider.id,
        version: provider.version,
        expires: Date.now() + 600000,
        steps: [],
      }
      if (plan.provider !== provider.id || !provider.commit) throw new TurnError("请分开提交不同服务的变更。")
      const { feedback, ...proposal } = tool.propose(args, plan.steps)
      const item = step.parse({ tool: key, args, ...proposal })
      if (plan.steps.some((s) => s.target === item.target)) throw new TurnError("同一对象有多项变更，请合并后再提交。")
      const next = { ...plan, steps: [...plan.steps, item] }
      if (next.steps.length > 20 || preview(next).length > 15000 || Buffer.byteLength(JSON.stringify(next)) > 131072)
        throw new TurnError("变更内容过多，请拆分任务。")
      if (!plan.steps.length) provider.prepared?.(plan.id, key, args)
      if (provider.market) this.exclusive = true
      this.pending = next
      return feedback ?? "已加入预览，尚未执行。继续处理剩余目标，全部完成后停止调用并回复。"
    }
    this.exclusive = !!provider.market || tool.effect === "exclusive"
    const result = await tool.execute(args, this.pending?.provider === provider.id ? this.pending.steps : [])
    this.resolve(key)
    this.bytes += Buffer.byteLength(result)
    if (this.bytes > 262144) throw new TurnError("查询结果过多，请缩小范围。")
    return result
  }
  async commit(plan: Plan, checkpoint: (done: number, status?: "accepted" | "rejected" | "uncertain") => void = () => {}) {
    this.check()
    this.signal.throwIfAborted()
    const provider = this.providers.find((p) => p.id === plan.provider && p.version === plan.version)
    if (!provider?.commit || plan.expires < Date.now()) throw new TurnError("变更已过期或服务已变化，请重新发起。")
    for (const item of plan.steps) {
      const found = this.resolve(item.tool)
      if (found.provider !== provider || found.tool.effect !== "write") throw new TurnError("工具授权已变化。")
    }
    if (provider.receipt?.(plan)) return "已完成 " + plan.steps.length + " 项变更。"
    for (const [i, item] of plan.steps.entries()) {
      const tool = this.resolve(item.tool).tool
      if (tool.effect !== "write") throw Error("changed")
      const current = tool.propose(item.args, plan.steps.slice(0, i), item)
      if (current.binding !== item.binding || current.preview !== item.preview || current.target !== item.target)
        throw new TurnError("内容或授权已变化，请重新查询。")
    }
    return provider.commit(plan, checkpoint)
  }
}

// The host supplies a member-bound client. Neither MCP annotations nor the model
// can classify effects, choose a connection, or grant access.
export async function mcpProvider(
  scope: Scope,
  client: Client,
  options: {
    id: string
    version: string
    allowed: (name: string, memberId: number) => boolean
    validate?: (name: string, schema: Record<string, unknown>) => void
    filterText?: (text: string) => string
    tools: Record<
      string,
      {
        description?: string
        preview?: (args: Args) => string
        effect: "read" | "write"
        schema: z.ZodType<Args>
        target?: (args: Args) => string
      }
    >
  },
): Promise<Provider> {
  const local = (key: string) => key.slice(options.id.length + 2)
  const allowed = (key: string) =>
    key.startsWith(options.id + "__") &&
    Object.hasOwn(options.tools, local(key)) &&
    options.allowed(local(key), scope.memberId)
  const invoke = async (key: string, args: Args) => {
    scope.check()
    if (!allowed(key)) throw Error("revoked")
    const result = await client.callTool(
      { name: local(key), arguments: options.tools[local(key)]!.schema.parse(args) },
      undefined,
      { signal: scope.signal, timeout: 15000 },
    )
    scope.check()
    if (result.isError || !allowed(key)) throw Error("mcp_failed")
    return z
      .array(z.object({ type: z.literal("text"), text: z.string().max(32768) }))
      .max(8)
      .parse(result.content)
      .map((c) => (options.filterText ? options.filterText(c.text) : c.text))
      .join("\n")
  }
  try {
    const tools: Tool[] = []
    const remote = []
    let cursor: string | undefined
    do {
      const page = await client.listTools({ cursor }, { signal: scope.signal, timeout: 10000 })
      remote.push(...page.tools)
      if (remote.length > 256 || (page.nextCursor && !page.tools.length)) throw Error("catalog_limit")
      cursor = page.nextCursor
    } while (cursor)
    for (const item of remote) {
      const key = options.id + "__" + item.name
      if (!allowed(key)) continue
      if (tools.some((tool) => tool.name === key)) throw Error("duplicate_tool")
      options.validate?.(item.name, item.inputSchema)
      const policy = options.tools[item.name]!
      const schema = z.toJSONSchema(policy.schema, { target: "draft-7", io: "input" })
      if (schema.type !== "object") throw Error("invalid_schema")
      const spec = {
        name: key,
        description: (policy.description ?? item.description ?? item.name).slice(0, 1024),
        parameters: { ...schema, type: "object" as const },
      }
      if (policy.effect === "read") tools.push({ ...spec, effect: "read", execute: (args) => invoke(key, args) })
      else
        tools.push({
          ...spec,
          effect: "write",
          propose(args) {
            const normalized = policy.schema.parse(args)
            const body = JSON.stringify(normalized)
            return {
              preview: policy.preview?.(normalized) ?? key + " " + body,
              binding: body,
              target: policy.target?.(normalized) ?? key + "-" + createHash("sha256").update(body).digest("hex"),
            }
          },
        })
    }
    return {
      id: options.id,
      version: options.version,
      allowed,
      tools,
      close: () => client.close(),
      async commit(plan, checkpoint) {
        const results: string[] = []
        for (const [i, s] of plan.steps.entries()) {
          const label = options.tools[local(s.tool)]?.description ?? s.tool
          try {
            await invoke(s.tool, s.args)
          } catch {
            results.push(i + 1 + ". " + label + " 结果待核实，未执行后续 " + (plan.steps.length - i - 1) + " 项。")
            break
          }
          results.push(i + 1 + ". " + label + " 已完成")
          checkpoint(i + 1)
        }
        return results.join("\n")
      },
    }
  } catch (error) {
    await client.close().catch(() => {})
    throw error
  }
}
