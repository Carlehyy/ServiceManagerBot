import { setTimeout as wait } from "node:timers/promises"
import { z } from "zod"
import { connectDiscord, snowflake, type Session } from "./discord-gateway.js"
import type { AdapterContext } from "./types.js"

const message = z.object({
  id: snowflake, channel_id: snowflake, guild_id: snowflake.optional(),
  type: z.union([z.literal(0), z.literal(19)]), // Default or reply
  author: z.object({ id: snowflake, bot: z.literal(false).optional(), system: z.literal(false).optional() }),
  webhook_id: z.never().optional(),
  mentions: z.array(z.object({ id: snowflake })),
  content: z.string().max(65536),
  timestamp: z.string().refine(t => Math.abs(Date.now() - Date.parse(t)) <= 300_000),
})
const thread = z.object({
  id: snowflake, guild_id: snowflake, parent_id: snowflake,
  type: z.union([z.literal(10), z.literal(11), z.literal(12)]),
})

async function request(secret: string, path: string, signal: AbortSignal, body?: object) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    const response = await fetch("https://discord.com/api/v10/channels/" + path, {
      method: body ? "POST" : "GET", redirect: "error",
      headers: { "User-Agent": "DiscordBot (https://github.com/Carlehyy/ServiceManagerBot, 1.0)", Authorization: "Bot " + secret, "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    })
    if (response.ok && !body) return response.json() as Promise<unknown>
    await response.body?.cancel()
    if (response.ok) return
    const seconds = Number(response.headers.get("Retry-After"))
    if (response.status !== 429 || path.endsWith("/typing") || attempt >= 2 || !(seconds > 0 && seconds <= 30)) throw new Error("Discord API failed")
    await wait(Math.ceil(seconds * 1000), undefined, { signal })
  }
}

// Split by UTF-16 units conservatively, preferring line breaks and preserving surrogate pairs.
function* chunks(text: string) {
  while (text.length > 2000) {
    let end = text.lastIndexOf("\n", 1999) + 1
    if (end < 1000) end = /[\uD800-\uDBFF]/.test(text[1999]!) ? 1999 : 2000
    yield text.slice(0, end)
    text = text.slice(end)
  }
  yield text
}

function receiver({ config, receive, signal }: AdapterContext) {
  const secret = config.secret!
  const channels = new Set(config.channelIds?.split(","))
  const users = new Set(config.userIds?.split(","))
  // Coalesce lookups and bound both untrusted thread IDs and in-flight REST requests.
  const parents = new Map<string, Promise<boolean>>()
  let pending = 0
  function allowed(chat: string, guild: string) {
    if (config.allowAllChannels === "true" || channels.has(chat)) return true
    if (!channels.size) return false
    const key = guild + "/" + chat
    const known = parents.get(key)
    if (known) return known
    if (pending >= 8) return false
    pending++
    const lookup = request(secret, chat, signal).then(data => {
      const info = thread.safeParse(data)
      return info.success && info.data.guild_id === guild && info.data.id === chat && channels.has(info.data.parent_id)
    }).catch(() => { parents.delete(key); return false }).finally(() => { pending-- })
    if (parents.size >= 256) parents.delete(parents.keys().next().value!)
    parents.set(key, lookup)
    return lookup
  }
  return async (bot: string, data: unknown) => {
    const parsed = message.safeParse(data)
    if (!parsed.success || signal.aborted) return
    const { id, author, guild_id: guild, channel_id: chat, mentions, content } = parsed.data
    if (author.id === bot) return
    const ping = new RegExp("<@!?" + bot + ">", "g")
    if (guild) {
      if (!mentions.some(m => m.id === bot) || !ping.test(content)) return
      if (!(await allowed(chat, guild))) return
    } else if (!users.has(author.id)) return
    const text = content.replace(ping, "").trim()
    if (!text || signal.aborted) return
    // Fast replies, rejected jobs and duplicates finish before the typing indicator.
    const typing = setTimeout(() => {
      void request(secret, chat + "/typing", signal, {}).catch(() => {})
    }, 1500)
    await receive({
      id, sender: author.id, chat, text,
      async reply(answer, deadline) {
        const until = deadline ? AbortSignal.any([signal, deadline]) : signal
        for (const part of chunks(answer)) {
          if (!part.trim()) continue
          await request(secret, chat + "/messages", until, {
            content: part, allowed_mentions: { parse: [], replied_user: false },
            message_reference: { message_id: id, fail_if_not_exists: false },
          })
        }
      },
    }).finally(() => clearTimeout(typing))
  }
}

export async function probeDiscord(config: Record<string, string>, signal: AbortSignal) {
  await connectDiscord(config.secret!, signal, {})
}

async function supervise(ctx: AdapterContext) {
  const { signal, config, status } = ctx
  const receive = receiver(ctx)
  let session: Session = {}
  let backoff = 5000
  while (!signal.aborted) {
    status("connecting")
    const started = Date.now()
    const code = await connectDiscord(config.secret!, signal, session, {
      connected: () => status("connected"),
      message: (bot, data) => { void receive(bot, data).catch(() => {}) },
    }).catch(() => 1006)
    if (signal.aborted) return
    if (code === 4004) return status("expired")
    status("error")
    if (code >= 4010 && code <= 4014) return
    if ([4003, 4005, 4007, 4009].includes(code)) session = {}
    if (Date.now() - started >= 60_000) backoff = 5000
    await wait(backoff + Math.random() * 1000, undefined, { signal, ref: false }).catch(() => {})
    backoff = Math.min(60_000, backoff * 2)
  }
}

export function startDiscord(ctx: AdapterContext) {
  void supervise(ctx)
}
