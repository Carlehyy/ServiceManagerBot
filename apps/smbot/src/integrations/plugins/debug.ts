import { z } from "zod"
import { Registry, preview, TurnError, type Plan, type Scope } from "../../personal-assistant/registry.js"
import { PluginError } from "./archive.js"
import { buildRequest } from "./http-client.js"
import { httpProvider } from "./http-provider.js"
import { hash } from "./http-targets.js"
import { details, instance, type Identity, type Installation, type Plugins } from "./service.js"

const request = z.strictObject({ session: z.uuid(), tool: z.string().max(48), args: z.record(z.string(), z.json()) })
const decision = z.strictObject({ session: z.uuid(), confirmationId: z.uuid(), accept: z.boolean() })
const missing = () => new PluginError("调试确认不存在或已失效", 404)
type Pending = { binding: string; member: number; plan: Plan; close: () => void }

export class PluginDebug {
  private pending = new Map<string, Pending>()
  private recent = new Map<number, number[]>()
  constructor(private plugins: Plugins) {}
  private limit(id: number) {
    const now = Date.now()
    const times = (this.recent.get(id) ?? []).filter((t) => now - t < 60000)
    if (times.length >= 30) throw new PluginError("调试过于频繁，请稍后再试", 429)
    this.recent.set(id, [...times, now])
  }
  async run(
    action: string,
    m: Identity,
    item: Installation,
    revision: number,
    page: string,
    data: unknown,
    valid: () => void,
    signal: AbortSignal,
  ) {
    const p = this.plugins,
      manifest = details(item)
    if (!("target" in manifest)) throw new PluginError("仅 HTTP 插件支持调试")
    const target = p.targets.resolve(manifest, m.owner)
    const input = action === "decision" ? decision.parse(data) : request.parse(data)
    const tool =
      "tool" in input ? manifest.tools.find((t) => t.name === input.tool && item.selected.includes(t.name)) : undefined
    if (
      !target ||
      !item.values ||
      item.endpoint !== target.endpoint ||
      item.policy !== target.version ||
      item.verified !== "ok"
    )
      throw new PluginError("请先保存配置并检查连接")
    const enabled = p.state(m, item).enabled
    if ("tool" in input) {
      this.limit(m.id)
      if (!tool) throw new PluginError("工具不可用", 404)
      if (action === "preview" && (!enabled || tool.effect === "read")) {
        try {
          buildRequest(tool, item.values, input.args, target)
        } catch {
          throw new PluginError("请核对输入的业务字段")
        }
        return { preview: [target.label, tool.request.method, tool.request.path, "未发送"].join(" · ") }
      }
      if (action === "query" && tool.effect !== "read") throw new PluginError("写入需要确认")
    }
    if (!enabled || !item.grant) throw new PluginError("请启用插件并授权工具", 403)
    const binding = hash([
      "debug",
      page,
      input.session,
      m.owner,
      m.credentialsVersion,
      item.id,
      item.grant.version,
      target.version,
      revision,
    ])
    const watch = p.watch(m.id, [item])
    const check = () => {
      valid()
      const live = p.member(m.id)
      const doc = p.read(live)
      const current = instance(doc, item.id)
      if (
        signal.aborted ||
        watch.signal.aborted ||
        live.owner !== m.owner ||
        doc.revision !== revision ||
        current.grant?.version !== item.grant?.version ||
        !p.state(live, current).enabled
      )
        throw new PluginError("调试授权已变化，请重新打开", 409)
    }
    let callId: string | undefined
    const scope: Scope = {
      source: "debug",
      binding,
      signal: AbortSignal.any([signal, watch.signal]),
      check,
      memberId: m.id,
      onCall: (id) => {
        callId = id
      },
    }
    const id = "pi" + item.id.replaceAll("-", "")
    const provider = p.calls.wrap(
      m,
      item,
      scope,
      httpProvider({ member: m, item, manifest, targets: p.targets, target, scope }, id, item.grant.version),
    )
    const registry = new Registry([provider], check, scope.signal)
    const start = Date.now()
    try {
      check()
      if ("confirmationId" in input) {
        const entry = this.pending.get(input.confirmationId)
        if (!entry || entry.binding !== binding || entry.member !== m.id) throw missing()
        entry.close()
        const plan = entry.plan
        if (!input.accept) {
          p.calls.change(m, plan.id, "cancelled")
          return { callId: plan.id, result: "已取消，未执行变更。" }
        }
        const result = await registry.commit(plan)
        check()
        return { callId: plan.id, result, ms: Date.now() - start }
      }
      const result = await registry.invoke(id + "__" + input.tool, input.args)
      check()
      const plan = registry.plan()
      if (!plan) return { result, callId, ms: Date.now() - start }
      // Retain the plan and its immutable binding, never the provider or input credentials.
      this.remember(m, item.id, binding, plan)
      return { confirmationId: plan.id, expires: plan.expires, preview: preview(plan) }
    } catch (e) {
      if (e instanceof TurnError) throw new PluginError(e.message, 422)
      throw e
    } finally {
      watch.close()
    }
  }
  private remember(m: Identity, installation: string, binding: string, plan: Plan) {
    const p = this.plugins
    const hold = p.watch(m.id, [{ id: installation }])
    const close = () => {
      clearTimeout(timer)
      hold.signal.removeEventListener("abort", abandon)
      hold.close()
      this.pending.delete(plan.id)
    }
    const abandon = () => {
      close()
      p.calls.safely(() => p.calls.change(m, plan.id, "revoked"))
    }
    const timer = setTimeout(
      () => {
        close()
        p.calls.safely(() => p.calls.change(m, plan.id, "expired"))
      },
      Math.max(1, plan.expires - Date.now()),
    ).unref()
    hold.signal.addEventListener("abort", abandon, { once: true })
    this.pending.set(plan.id, { binding, member: m.id, plan, close })
  }
}
