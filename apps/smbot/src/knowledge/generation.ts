// Private, non-streaming adapter for WeKnora jobs and constrained platform diagnostics.
// No document mutation, provider discovery, or user-supplied endpoints.
import { timingSafeEqual } from "node:crypto"
import type { RequestListener } from "node:http"
import { setTimeout as sleep } from "node:timers/promises"

const providers = {
  minimax: "https://api.minimaxi.com/v1/chat/completions",
  zhipu: "https://open.bigmodel.cn/api/coding/paas/v4/chat/completions",
}
const routes = [
  { provider: "minimax", model: "MiniMax-M4" },
  { provider: "zhipu", model: "glm-5.3-flash" },
  { provider: "zhipu", model: "glm-5.4" },
] as const
type Route = typeof routes[number]
export const generationModels = routes.map(r => r.model)
type Input = { messages: unknown[]; temperature?: number; response_format?: unknown; max_tokens?: number; max_completion_tokens?: number }
type Event = { model: string; attempt: number; status: number; result: string; elapsedMs: number; cooldownMs?: number }
export interface GenerationOptions {
  minimax: string
  zhipu: string
  now?: () => number
  send?: (url: string, init: RequestInit) => Promise<Response>
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
  log?: (event: Event) => void
}
type Result = { status: number; body: object; retry?: number }
function failure(status: number, retry?: number): Result {
  return { status, retry, body: { error: { type: status === 429 ? "rate_limit" : "generation_error",
    message: status === 429 ? "Generation rate limit" : "Generation request unavailable" } } }
}

function retryDelay(value: string | null, now: number) {
  if (!value) return 0
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now
  return Number.isFinite(ms) ? Math.min(86400_000, Math.max(0, ms)) : 0
}
async function readResponse(response: Response) {
  if (!response.body) return
  const reader = response.body.getReader()
  const buffers: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > 4 * 1024 * 1024) { await reader.cancel(); return }
      buffers.push(value)
    }
    return JSON.parse(Buffer.concat(buffers).toString("utf8"))
  } catch { return }
}

// The built-in WeKnora document profile is JSON. Wiki Markdown and custom
// summary templates must keep their native output formats.
function documentProfile(input: Input) {
  const first = input.messages[0] as { role?: string; content?: unknown } | undefined
  if (first?.role !== "system" || typeof first.content !== "string") return false
  const text = first.content
  return ["Return strict JSON", '"summary"', '"topics"', '"typical_question"'].every(key => text.includes(key))
}
function usableSummary(text: string) {
  try {
    const value = JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\x60{3}$/, ""))
    return typeof value?.summary === "string" && !!value.summary.trim()
  } catch { return false }
}

async function call(route: Route, input: Input, opts: GenerationOptions, signal: AbortSignal, diagnostic = false) {
  const profile = documentProfile(input)
  const requested = input.max_tokens ?? input.max_completion_tokens
  const glm = route.provider === "zhipu"
  // GLM's thinking tokens share the output budget with the final text.
  const max_tokens = Math.min(32768, Math.max(glm ? 8192 : 1, requested ?? 8192))
  const response = await (opts.send ?? fetch)(providers[route.provider], {
    method: "POST", redirect: "error", signal,
    headers: { "content-type": "application/json", authorization: "Bearer " + opts[route.provider] },
    body: JSON.stringify({ model: route.model, messages: input.messages, stream: false,
      ...(diagnostic && glm ? { thinking: { type: "enabled" }, reasoning_effort:"low" } : {}),
      response_format: profile && glm ? { type: "json_object" } : input.response_format, temperature: input.temperature, max_tokens }),
  })
  const data = await readResponse(response)
  const status = response.status
  const retry = response.headers.get("retry-after")
  const code = String(data?.error?.code ?? data?.base_resp?.status_code ?? "")
  const reason = String(data?.error?.message ?? data?.base_resp?.status_msg ?? "").slice(0, 1024)
  const choice = data?.choices?.[0]
  if (choice?.finish_reason === "content_filter" || code === "1301" || status === 403 || status === 451)
    return { status: response.ok ? 403 : status, kind: "blocked" as const }
  if (status === 402 || code === "1113" || code === "2056" || /[(]2056[)]|insufficient_quota|用量上限|余额不足/i.test(reason))
    return { status: 429, kind: "quota" as const, retry }
  if (status === 429 || code === "1302" || code === "2062") return { status: 429, kind: "rate" as const, retry }
  if (status === 401) return { status, kind: "auth" as const }
  if (status === 408 || status >= 500) return { status, kind: "transient" as const, retry }
  if (!response.ok) return { status, kind: "blocked" as const }
  const content = choice?.message?.content
  if (choice?.finish_reason !== "stop" || typeof content !== "string" || !content.trim() || data.error)
    return { status: 502, kind: "incomplete" as const }
  if (profile && !usableSummary(content)) return { status: 502, kind: "invalid_summary" as const }
  const usage = data.usage
  return { status: 200, kind: "ok" as const, body: {
    object: "chat.completion", model: route.model,
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
    usage: usage && Object.fromEntries(["prompt_tokens", "completion_tokens", "total_tokens"]
      .filter(k => Number.isSafeInteger(usage[k]) && usage[k] >= 0).map(k => [k, usage[k]])),
  } }
}

export class GenerationRouter {
  private readonly cooldown = new Map<string, number>()
  private readonly limited = new Set<string>()
  private readonly probing = new Set<string>()
  private readonly now: () => number
  constructor(private readonly options: GenerationOptions) {
    this.now = options.now ?? Date.now
  }
  private until(r: Route) { return Math.max(this.cooldown.get(r.provider) ?? 0, this.cooldown.get(r.model) ?? 0) }
  private pause(key: string, ms: number, restricted: boolean) {
    const until = this.now() + ms
    if ((this.cooldown.get(key) ?? 0) > until) return
    this.cooldown.set(key, until)
    if (restricted) this.limited.add(key)
    else this.limited.delete(key)
  }
  // WeKnora can fan out dozens of Wiki calls from a single task. Share two
  // execution slots across libraries and bound the number of queued callers.
  private active = 0
  private readonly queue = new Set<() => void>()
  async generate(input: Input, signal: AbortSignal, selected?: Route["model"]): Promise<Result> {
    signal.throwIfAborted()
    if (this.active >= 2) {
      if (this.queue.size >= 18) return failure(429, 5)
      await new Promise<void>((resolve, reject) => {
        const enter = () => {
          this.queue.delete(enter)
          signal.removeEventListener("abort", abort)
          resolve()
        }
        const abort = () => {
          this.queue.delete(enter)
          reject(signal.reason)
        }
        this.queue.add(enter)
        signal.addEventListener("abort", abort, { once: true })
      })
    } else this.active++
    try {
      return await this.dispatch(input, signal, 0, selected)
    } finally {
      const next = this.queue.values().next().value
      if (next) next()
      else this.active--
    }
  }

  private async dispatch(input: Input, signal: AbortSignal, used: number, selected?: Route["model"]): Promise<Result> {
    let attempt = used
    let retried = used > 0
    // A diagnostic must be attributable to exactly the selected model. Share
    // the service capacity and cooldowns, but never fail over or replay it.
    for (const route of routes) {
      if (selected && route.model !== selected) continue
      if (attempt >= 4) break
      signal.throwIfAborted()
      const until = this.until(route)
      if (until > this.now() || this.probing.has(route.provider)) continue
      // One probe after a cooldown. Other jobs proceed to an available route.
      if (until) this.probing.add(route.provider)
      try {
        for (;;) {
          signal.throwIfAborted()
          if (this.until(route) > this.now()) break
          const start = this.now()
          attempt++
          const deadline = AbortSignal.timeout(selected ? 125_000 : 80_000)
          const result = await call(route, input, this.options, AbortSignal.any([signal, deadline]), !!selected)
            .catch(() => ({ kind: "transient" as const, status: 503, retry: null }))
          signal.throwIfAborted()
          const event: Event = { model: route.model, attempt, status: result.status, result: result.kind, elapsedMs: this.now() - start }
          if (result.kind === "ok") {
            // A concurrent 429 must not be cleared by a late successful response.
            for (const key of [route.model, route.provider]) if ((this.cooldown.get(key) ?? 0) <= start) this.cooldown.delete(key)
            this.options.log?.(event)
            return { status: 200, body: result.body }
          }
          if (selected && (deadline.aborted || result.kind === "incomplete")) {
            this.options.log?.(event)
            return failure(deadline.aborted ? 504 : 502)
          }
          if (result.kind === "blocked") {
            this.options.log?.(event)
            return failure(result.status)
          }
          const delay = "retry" in result ? retryDelay(result.retry ?? null, this.now()) : 0
          if (!selected && result.kind === "transient" && !retried && !delay && this.now() - start < 10_000) {
            retried = true
            this.options.log?.(event)
            const backoff = 400 + Math.floor(Math.random() * 400)
            if (this.options.wait) await this.options.wait(backoff, signal)
            else await sleep(backoff, undefined, { signal })
            continue
          }
          const shared = result.kind === "quota" || result.kind === "auth"
          const interval = result.kind === "quota" ? 1800_000 : result.kind === "auth" ? 600_000
            : result.kind === "rate" ? 60_000 : 15_000
          const cooldownMs = Math.max(interval, delay)
          this.pause(shared ? route.provider : route.model, cooldownMs, result.status === 429)
          this.options.log?.({ ...event, cooldownMs })
          break
        }
      } finally { if (until) this.probing.delete(route.provider) }
    }
    if (selected) return failure(this.limited.has(selected) || routes.some(r => r.model === selected && this.limited.has(r.provider)) ? 429 : 503)
    const earliest = Math.min(...routes.map(r => this.until(r)))
    const limited = routes.every(r => [r.provider, r.model].some(k =>
      this.limited.has(k) && (this.cooldown.get(k) ?? 0) > this.now()))
    // Wait at most once when every provider is cooling and one can recover
    // soon. Never hold the queue through a subscription quota reset.
    const ms = earliest - this.now()
    if (limited && used === 0 && attempt < 4 && ms > 0 && ms <= 60_000) {
      if (this.options.wait) await this.options.wait(ms, signal)
      else await sleep(ms, undefined, { signal })
      return this.dispatch(input, signal, Math.max(1, attempt))
    }
    return failure(limited ? 429 : 503, Math.max(1, Math.ceil((earliest - this.now()) / 1000)))
  }
}

function validInput(input: unknown): input is Input {
  if (!input || typeof input !== "object") return false
  const data = input as Record<string, unknown>
  return data.model === "knowledge-generation" && (data.stream === false || data.stream === undefined)
    && Array.isArray(data.messages) && data.messages.length > 0 && data.messages.length <= 512
    && data.messages.every(m => m && ["system", "user", "assistant"].includes(m.role)
      && (typeof m.content === "string" || Array.isArray(m.content)))
    && [data.max_tokens, data.max_completion_tokens].every(v => v == null || (Number.isSafeInteger(v) && Number(v) > 0))
    && (data.temperature == null || typeof data.temperature === "number")
}

export function generationHandler(router: GenerationRouter, secret: string): RequestListener {
  if (!secret.trim()) throw Error("Missing generation service credential")
  const expected = Buffer.from("Bearer " + secret)
  let active = 0
  let buffered = 0
  return async (req, res) => {
    const reply = ({ status, retry, body }: Result) => {
      if (res.destroyed) return
      if (retry) res.setHeader("retry-after", retry)
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
      res.end(JSON.stringify(body))
    }
    if (req.method === "GET" && req.url === "/health") return reply({ status: 200, body: { ok: true } })
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") return reply(failure(404))
    const auth = Buffer.from(req.headers.authorization ?? "")
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return reply(failure(401))
    if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) return reply(failure(415))
    if (active >= 20) return reply(failure(429, 3))
    const cancel = new AbortController()
    res.once("close", () => cancel.abort())
    active++
    let size = 0
    try {
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        buffered += chunk.length
        size += chunk.length
        if (size > 12 * 1024 * 1024) return reply(failure(413))
        if (buffered > 20 * 1024 * 1024) return reply(failure(429, 5))
        chunks.push(chunk)
      }
      const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      if (!validInput(data)) return reply(failure(400))
      reply(await router.generate(data, AbortSignal.any([cancel.signal, AbortSignal.timeout(240_000)])))
    } catch (error) {
      reply(failure(error instanceof SyntaxError ? 400 : 503))
    } finally { active--; buffered -= size }
  }
}
