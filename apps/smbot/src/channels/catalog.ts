import { createHash, randomBytes } from "node:crypto"
import { z } from "zod"
import { ACP_MODEL_ID } from "../agent/acp/launch.js"
import { ACP_AGENT_ID } from "../agent/acp/registry.js"
import { validMqtt } from "./mqtt.js"
import { validWechat } from "./wechat.js"
import type { AdapterContext } from "./types.js"

export const kindSchema = z.enum(["wechat", "feishu", "dingtalk", "mqtt", "webhook", "discord"])
export type Kind = z.infer<typeof kindSchema>
export class ChannelError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}
export function invalid(): never { throw new ChannelError(400, "invalid_config", "请核对接入参数、凭据和助手设置") }
export function digest(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}

const identifier = z.string().trim().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/)
const secret = z.string().min(1).max(4096).regex(/^[^\x00-\x1f\x7f]+$/)
// Keep snowflakes as decimal strings, including across browser round trips.
const discordIds = z.string().max(4096).transform(raw => [...new Set(raw.split(/[,，\s]+/).filter(Boolean))])
  .pipe(z.array(z.string().regex(/^[1-9]\d{14,19}$/).refine(id => id.length < 20 || id <= "18446744073709551615")).min(1))
  .transform(ids => ids.join(","))
const schemas = {
  discord: z.strictObject({
    secret: z.string().trim().regex(/^[A-Za-z0-9_.-]{20,256}$/),
    allowAllChannels: z.enum(["true", "false"]),
    channelIds: discordIds.optional(), userIds: discordIds.optional(),
  }),
  wechat: z.strictObject({ appId: identifier, secret, baseUrl: identifier, userId: identifier.optional() }),
  feishu: z.strictObject({ appId: z.string().regex(/^cli_[a-fA-F0-9]{16}$/), secret }),
  dingtalk: z.strictObject({ appId: z.string().regex(/^[\w.-]{3,128}$/), secret }),
  mqtt: z.strictObject({ broker: identifier, username: identifier.optional(), secret: secret.optional(), subscribeTopic: identifier, publishTopic: identifier }),
  webhook: z.strictObject({ hash: z.string().regex(/^[a-f0-9]{64}$/) }),
}
const binding = {
  agentId: z.string().regex(ACP_AGENT_ID),
  model: z.string().regex(ACP_MODEL_ID).optional(),
  enabled: z.boolean(),
}
const revision = z.uuid().nullable()
export const draftSchema = z.strictObject({
  ...binding, revision, config: z.record(z.string().max(64), z.string().max(4096)),
  loginId: z.uuid().optional(), rotate: z.boolean().optional(),
})
export type Draft = z.infer<typeof draftSchema>
export const messageSchema = z.strictObject({
  id: identifier, sender: identifier, chat: identifier, text: z.string().trim().min(1).max(65536).refine(t => Buffer.byteLength(t) <= 65536),
})
export const documentSchema = z.strictObject({
  version: z.literal(1),
  channels: z.array(z.strictObject({
    ...binding, kind: kindSchema, revision: z.uuid(), id: z.uuid(), stamp: z.int().nonnegative(),
    config: z.record(z.string(), z.string()),
  })).max(kindSchema.options.length),
}).refine(({ channels }) => new Set(channels.map(c => c.kind)).size === channels.length &&
  channels.every(c => schemas[c.kind].safeParse(c.config).success))
export type Channel = z.infer<typeof documentSchema>["channels"][number]

export function configure(kind: Kind, draft: Draft, before?: Channel, login?: Record<string, string>) {
  const c = { ...draft.config }
  const old = before?.config
  if (kind !== "wechat" && draft.loginId || kind !== "webhook" && draft.rotate) invalid()
  if (kind === "webhook") {
    if (Object.keys(c).length) invalid()
    const token = !old || draft.rotate ? "ch_" + randomBytes(32).toString("base64url") : undefined
    return { config: { hash: token ? digest(token) : old!.hash! } as Record<string, string>, token }
  }
  if (kind === "wechat") {
    if (Object.keys(c).length || (draft.loginId && !login)) invalid()
    Object.assign(c, login ?? old)
  } else if (!c.secret && old?.secret) {
    if (kind === "mqtt" ? c.broker !== old.broker || c.username !== old.username : c.appId !== old.appId) {
      throw new ChannelError(400, "credential_required", "接入身份已变更，请重新填写凭据")
    }
    c.secret = old.secret
  }
  if (kind === "discord" && c.allowAllChannels === undefined) c.allowAllChannels = old?.allowAllChannels ?? "true"
  const parsed = schemas[kind].safeParse(c)
  if (!parsed.success && kind === "discord") {
    throw new ChannelError(400, "invalid_discord", "请核对 Bot Token 和完整的 Discord 数字 ID，多个 ID 用逗号或换行分隔")
  }
  if (!parsed.success) invalid()
  const config: Record<string, string> = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined))
  if (kind === "mqtt" && !validMqtt(config) || kind === "wechat" && !validWechat(config)) invalid()
  return { config, token: undefined }
}

export function publicConfig(channel: Channel) {
  const { secret, hash, userId, baseUrl, ...config } = channel.config
  return { config, hasSecret: !!secret || !!hash }
}

// SDKs are loaded only for configured transports.
export interface Transport {
  start(ctx: AdapterContext): void
  probe(config: Record<string, string>, signal: AbortSignal): Promise<void>
}
export async function transport(kind: Exclude<Kind, "webhook">): Promise<Transport> {
  switch (kind) {
    case "discord": {
      const m = await import("./discord.js")
      return { start: m.startDiscord, probe: m.probeDiscord }
    }
    case "wechat": {
      const m = await import("./wechat.js")
      return { start: m.startWechat, probe: m.probeWechat }
    }
    case "mqtt": {
      const m = await import("./mqtt.js")
      return { start: m.startMqtt, probe: m.probeMqtt }
    }
    case "feishu": {
      const m = await import("./im.js")
      return { start: m.startFeishu, probe: m.probeFeishu }
    }
    case "dingtalk": {
      const m = await import("./im.js")
      return { start: m.startDingtalk, probe: m.probeDingtalk }
    }
  }
}
