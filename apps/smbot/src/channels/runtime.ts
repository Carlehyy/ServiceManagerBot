import { randomUUID, timingSafeEqual } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, lstatSync } from "node:fs"
import path from "node:path"
import type { AcpRegistry, ManagedAgent } from "../agent/acp/registry.js"
import type { HostPresence } from "../admin/digital-employee.js"
import { sessionPolicy } from "../agent/acp/presets.js"
import { AccountStorage } from "../config/account-storage.js"
import { McpRateLimiter } from "../push-mcp/rate-limit.js"
import { ChannelError, configure, digest, documentSchema, invalid, messageSchema, publicConfig, transport, type Channel, type Draft, type Kind } from "./catalog.js"
import type { OperationsHistory } from "../operations-history.js"
import { Dispatch } from "./dispatch.js"
import { WechatTokenExpired } from "./wechat.js"
import type { AdapterContext, IncomingMessage } from "./types.js"

type Active = {
  owner: number
  channel: Channel
  controller: AbortController
  state: Parameters<AdapterContext["status"]>[0]
  latest?: symbol
  last?: number
  outcome?: "processing" | "sent" | "failed" | "busy"
  duplicates: number
}

interface Options {
  registry: Pick<AcpRegistry, "open" | "catalog">
  presence(hosts: readonly ManagedAgent["host"][]): HostPresence
  stamp(owner: number): number | undefined
  history?: OperationsHistory
  adapter?: typeof transport
}
const unavailable = () => new ChannelError(409, "unavailable", "助手已停用、电脑离线或配置已变化，请刷新后重试")
const conflict = () => new ChannelError(409, "conflict", "通道已在其他页面修改，请关闭面板并刷新")
const unauthorized = () => new ChannelError(401, "unauthorized", "通道或密钥无效")
const wechatExpired = () => new ChannelError(409, "wechat_expired", "微信授权已过期，请重新扫码并保存")

export class Channels {
  private readonly storage: AccountStorage
  private readonly dispatch: Dispatch
  private readonly active = new Map<string, Active>()
  private readonly limiter = new McpRateLimiter(120, 60_000, Date.now, 4096)
  private readonly snapshots = new Map<number, { key: string; rows: Channel[] }>()
  private timer?: NodeJS.Timeout
  private closed = false

  constructor(private readonly directory: string, private readonly options: Options) {
    this.storage = new AccountStorage(directory, "channels")
    mkdirSync(path.dirname(directory), { recursive: true })
    this.dispatch = new Dispatch(path.join(path.dirname(directory), "smbot_channel_receipts.db"), options.registry)
  }

  // Begin consuming messages only after all listeners have bound successfully.
  start() {
    if (existsSync(this.directory)) {
      let files: string[]
      try { files = readdirSync(this.directory) } catch { return }
      for (const file of files) {
        if (!/^[1-9]\d*\.enc$/.test(file)) continue
        const owner = Number(file.split(".")[0])
        try {
          for (const channel of this.read(owner)) this.activate(owner, channel)
        } catch { /* an unreadable account stays disconnected */ }
      }
    }
    this.timer = setInterval(() => {
      for (const active of this.active.values()) {
        try { this.check(active) } catch { this.stop(active.channel.id) }
      }
    }, 30_000).unref()
  }

  private read(owner: number) {
    if (this.closed) throw unavailable()
    // Recheck both files at each authorization boundary without repeatedly decrypting unchanged documents.
    const key = [owner + ".enc", "master.key"].map(name => {
      const stat = lstatSync(path.join(this.directory, name), { bigint: true, throwIfNoEntry: false })
      return stat ? [stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join("/") : ""
    }).join("|")
    const cached = this.snapshots.get(owner)
    if (cached?.key === key) return cached.rows
    const raw = this.storage.read(owner)
    const rows = raw === undefined ? [] : documentSchema.parse(raw).channels
    this.snapshots.set(owner, { key, rows })
    return rows
  }

  private check({ owner, channel: c, controller }: Active) {
    if (controller.signal.aborted || this.options.stamp(owner) !== c.stamp ||
        !this.read(owner).some(row => row.enabled && row.id === c.id && row.revision === c.revision)) throw unavailable()
  }

  private stop(id: string) {
    this.active.get(id)?.controller.abort()
    this.active.delete(id)
  }

  private activate(owner: number, channel: Channel) {
    this.stop(channel.id)
    if (!channel.enabled || this.options.stamp(owner) !== channel.stamp) return
    const active: Active = { owner, channel, controller: new AbortController(), state: "connecting", duplicates: 0 }
    this.active.set(channel.id, active)
    if (channel.kind === "webhook") { active.state = "connected"; return }
    const { signal } = active.controller
    void (this.options.adapter ?? transport)(channel.kind).then(adapter => {
      if (signal.aborted) return
      adapter.start({
        config: channel.config, signal,
        status: state => { active.state = state },
        receive: message => this.receive(active, message),
      })
    }).catch(() => { active.state = "error" })
  }

  private agent(owner: number, id: string) {
    const agent = this.options.registry.catalog().agents.get(id)
    if (!agent || agent.ownerId !== owner || agent.host.ownerId !== owner || agent.offline) throw unavailable()
    return agent
  }

  observedChannels() {
    return [...this.active.values()].map(({ owner, channel }) => ({ ownerId: owner, id: channel.id }))
  }

  history(owner: number) {
    if (!this.options.history) throw new ChannelError(503, "unavailable", "通道历史暂不可用")
    return this.options.history.read("channels", this.read(owner).map(({ id }) => ({ ownerId: owner, id })))
  }

  view(owner: number) {
    const agents = [...this.options.registry.catalog().agents.values()].filter(a => a.ownerId === owner && a.host.ownerId === owner && !a.offline)
    const currentStamp = this.options.stamp(owner)
    const hosts = this.options.presence(agents.map(a => a.host))
    return {
      agents: agents.map(a => ({ id: a.id, name: a.name, hostId: a.host.id, cwd: a.profile.cwd, model: a.profile.model, online: hosts[a.host.id]?.state === "online" })),
      channels: this.read(owner).map(c => {
        const { stamp, ...row } = c
        const active = this.active.get(c.id)
        return {
          ...row, ...publicConfig(c),
          state: !c.enabled ? "disabled" : stamp !== currentStamp ? "expired" : active?.state ?? "error",
          last: active?.last, outcome: active?.outcome, duplicates: active?.duplicates ?? 0,
        }
      }),
    }
  }

  private current(owner: number, kind: Kind, revision: string | null) {
    const all = this.read(owner)
    const before = all.find(c => c.kind === kind)
    if ((before?.revision ?? null) !== revision) throw conflict()
    return { all, before }
  }

  private persist(owner: number, all: Channel[], before?: Channel, next?: Channel) {
    const channels = all.filter(c => c.kind !== before?.kind)
    if (next) channels.push(next)
    this.storage.write(owner, documentSchema.parse({ channels, version: 1 }))
    this.snapshots.delete(owner)
    if (before) this.stop(before.id)
    if (next) this.activate(owner, next)
  }

  save(owner: number, kind: Kind, draft: Draft, login?: Record<string, string>) {
    const { all, before } = this.current(owner, kind, draft.revision)
    const stamp = this.options.stamp(owner)
    if (stamp === undefined) throw unavailable()
    this.agent(owner, draft.agentId)
    const { config, token } = configure(kind, draft, before, login)
    if (before && before.stamp !== stamp && kind === "webhook" && !token) {
      throw new ChannelError(409, "rotate", "账号凭据已更改，请重新生成 Webhook 密钥")
    }
    const { enabled, agentId, model } = draft
    this.persist(owner, all, before, {
      id: before?.id ?? randomUUID(), kind, revision: randomUUID(), stamp, agentId, enabled, model, config,
    })
    return { ...this.view(owner), token }
  }

  change(owner: number, kind: Kind, revision: string, enabled?: boolean) {
    const { all, before } = this.current(owner, kind, revision)
    if (!before) throw conflict()
    if (enabled) {
      this.agent(owner, before.agentId)
      if (before.stamp !== this.options.stamp(owner)) throw new ChannelError(409, "expired", "账号凭据已更改，请重新配置通道")
    }
    this.persist(owner, all, before, enabled === undefined ? undefined : { ...before, enabled, revision: randomUUID() })
    return this.view(owner)
  }

  async probe(owner: number, kind: Kind, draft: Draft, login?: Record<string, string>) {
    const { before } = this.current(owner, kind, draft.revision)
    const { config } = configure(kind, draft, before, login)
    const agent = this.agent(owner, draft.agentId)
    if (this.options.presence([agent.host])[agent.host.id]?.state !== "online") throw unavailable()
    const stamp = this.options.stamp(owner)
    if (stamp === undefined) throw unavailable()
    const signal = AbortSignal.timeout(30_000)
    // getconfig supplies typing tickets, not a prerequisite for receiving texts.
    // A server-confirmed scan or the current reader already proves authentication.
    // Reuse a live Gateway login when scope or assistant settings alone change.
    const sameLogin = kind === "wechat" || (kind === "discord" && before?.config.secret === config.secret)
    const reader = sameLogin && before ? this.active.get(before.id) : undefined
    const scanned = kind === "wechat" && !!draft.loginId && !!login
    if (kind === "wechat" && !scanned && before) {
      if (before.stamp !== stamp || reader?.state === "expired") throw wechatExpired()
    }
    if (reader && !scanned) this.check(reader)
    if (kind !== "webhook" && !scanned && reader?.state !== "connected") {
      try { await (await (this.options.adapter ?? transport)(kind)).probe(config, signal) }
      catch (error) {
        if (kind === "wechat") {
          if (error instanceof WechatTokenExpired) throw wechatExpired()
          throw new ChannelError(502, "wechat_probe_failed", "微信未能确认当前授权，尚未测试助手。请稍后重试或重新扫码")
        }
        if (kind === "discord") throw new ChannelError(502, "discord_probe_failed", "Discord 登录失败，请核对 Bot Token 和服务器到 Discord 的网络连接")
        throw new ChannelError(502, "probe_failed", "连接失败，请检查网络、接入参数和应用权限")
      }
    }
    try {
      if (stamp !== this.options.stamp(owner) || this.agent(owner, draft.agentId).fingerprint !== agent.fingerprint) throw unavailable()
      const connection = this.options.registry.open(this.withModel(agent, draft.model), { probe: true })
      if (!connection) throw unavailable()
      try {
        await connection.initialize(signal)
        await connection.newSession(signal, sessionPolicy(agent.profile.preset)?.probe === "ephemeral")
      } finally { connection.close() }
    } catch { throw new ChannelError(502, "agent_failed", "助手握手失败，请检查电脑、目录和所选模型") }
    return { ok: true }
  }

  private withModel(agent: ManagedAgent, model?: string) {
    return model ? { ...agent, profile: { ...agent.profile, model } } : agent
  }

  private async receive(active: Active, message: IncomingMessage) {
    const { owner, channel: c, controller } = active
    const currentJob = Symbol()
    const history = this.options.history
    let finish: ReturnType<OperationsHistory["count"]>
    let started = 0
    let accepted = false
    try {
      if (this.limiter.hit(c.id)) throw new ChannelError(429, "busy", "消息过于频繁")
      this.check(active)
      const agent = this.agent(owner, c.agentId)
      const authorize = () => {
        this.check(active)
        const current = this.agent(owner, c.agentId)
        if (agent.fingerprint !== current.fingerprint ||
            this.options.presence([current.host])[current.host.id]?.state !== "online") throw unavailable()
      }
      await this.dispatch.submit({
        owner, channel: c.id, revision: c.revision, signal: controller.signal,
        agent: this.withModel(agent, c.model), authorize,
        accepted: () => {
          accepted = true
          started = performance.now()
          finish = history?.count(owner, c.id, "accepted")
          active.latest = currentJob
          active.last = Date.now()
          active.outcome = "processing"
        },
      }, message)
      finish?.("sent", performance.now() - started)
      if (active.latest === currentJob) active.outcome = "sent"
    } catch (err) {
      if (err instanceof ChannelError && err.code === "duplicate" && !accepted) {
        active.duplicates++
        history?.count(owner, c.id, "duplicates")
        throw err
      }
      if (accepted) finish?.("failed", performance.now() - started)
      else if (!controller.signal.aborted && err instanceof ChannelError && err.status !== 400) {
        history?.count(owner, c.id, err.status === 429 ? "busy" : "rejected")
      }
      if (!accepted || active.latest === currentJob) {
        if (!accepted) {
          active.latest = currentJob
          active.last = Date.now()
        }
        active.outcome = err instanceof ChannelError && err.status === 429 ? "busy" : "failed"
      }
      throw err
    }
  }

  async webhook(id: string, token: string, body: unknown) {
    const active = this.active.get(id)
    if (!active || active.channel.kind !== "webhook" ||
        !timingSafeEqual(Buffer.from(active.channel.config.hash!), Buffer.from(digest(token)))) throw unauthorized()
    try { this.check(active) } catch { throw unauthorized() }
    const parsed = hookSchema.safeParse(body)
    if (!parsed.success) invalid()
    let text = ""
    const msg = parsed.data
    await this.receive(active, { ...msg, chat: msg.chat ?? msg.sender, reply: async answer => { text = answer } })
    return { id: msg.id, text }
  }

  close() {
    this.closed = true
    clearInterval(this.timer)
    for (const id of this.active.keys()) this.stop(id)
    this.dispatch.close()
  }
}

const hookSchema = messageSchema.partial({ chat: true })
