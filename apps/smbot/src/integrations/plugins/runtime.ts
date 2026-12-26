import { marketProvider } from "./octop.js"
import { publicCall } from "./calls.js"
import { randomUUID } from "node:crypto"
import { z } from "zod"
import { TurnError, type Extensions, type Provider, type Scope, type Skill } from "../../personal-assistant/registry.js"
import { normalizeXiaolubanRecipient, validateIntegrationText } from "../contracts.js"
import { httpProvider } from "./http-provider.js"
import { openMcp } from "./catalog.js"
import { details, type Identity, type Installation, type Plugins } from "./service.js"

function sender(
  plugins: Plugins,
  member: Identity,
  scope: Scope,
  id: string,
  version: string,
  generation: string,
): Provider {
  const name = id + "__send_welink_message"
  const schema = z.strictObject({ recipient: z.string().optional(), text: z.string().min(1).max(6000) })
  function parse(input: unknown) {
    const args = schema.parse(input)
    const recipient =
      args.recipient === undefined
        ? plugins.xiao.defaultRecipient(member.id)
        : normalizeXiaolubanRecipient(args.recipient)
    if (!recipient) throw new TurnError("请提供有效的收件人工号。")
    return { recipient, text: validateIntegrationText(args.text) }
  }
  return {
    id,
    version,
    allowed: (key) => key === name,
    tools: [
      {
        name,
        effect: "write",
        description: "用本人的小鲁班连接发送 WeLink 消息。recipient 为收件人工号，省略时发给本人，text 为完整正文。",
        parameters: { ...z.toJSONSchema(schema), type: "object" },
        propose(args, prior, original) {
          if (prior.length) throw new TurnError("请一次发送一条小鲁班消息。")
          const { recipient, text } = parse(args)
          return {
            preview: "小鲁班发送给 " + recipient + "\n" + text,
            target: recipient,
            binding: original?.binding ?? randomUUID(),
          }
        },
      },
    ],
    async commit(plan, checkpoint) {
      if (plan.steps.length !== 1) throw new TurnError("请重新发起发送。")
      const step = plan.steps[0]!
      const { recipient, text } = parse(step.args)
      scope.check()
      const result = await plugins.xiao.sendConfirmed(member, generation, step.binding, text, recipient)
      checkpoint(0, result.outcome === "accepted" || result.outcome === "rejected" ? result.outcome : "uncertain")
      return result.outcome === "accepted"
        ? "小鲁班已受理，请在 WeLink 核对收件。"
        : result.outcome === "rejected"
          ? "小鲁班未受理，请检查连接。"
          : "发送结果待核实，请先在 WeLink 核对，不要重复发送。"
    },
  }
}

export function pluginExtensions(plugins: Plugins, base: Extensions = {}): Extensions {
  return {
    ...base,
    choices(id) {
      if (!plugins.visible.cards) return []
      try {
        const m = plugins.member(id)
        return plugins
          .read(m)
          .items.filter((i) => plugins.state(m, i).enabled && details(i).kind !== "skill")
          .map((i) => ({
            id: i.id,
            name: details(i).name,
            writable: plugins.view(m, i).capabilities.some((t) => i.selected.includes(t.name) && t.effect === "write"),
          }))
      } catch {
        return []
      }
    },
    activity(id) {
      if (!plugins.visible.cards) return []
      try {
        const m = plugins.member(id),
          items = plugins.read(m).items
        return plugins.calls.read(m).rows.flatMap((e) => {
          const i = items.find((i) => i.id === e.installation)
          if (!i || !e.room || !e.requestId || e.source !== "assistant") return []
          if (e.status === "pending" && (i.grant?.version !== e.grant || !plugins.state(m, i).enabled))
            plugins.calls.change(m, e.id, (e.status = "revoked"))
          return [{ ...publicCall(e), name: details(i).name }]
        })
      } catch {
        return []
      }
    },
    end(id, plan, status) {
      plugins.calls.safely(() => plugins.calls.change(plugins.member(id), plan, status))
    },
    forget(id, room) {
      plugins.calls.safely(() => plugins.calls.forget(plugins.member(id), room))
    },
    forMember(memberId, selected) {
      const member = plugins.member(memberId)
      const httpAliases = plugins.targets.aliases()
      let items: Installation[]
      try {
        items = plugins
          .read(member)
          .items.filter((item) => (!selected || item.id === selected) && plugins.state(member, item).enabled)
      } catch {
        if (selected) throw new TurnError("所选插件不可用，请重新选择。")
        return { extensions: { ...base, httpAliases }, check() {}, close() {} }
      }
      if (selected && (!items.length || details(items[0]!).kind === "skill"))
        throw new TurnError("所选插件不可用，请重新选择。")
      if (!items.length) return { extensions: { ...base, httpAliases }, check() {}, close() {} }
      const watch = plugins.watch(memberId, items)
      const skills: Skill[] = []
      const providers = [...(selected ? [] : (base.providers ?? []))]
      const budget = AbortSignal.timeout(10000)
      const used = new Set<Installation>()
      const check = () => {
        for (const item of used)
          if (!plugins.state(member, item).enabled) throw new TurnError("业务授权已变化，请重新发起。")
        if (watch.signal.aborted) throw new TurnError("插件授权已变化，请重新发起。")
      }
      for (const item of items) {
        const m = details(item)
        const grant = item.grant!
        const id = "pi" + item.id.replaceAll("-", "")
        if ("skill" in m && item.instructions)
          skills.push({
            name: m.name,
            version: m.version,
            instructions: item.instructions,
            tools: m.skill.requires.map((t) => id + "__" + t),
          })
        if (m.kind === "skill") continue
        const available = (who: number) => {
          if (who !== memberId || watch.signal.aborted) return false
          const live = plugins.member(who)
          if (live.owner !== member.owner) return false
          const current = plugins.read(live).items.find((row) => row.id === item.id)
          return !!current && current.grant?.version === grant.version && plugins.state(live, current).enabled
        }
        providers.push({
          id,
          available,
          async connect(scope) {
            const signal = AbortSignal.any([scope.signal, watch.signal])
            const bound = { ...scope, signal }
            bound.check()
            const tracked = (provider: Provider) =>
              plugins.calls.wrap(member, item, bound, { ...provider, pluginName: m.name })
            if (m.kind === "octop") {
              if (!available(memberId)) throw new TurnError("插件授权已变化。")
              used.add(item)
              return tracked(marketProvider(m, bound, id, grant.version))
            }
            if (m.kind === "builtin") return sender(plugins, member, bound, id, grant.version, grant.generation)
            if ("target" in m) {
              const target = plugins.targets.resolve(m, member.owner)
              if (!target || !available(memberId)) throw new TurnError("业务目标不可用。")
              used.add(item)
              return tracked(
                httpProvider(
                  { member, item, manifest: m, targets: plugins.targets, target, scope: bound },
                  id,
                  grant.version,
                ),
              )
            }
            const service = plugins.catalog.get(m.service)!
            const abort = new AbortController()
            const cancel = () => abort.abort()
            budget.throwIfAborted()
            budget.addEventListener("abort", cancel, { once: true })
            try {
              const provider = await openMcp(
                service,
                { ...bound, signal: AbortSignal.any([signal, abort.signal]) },
                item.secret!,
                id,
                grant.version,
                item.selected,
                () => available(memberId),
              )
              return tracked({ ...provider, pluginService: m.service })
            } finally {
              budget.removeEventListener("abort", cancel)
            }
          },
        })
      }
      return {
        extensions: {
          providers,
          httpAliases,
          skills: (who) => (who === memberId ? [...(selected ? [] : (base.skills?.(who) ?? [])), ...skills] : []),
        },
        check,
        close: watch.close,
      }
    },
  }
}
