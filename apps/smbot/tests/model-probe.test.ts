import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import type { RequestOptions } from "node:https"
import { Readable } from "node:stream"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { listModels, probeModel, requestConversationTitle, requestModelStream } from "../src/model-config/probe.js"

const network = vi.hoisted(() => ({
  lookup: vi.fn(),
  request: vi.fn(),
  send: vi.fn(),
}))
vi.mock("node:dns", () => ({ default: { lookup: network.lookup } }))
vi.mock("node:https", () => ({ default: { request: network.request } }))

const input = {
  endpoint: "https://service.example/v1/", model: "example-model", protocol: "openai", kind: "chat", apiKey: randomUUID(),
}

function upstream(data: unknown, statusCode = 200) {
  network.request.mockImplementation((url: URL, options: RequestOptions, receive: (response: Readable) => void) => {
    const req = new EventEmitter()
    return Object.assign(req, {
      end(body: string | undefined) {
        options.lookup!(url.hostname, { family: 4 }, (error, ip) => {
          if (error) return req.emit("error", error)
          network.send(ip, url.href, options.headers, body && JSON.parse(body))
          receive(Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), { statusCode }))
        })
      },
    })
  })
}

beforeEach(() => {
  vi.resetAllMocks()
  network.lookup.mockImplementation((_host, _opts, callback) => callback(null, [{ address: "8.8.8.8", family: 4 }]))
  upstream({ choices: [{ message: { role: "assistant" } }] })
})

describe("个人模型主动探测", () => {
  it("只用一次解析得到的公网地址，使用受限的请求并校验证书", async () => {
    expect((await probeModel(input)).ok).toBe(true)
    expect(network.lookup).toHaveBeenCalledTimes(1)
    expect(network.request.mock.calls[0]![1]).toMatchObject({
      agent: false, family: 4, method: "POST", rejectUnauthorized: true, minVersion: "TLSv1.2", signal: expect.any(AbortSignal),
    })
    expect(network.send).toHaveBeenCalledWith("8.8.8.8", "https://service.example/v1/chat/completions",
      expect.objectContaining({ authorization: "Bearer " + input.apiKey }),
      { model: input.model, max_tokens: 8, messages: [{ role: "user", content: "Hi" }] })
  })

  it("按 Responses 模式限制输出并拒绝错误响应", async () => {
    const request = { ...input, apiMode: "responses" as const }
    expect((await probeModel(request)).ok).toBe(false)
    upstream({ object:"response", status:"completed",output:[] })
    expect((await probeModel(request)).ok).toBe(true)
    expect(network.send).toHaveBeenLastCalledWith(expect.anything(), "https://service.example/v1/responses",
      expect.anything(), { model: input.model, input: "Hi", max_output_tokens:16 })
  })

  it("按向量和 Anthropic 协议发送并校验响应", async () => {
    upstream({ data: [{ embedding: [1, 2] }] })
    expect((await probeModel({ ...input, kind: "embedding", protocol: "ollama" })).ok).toBe(true)
    expect(network.send).toHaveBeenLastCalledWith(expect.anything(), "https://service.example/v1/embeddings",
      expect.anything(), { model: input.model, input: "Hi" })
    upstream({ role: "assistant", content: [{ type: "text" }] })
    expect((await probeModel({ ...input, protocol: "anthropic" })).ok).toBe(true)
    expect(network.send).toHaveBeenLastCalledWith(expect.anything(), "https://service.example/v1/messages",
      expect.objectContaining({ "x-api-key": input.apiKey, "anthropic-version": "2023-06-01" }), expect.anything())
    expect((await probeModel(input)).ok).toBe(false)
  })

  it("列表仅读取去重的模型 ID，丢弃回显密钥与控制字符", async () => {
    upstream({ data: ["demo", "demo", "name\n", input.apiKey, "example/test"].map(id => ({ id })) })
    expect(await listModels(input)).toEqual(["demo", "example/test"])
    expect(network.request.mock.calls[0]![1].method).toBe("GET")
    expect(network.send).toHaveBeenCalledWith(expect.anything(), "https://service.example/v1/models", expect.anything(), undefined)
  })

  it.each(["http://service.example", "https://service.example:8888", "https://host@service.example",
    "https://service.example/path?x=y", "https://[::1]", "https://127.1", "https://0x7f000001", "https://192.168.7.2",
    "https://169.254.169.254", "https://100.100.100.200", "https://[::ffff:127.0.0.1]"])("拒绝 %s", async endpoint => {
    expect((await probeModel({ ...input, endpoint })).ok).toBe(false)
    expect(network.request).not.toHaveBeenCalled()
  })

  it("混有非公网地址或不支持的协议时不传输凭据", async () => {
    network.lookup.mockImplementation((_host, _opts, callback) => callback(null, [{ address: "8.8.8.8" }, { address: "10.0.0.2" }]))
    expect((await probeModel(input)).ok).toBe(false)
    await expect(listModels({ ...input, protocol: "anthropic" })).rejects.toThrow("不支持")
    expect((await probeModel({ ...input, kind: "voice" })).ok).toBe(false)
    expect(network.request).toHaveBeenCalledTimes(1)
    expect(network.send).not.toHaveBeenCalled()
  })

  it.each([200, 301, 401, 429, 500])("错误响应 %i 不跟随跳转、不回显内容", async status => {
    upstream({ error: input.apiKey }, status)
    const result = await probeModel(input)
    expect(result.ok).toBe(false)
    expect(result.message).not.toContain(input.apiKey)
    expect(network.request).toHaveBeenCalledTimes(1)
  })

  it("超限或上游异常均安全失败", async () => {
    upstream({ data: [{ id: "x".repeat(1024 * 1024) }] })
    await expect(listModels(input)).rejects.toThrow("过大")
    network.request.mockImplementation(() => { throw new Error(input.apiKey) })
    await expect(listModels(input)).rejects.toThrow("连接失败")
    expect((await probeModel(input)).message).not.toContain(input.apiKey)
  })
})

it("长推理流可超过探测上限，仍拒绝超限流", async () => {
  const stream = () => requestModelStream(input, {}, AbortSignal.timeout(5000))
  upstream("x".repeat(1024 * 1024))
  expect((await (await stream()).text()).length).toBeGreaterThan(1024 * 1024)
  upstream("x".repeat(16 * 1024 * 1024))
  await expect(stream()).rejects.toThrow("过大")
})

it.each([401, 429, 503])("推理失败仅向调度端返回状态 %i，不转发响应内容", async status => {
  upstream({ error: input.apiKey }, status)
  const response = await requestModelStream(input, { model: input.model }, AbortSignal.timeout(5000))
  expect(response.status).toBe(status)
  expect(await response.text()).toBe("")
  expect(network.send).toHaveBeenCalledTimes(1)
})

it("模型推理沿用公网地址校验、固定请求头与不跟随跳转的策略", async () => {
  const signal = AbortSignal.timeout(5000)
  const body = { model: input.model, stream: true }
  const result = await requestModelStream(input, body, signal)
  expect(result.headers.get("content-type")).toBe("text/event-stream")
  expect(network.send).toHaveBeenCalledWith("8.8.8.8", "https://service.example/v1/chat/completions",
    expect.objectContaining({ accept: "text/event-stream", authorization: "Bearer " + input.apiKey }), body)
  upstream({}, 302)
  await expect(requestModelStream(input, body, signal)).rejects.toThrow()
  network.lookup.mockImplementation((_host, _opts, callback) => callback(null, [{ address: "127.0.0.1" }]))
  await expect(requestModelStream(input, body, signal)).rejects.toThrow()
  expect(network.send).toHaveBeenCalledTimes(2)
})

it("会话标题只传一轮正文，支持三种对话协议且不注册工具", async () => {
  const turn = { question: "汇总", reply: "周报" }
  upstream({ choices: [{ message: { content: "周报汇总" } }] })
  expect(await requestConversationTitle(input, turn)).toBe("周报汇总")
  upstream({ output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: "周报" }] }] })
  expect(await requestConversationTitle({ ...input, apiMode: "responses" }, turn)).toBe("周报")
  upstream({ content: [{ type: "text", text: "摘要" }] })
  expect(await requestConversationTitle({ ...input, protocol: "anthropic" }, turn)).toBe("摘要")
  for (const [, , , body] of network.send.mock.calls) {
    expect(body.tools).toBeUndefined()
    expect(JSON.parse(body.input ?? body.messages.at(-1).content)).toEqual(turn)
  }
  await expect(requestConversationTitle({ ...input, endpoint: "http://localhost" }, turn)).rejects.toThrow()
  expect(network.send).toHaveBeenCalledTimes(3)
})
