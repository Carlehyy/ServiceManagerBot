import dns from "node:dns"
import https from "node:https"
import { supportedEndpoint, publicAddress } from "./endpoint.js"
import type { LookupFunction } from "node:net"
import { z } from "zod"
import { runWorker, WorkerReplyError, OutputLimit } from "../personal-assistant/process.js"
import { TurnError } from "../personal-assistant/registry.js"
import { modelSpec, validateThinkingBudget } from "../personal-assistant/model-spec.js"
import type { Model } from "./contract.js"
import { streamEnd } from "./stream-end.js"

interface ProbeInput extends Pick<Model, "reasoning" | "contextWindow" | "maxTokens"> {
  kind: string
  protocol: string
  endpoint: string
  apiMode?: "chat" | "responses"
  model: string
  apiKey: string
}

const MAX_BYTES = 1024 * 1024
// SSE repeats JSON framing for every delta. Keep probes and titles on the smaller limit.
const MAX_STREAM_BYTES = 16 * 1024 * 1024
class ProbeError extends Error {}
const addressError = () => new ProbeError("仅支持使用默认端口的公网 IPv4 HTTPS 服务")
const safeMessage = (error: unknown) =>
  error instanceof ProbeError ? error.message : "连接失败，请检查地址、网络和服务状态"

// 校验与连接使用同一次 DNS 解析。保留域名用于 TLS 校验，禁止连接池和跳转。
const publicLookup: LookupFunction = (hostname, _options, callback) => {
  dns.lookup(hostname, { family: 4, all: true }, (error, addresses) => {
    if (error) return callback(error, "")
    if (!addresses.length || !addresses.every((item) => publicAddress(item.address)))
      return callback(addressError(), "")
    callback(null, addresses[0]!.address, 4)
  })
}

function request(input: ProbeInput, suffix: string, payload?: object, stream?: { signal: AbortSignal; observe?: (chunk: Buffer) => void; probe?: boolean }): Promise<unknown> {
  const { endpoint, protocol, kind, apiKey } = input
  const anthropic = protocol === "anthropic"
  if (
    !(["openai", "ollama"].includes(protocol) && ["chat", "embedding"].includes(kind)) &&
    !(anthropic && kind === "chat" && payload)
  )
    throw new ProbeError("此协议暂不支持该操作")
  if (!supportedEndpoint(endpoint)) throw addressError()
  const url = new URL(endpoint)
  url.pathname = url.pathname.replace(/\/+$/, "") + suffix
  const headers: Record<string, string> = { accept: stream ? "text/event-stream" : "application/json" }
  if (anthropic) {
    headers["anthropic-version"] = "2023-06-01"
    headers["x-api-key"] = apiKey
  } else if (apiKey) headers.authorization = "Bearer " + apiKey
  const body = payload && JSON.stringify(payload)
  if (body) {
    headers["content-type"] = "application/json"
    headers["content-length"] = String(Buffer.byteLength(body))
  }

  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: body ? "POST" : "GET",
        headers,
        agent: false,
        lookup: publicLookup,
        family: 4,
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
        signal: stream?.signal ?? AbortSignal.timeout(15_000),
      },
      async (response) => {
        try {
          const status = response.statusCode ?? 0
          // The assistant uses only the HTTP status for failover. Never forward
          // the upstream error body, headers or credentials to its worker.
          if (stream && !stream.probe && status >= 400 && status <= 599) return resolve(new Response(null, { status }))
          if (status === 401 || status === 403) throw new ProbeError("认证失败，请检查密钥和权限")
          if (status === 429) throw new ProbeError("请求受限，请检查配额或稍后重试")
          if (status !== 200) throw new ProbeError("服务未接受请求，请检查地址、协议和模型")
          let bytes = 0
          const chunks: Buffer[] = []
          const finished = stream && streamEnd(input.protocol, input.apiMode)
          for await (const chunk of response) {
            bytes += chunk.length
            if (bytes > (stream && !stream.probe ? MAX_STREAM_BYTES : MAX_BYTES)) throw new ProbeError("服务响应过大")
            stream?.observe?.(chunk)
            chunks.push(chunk)
            if (finished?.(chunk)) break
          }
          const data = Buffer.concat(chunks).toString("utf8")
          resolve(stream ? new Response(data, { headers: { "content-type": "text/event-stream" } }) : JSON.parse(data))
        } catch (error) {
          reject(error)
        } finally {
          response.destroy()
        }
      },
    )
    req.on("error", reject)
    req.end(body)
  })
}

// 对不可信的数组逐项短路，避免超大错误响应产生数十万个校验错误对象。
const vectorValues = z.custom<number[]>((v) => Array.isArray(v) && v.length > 0 && v.every(Number.isFinite))
const embedding = z.object({ data: z.tuple([z.object({ embedding: vectorValues })]).rest(z.unknown()) })
function chatPath(input: ProbeInput) {
  return input.protocol === "anthropic" ? "/messages" : input.apiMode === "responses" ? "/responses" : "/chat/completions"
}

// Exercise the same isolated adapter and parser as a real turn. No history,
// external tools or saved assistant settings participate in this request.
async function probeChat(input: ProbeInput) {
  if (input.kind !== "chat" || !["openai", "ollama", "anthropic"].includes(input.protocol))
    throw new ProbeError("此协议暂不支持该操作")
  if (!supportedEndpoint(input.endpoint)) throw addressError()
  const { model, apiMode, reasoning, contextWindow, maxTokens } = input
  const spec = modelSpec({ p: input, m: { slot: "chat", preferred: false, name: model, apiMode, reasoning, contextWindow, maxTokens } })
  const thinking = reasoning && reasoning !== "auto" && reasoning !== "off"
  spec.output = Math.min(spec.output, thinking ? 4096 : 64)
  const signal = AbortSignal.timeout(15000)
  let sent = false
  try {
    await runWorker({ ...spec, system: "Reply with OK.", data: "", text: "Hi", tools: [], allowPartialText: true }, signal, async event => {
      if (sent || event.kind !== "model") throw new ProbeError("服务响应与所选协议不符")
      sent = true
      const body = JSON.parse(event.body)
      if (body.model !== model || body.stream !== true) throw new ProbeError("服务响应与所选协议不符")
      validateThinkingBudget(spec, body)
      const result = await request(input, chatPath(input), body, { signal, probe: true }) as Response
      return { text: await result.text() }
    })
  } catch (error) {
    if (signal.aborted) throw new ProbeError("连接超时，请检查地址、网络和服务状态")
    if (error instanceof WorkerReplyError || error instanceof OutputLimit)
      throw new ProbeError("服务未返回有效的流式回复，请检查模型和接口协议")
    if (error instanceof TurnError) throw new ProbeError(error.message)
    throw error
  }
}

export async function probeModel(input: ProbeInput): Promise<{ ok: boolean; message: string }> {
  try {
    if (input.apiMode === "responses" && (input.protocol !== "openai" || input.kind !== "chat"))
      throw new ProbeError("接口类型与模型不匹配")
    if (input.kind === "embedding") {
      const data = await request(input, "/embeddings", { model: input.model, input: "Hi" })
      if (!embedding.safeParse(data).success) throw new ProbeError("服务响应与所选协议不符")
    } else await probeChat(input)
    return { ok: true, message: "连接成功" }
  } catch (error) {
    return { ok: false, message: safeMessage(error) }
  }
}

export async function listModels(input: ProbeInput): Promise<string[]> {
  try {
    const result = await request(input, "/models")
    const { data } = z.object({ data: z.array(z.unknown()) }).parse(result)
    const ids = new Set<string>()
    const model = z.object({ id: z.string() })
    for (const item of data) {
      const { id } = model.parse(item)
      if (/^[^\s\p{Cc}\p{Cf}]{1,128}$/u.test(id) && (!input.apiKey || !id.includes(input.apiKey))) ids.add(id)
      if (ids.size === 500) break
    }
    return [...ids]
  } catch (error) {
    throw new Error(safeMessage(error))
  }
}

// Pi supplies only the request body. Rebuild the target, headers and TLS connection
// from the saved provider using the same pinned address policy as model probes.
export async function requestModelStream(input: ProbeInput, body: object, signal: AbortSignal, observe?: (chunk: Buffer) => void): Promise<Response> {
  return await request(input, chatPath(input), body, { signal, observe }) as Response
}
