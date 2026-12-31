import { randomBytes, timingSafeEqual } from "node:crypto"
import { lookup } from "node:dns/promises"
import { existsSync } from "node:fs"
import { request, type RequestListener } from "node:http"
import { isIPv4 } from "node:net"
import { networkInterfaces } from "node:os"
import { z } from "zod"
import { generationModels, type GenerationRouter } from "../knowledge/generation.js"
import { groupInstruction, groupRequest } from "./synthesis.js"
import { semanticRequest } from "./semantic.js"
import { AnalysisError, semanticInstruction, signalInstruction } from "./diagnosis.js"
import { signalRequest, type PlatformModels } from "./models.js"
import { hash } from "./sources.js"

// Compose service aliases only. Pin each connection to its resolved private
// IPv4. Do not accept forwarded addresses or configurable hosts or paths.
const service = "knowledge-generation"
const host = service + ":8186"
const catalog = "/internal/operations/models"
const analysis = "/internal/operations/analyze"
const model = z.enum(generationModels)
async function address(name: string) {
  const records = [...new Set((await lookup(name, { family: 4, all: true })).map((r) => r.address))]
  const ip = records[0]
  if (
    records.length !== 1 ||
    !ip ||
    !isIPv4(ip) ||
    !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip)
  )
    throw Error()
  return ip
}
async function bounded(stream: AsyncIterable<Uint8Array>, limit: number) {
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of stream) {
    if ((size += part.byteLength) > limit) throw Error()
    parts.push(part)
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8"))
}

const input = z.strictObject({ model, data: z.union([signalRequest, semanticRequest, groupRequest]) })
const output = z.object({
  model,
  choices: z.array(z.object({ message: z.object({ content: z.string().max(65536) }) })).length(1),
})
// A separate, process-local capability for this constrained operation only.
// The existing WeKnora bearer and generic chat endpoint are never shared.
export function withOperations(
  upstream: RequestListener,
  router: GenerationRouter,
  peer = () => address("smbot"),
): RequestListener {
  const session = randomBytes(32).toString("hex")
  const expected = Buffer.from("Bearer " + session)
  let busy = false
  return async (req, res) => {
    if (req.url !== catalog && req.url !== analysis) return upstream(req, res)
    const reply = (status: number, body: object = {}) => {
      if (!res.destroyed)
        res
          .writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          .end(JSON.stringify(body))
    }
    const remote = req.socket.remoteAddress
    if (
      req.method !== "POST" ||
      req.headers.host !== host ||
      req.headers["x-smbot-client"] !== "operations-v1" ||
      req.headers.origin ||
      req.headers.forwarded ||
      req.headers["x-forwarded-for"] ||
      !remote ||
      remote !== (await peer().catch(() => undefined))
    )
      return reply(403)
    if (req.url === catalog) {
      res.setHeader("x-smbot-operations-session", session)
      return reply(200, { models: generationModels })
    }
    const auth = Buffer.from(req.headers.authorization ?? "")
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return reply(401)
    if (req.headers["content-type"] !== "application/json") return reply(415)
    if (busy) return reply(429)
    const cancel = new AbortController()
    res.once("close", () => cancel.abort())
    busy = true
    try {
      const parsed = input.safeParse(await bounded(req, 65536).catch(() => null))
      if (!parsed.success) return reply(400)
      const { model: chosen, data } = parsed.data
      const result = await router.generate(
        {
          messages: [
            {
              role: "system",
              content:
                "kind" in data
                  ? data.kind === "group"
                    ? groupInstruction(data)
                    : semanticInstruction(data.material)
                  : signalInstruction,
            },
            { role: "user", content: JSON.stringify(data) },
          ],
          max_tokens: "kind" in data ? 12288 : 8192,
          ...(chosen.startsWith("glm-") ? { response_format: { type: "json_object" } } : {}),
        },
        AbortSignal.any([cancel.signal, AbortSignal.timeout("kind" in data ? 135000 : 58000)]),
        chosen,
      )
      const response = output.safeParse(result.body)
      if (!response.success || response.data.model !== chosen)
        return reply([429, 502, 504].includes(result.status) ? result.status : 503)
      reply(200, { text: response.data.choices[0]!.message.content })
    } catch (error) {
      reply(error instanceof Error && error.name === "TimeoutError" ? 504 : 503)
    } finally {
      busy = false
    }
  }
}

type Connection = { ip: string; port: number }
async function connect(): Promise<Connection> {
  const local = await address("smbot")
  if (
    !Object.values(networkInterfaces()).some((items) =>
      items?.some((i) => i.address === local && !i.internal),
    )
  )
    throw Error()
  return { ip: await address(service), port: 8186 }
}
function send(to: Connection, signal: AbortSignal, session?: string, body?: string) {
  return new Promise<{ raw: unknown; session?: string }>((resolve, reject) => {
    const req = request(
      {
        host: to.ip,
        port: to.port,
        path: session ? analysis : catalog,
        method: "POST",
        agent: false,
        signal,
        headers: {
          host,
          "x-smbot-client": "operations-v1",
          "content-type": "application/json",
          ...(session ? { authorization: "Bearer " + session } : {}),
        },
      },
      async (res) => {
        if (res.statusCode !== 200) {
          res.destroy()
          if (res.statusCode === 504) return reject(new AnalysisError("模型响应超时，请稍后重试"))
          if (res.statusCode === 502) return reject(new AnalysisError("模型输出不完整，未通过格式校验"))
          return reject(
            res.statusCode === 429 ? new AnalysisError("所选模型正在限流或额度不足，请稍后重试") : Error(),
          )
        }
        try {
          const raw: unknown = await bounded(res, session ? 131072 : 1024)
          const received = res.headers["x-smbot-operations-session"]
          resolve({ raw, session: typeof received === "string" ? received : undefined })
        } catch {
          reject(Error())
        }
      },
    )
    req.on("error", reject)
    req.end(body)
  })
}
export function cloudDirectory(): PlatformModels | undefined {
  if (
    process.platform !== "linux" ||
    !existsSync("/.dockerenv") ||
    !existsSync("/run/secrets/admin-password")
  )
    return
  return new CloudDirectory()
}

export class CloudDirectory implements PlatformModels {
  private entries: ReturnType<PlatformModels["analysisModels"]> = []
  private session?: string
  private revision = 0
  constructor(private readonly target = connect) {}
  analysisModels() {
    return this.entries
  }
  async refresh() {
    try {
      const signal = AbortSignal.timeout(3000)
      const to = await this.target()
      const { raw, session } = await send(to, signal)
      if (!session || !/^[0-9a-f]{64}$/.test(session)) throw Error()
      if (session !== this.session) this.revision++
      this.session = session
      const { models } = z.strictObject({ models: z.array(model).max(generationModels.length) }).parse(raw)
      this.entries = Array.from(new Set(models), (name) => ({
        id: hash(["generation", name]),
        name,
        label: "平台生成服务 · " + name,
        revision: this.revision,
        infer: async (_system: string, data: string, signal: AbortSignal) => {
          if (this.session !== session) throw Error()
          const next = await this.target()
          if (next.ip !== to.ip || next.port !== to.port) throw Error()
          const payload = JSON.stringify(input.parse({ model: name, data: JSON.parse(data) }))
          const { raw } = await send(next, signal, session, payload)
          return z.strictObject({ text: z.string().min(1).max(65536) }).parse(raw).text
        },
      }))
    } catch {
      this.session = undefined
      this.entries = []
    }
  }
}
