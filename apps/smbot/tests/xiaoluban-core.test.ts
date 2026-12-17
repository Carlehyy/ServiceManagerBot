/**
 * 小鲁班集成核心测试：上游结局分类、密文与主密钥、持久数据、连接与密钥、请求级收件人、发送的幂等与限流、鉴权生命周期。
 * 全部使用合成 Token、合成主密钥、替身上游与临时目录；不访问网络，不读取任何真实凭据。
 */
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import https from "node:https"
import http, { type IncomingHttpHeaders } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  INTEGRATION_ERRORS, IntegrationError, XIAOLUBAN_KEYS_PER_ACCOUNT, XIAOLUBAN_MCP_PATH, XIAOLUBAN_MCP_TOKEN_PREFIX, XIAOLUBAN_RECIPIENT_PATTERN,
  XIAOLUBAN_TEST_MESSAGE, XIAOLUBAN_TEXT_MAX, XIAOLUBAN_TOKEN_MAX, integrationError, normalizeIntegrationKeyName,
  normalizeIntegrationRequestId, normalizeXiaolubanRecipient, validateIntegrationText, type IntegrationOutcome,
} from "../src/integrations/contracts.js"
import {
  XIAOLUBAN_SECRETS_FILE, XIAOLUBAN_SECRETS_KEY_FILE, XiaolubanSecretStore, dpapiProtector, emptyXiaolubanSecrets,
  parseXiaolubanSecrets, systemPowershell, validateXiaolubanToken, type XiaolubanKeyProtector, type XiaolubanSecretDocument,
} from "../src/integrations/secrets.js"
import {
  XIAOLUBAN_KEYS_FILE, XIAOLUBAN_LEDGER_FILE, loadXiaolubanKeys, loadXiaolubanLedger, parseXiaolubanKeys, parseXiaolubanLedger,
} from "../src/integrations/store.js"
import { XIAOLUBAN_UPSTREAM_TIMEOUT_MS, createXiaolubanUpstream, xiaolubanRequestBody, type XiaolubanUpstream } from "../src/integrations/upstream.js"
import { XIAOLUBAN_LIMITS, XiaolubanService, type XiaolubanLimits } from "../src/integrations/service.js"
import { createSyntheticTls } from "./fixtures/xiaoluban-tls.js"

/** 合成证书夹具需要本机 openssl；找不到时跳过真实 TLS 用例（探测顺序与夹具一致）。 */
function findOpenSsl(): string | null {
  const candidates = ["openssl"]
  if (process.platform === "win32" && process.env.ProgramFiles) {
    candidates.push(path.join(process.env.ProgramFiles, "Git", "mingw64", "bin", "openssl.exe"), path.join(process.env.ProgramFiles, "Git", "usr", "bin", "openssl.exe"))
  }
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ["version"], { stdio: "ignore", windowsHide: true })
      return candidate
    } catch {
      // 这个候选不可用，继续试下一个。
    }
  }
  return null
}
const OPEN_SSL = findOpenSsl()

/** 在 NODE_TLS_REJECT_UNAUTHORIZED=0 的条件下运行一段代码，结束后恢复原值。 */
async function withTlsSwitchOff<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous
  }
}

/** fetch 的第一个参数类型（不依赖 DOM 库里的 RequestInfo）。 */
type FetchInput = Parameters<typeof globalThis.fetch>[0]

const KEY = Buffer.alloc(32, 7)
const OTHER_KEY = Buffer.alloc(32, 9)
const TOKEN = "synthetic-xiaoluban-token-0001"
const TOKEN_2 = "synthetic-xiaoluban-token-0002"
const TEXT = "合成测试正文：请忽略这条消息。"
/** 合成收件人（工号形态）：只用来验证请求级收件人的校验与透传，替身上游不会把消息发往任何真实账号。 */
const RECIPIENT = "t00900001"
const OTHER_RECIPIENT = "wx1339991"
const START = Date.parse("2026-12-17T08:00:00.000Z")
const SAVED_AT = "2026-12-17T08:00:00.000Z"
const DPAPI_HEADER = Buffer.from("01000000d08c9ddf0115d1118c7a00c04fc297eb", "hex")
/** 替身保护器：加前缀即保护，任何平台都能跑，用来验证 Windows 形态下的分支。 */
const FAKE_PREFIX = Buffer.from("protected\x00")
const FAKE_PROTECTOR: XiaolubanKeyProtector = {
  protect: (key) => Buffer.concat([FAKE_PREFIX, key]),
  unprotect: (blob) => {
    if (!blob.subarray(0, FAKE_PREFIX.length).equals(FAKE_PREFIX)) throw new Error("not protected")
    return blob.subarray(FAKE_PREFIX.length)
  },
}

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "smbot-xiaoluban-core-"))
  dirs.push(dir)
  return dir
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

/** 同步操作必须抛出指定错误码（可选状态码）的 IntegrationError。 */
function expectCode(run: () => unknown, code: string, status?: number): void {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(IntegrationError)
    expect((error as IntegrationError).code).toBe(code)
    if (status !== undefined) expect((error as IntegrationError).status).toBe(status)
    return
  }
  throw new Error(`期望抛出 ${code}`)
}

async function failure(run: () => unknown): Promise<IntegrationError> {
  try {
    await run()
  } catch (error) {
    expect(error).toBeInstanceOf(IntegrationError)
    return error as IntegrationError
  }
  throw new Error("期望抛出 IntegrationError")
}

function everythingUnder(dir: string): string {
  return readdirSync(dir, { recursive: true }).map((name) => {
    try { return readFileSync(path.join(dir, String(name)), "utf8") } catch { return "" }
  }).join("\n")
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })
}

/** 让账本的第二次写入（结局入账那一次）失败，模拟进程在写入结局前退出；返回恢复函数。 */
function breakResultWrite(): () => void {
  const original = fs.renameSync
  let ledgerWrites = 0
  const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to).endsWith(XIAOLUBAN_LEDGER_FILE) && ++ledgerWrites === 2) throw Object.assign(new Error("synthetic EROFS"), { code: "EROFS" })
    return original(from, to)
  })
  return () => spy.mockRestore()
}

/** 可调的账号表与时钟：账号凭据版本、限流窗口与记录保留都由测试控制。build() 用同一目录再建一个实例，模拟重启。 */
function fixture(options: { upstream?: XiaolubanUpstream | null; limits?: Partial<XiaolubanLimits>; usernames?: Record<number, string> } = {}) {
  const dir = tempDir()
  const clock = { value: START }
  const versions = new Map<number, number>([[1, 0], [2, 0]])
  const getAccount = (id: number) => versions.has(id) ? { id, credentialsVersion: versions.get(id)! } : null
  const calls: { token: string; text: string; recipient: string }[] = []
  const injected = options.upstream
  const upstream: XiaolubanUpstream | null = injected === null ? null : async (token, text, recipient) => {
    calls.push({ token, text, recipient })
    return injected === undefined ? "accepted" : injected(token, text, recipient)
  }
  const build = () => new XiaolubanService({
    dir, getAccount, upstream, now: () => clock.value, secrets: { key: KEY }, limits: options.limits,
    ...(options.usernames ? { getAccountUsername: (id: number) => options.usernames![id] ?? null } : {}),
  })
  const account = (id = 1) => ({ id, credentialsVersion: versions.get(id) ?? 0 })
  return { dir, clock, versions, calls, account, build, upstream, service: build() }
}

describe("契约与输入校验", () => {
  it("固定常量：测试正文、MCP 路径与各项上限", () => {
    expect(XIAOLUBAN_TEST_MESSAGE).toBe("【ServiceManagerBot 测试】这是一条小鲁班连接测试消息。")
    expect(XIAOLUBAN_MCP_PATH).toBe("/mcp/integrations/xiaoluban")
    expect(XIAOLUBAN_TEXT_MAX).toBe(6000)
    expect(XIAOLUBAN_TOKEN_MAX).toBe(4096)
    expect(XIAOLUBAN_KEYS_PER_ACCOUNT).toBe(5)
    expect(validateIntegrationText(XIAOLUBAN_TEST_MESSAGE)).toBe(XIAOLUBAN_TEST_MESSAGE)
  })

  it("IntegrationError：错误码、状态码与文案固定；非法参数在构造时就被拒绝", () => {
    const error = integrationError("integration_key_not_found")
    expect(error).toBeInstanceOf(IntegrationError)
    expect(error.code).toBe("integration_key_not_found")
    expect(error.status).toBe(404)
    expect(error.message).toBe(INTEGRATION_ERRORS.integration_key_not_found.message)
    for (const bad of [["Bad Code", 400, "x"], ["ok_code", 200, "x"], ["ok_code", 400, ""], ["ok_code", 400, "x".repeat(301)]] as const) {
      expect(() => new IntegrationError(bad[0], bad[1], bad[2])).toThrow(TypeError)
    }
  })

  it("request_id 只接受 UUID v4，统一成小写", () => {
    expect(normalizeIntegrationRequestId("3F2504E0-4F89-41D3-9A0C-0305E82C3301")).toBe("3f2504e0-4f89-41d3-9a0c-0305e82c3301")
    for (const bad of [null, 42, "", "3f2504e0-4f89-41d3-9a0c-0305e82c330", "3f2504e0-4f89-11d3-9a0c-0305e82c3301", "3f2504e0-4f89-41d3-ca0c-0305e82c3301", "{3f2504e0-4f89-41d3-9a0c-0305e82c3301}"]) {
      expectCode(() => normalizeIntegrationRequestId(bad), "integration_request_id_invalid")
    }
  })

  it("正文：1 到 6000 个码点，允许换行与表情，拒绝空白、控制字符与孤立代理项", () => {
    expect(validateIntegrationText("第一行\n第二行\t😀")).toBe("第一行\n第二行\t😀")
    expect(validateIntegrationText("😀".repeat(6000))).toHaveLength(12000)
    for (const bad of [null, 7, "", "   \n\t", "a\u0000b", "a\u007f", "a\u0085b", "\ud800", "\udc00", "😀".repeat(6001)]) {
      expectCode(() => validateIntegrationText(bad), "integration_text_invalid")
    }
  })

  it("密钥名称：去首尾空白，1 到 40 个码点，不含换行与控制字符", () => {
    expect(normalizeIntegrationKeyName("  我的电脑 \t")).toBe("我的电脑")
    expect(normalizeIntegrationKeyName("字".repeat(40))).toHaveLength(40)
    for (const bad of [null, 1, "", "   ", "字".repeat(41), "a\nb", "a\u2028b", "a\u0000b"]) {
      expectCode(() => normalizeIntegrationKeyName(bad), "integration_key_name_invalid")
    }
  })

  it("发送 Token：去首尾空白，可见 ASCII，1 到 4096 位", () => {
    expect(validateXiaolubanToken(`  ${TOKEN}\n`)).toBe(TOKEN)
    expect(validateXiaolubanToken("a".repeat(4096))).toHaveLength(4096)
    for (const bad of [null, 7, "", "   ", "a b", "带中文", "a\nb", "a".repeat(4097)]) {
      expectCode(() => validateXiaolubanToken(bad), "integration_token_invalid")
    }
  })

  it("收件人是请求级的：去首尾空白后须为 3 到 32 位英文字母或数字；空值、带空格、带 @、超长、含中文都判为不合规（返回 null）", () => {
    expect(XIAOLUBAN_RECIPIENT_PATTERN.source).toBe("^[A-Za-z0-9]{3,32}$")
    for (const ok of ["h00914276", "t00900001", "WX1339991", "00822680", "abc", "a".repeat(32)]) {
      expect(normalizeXiaolubanRecipient(ok), ok).toBe(ok)
    }
    // 首尾空白（含制表）视为粘贴带入的多余字符，去掉后采用。
    expect(normalizeXiaolubanRecipient(`  ${RECIPIENT}\t`)).toBe(RECIPIENT)
    for (const bad of [null, undefined, 42, {}, "", "   ", "ab", "a".repeat(33), "带 空格", "a b", "user@example.com", "张三", "a-b", "a_b", "a.b", `${RECIPIENT}\n4276`]) {
      expect(normalizeXiaolubanRecipient(bad), JSON.stringify(bad) ?? String(bad)).toBeNull()
    }
    // 不合规收件人的固定错误：400，文案固定且不含任何输入。
    expect(INTEGRATION_ERRORS.integration_recipient_invalid).toEqual({ status: 400, message: "收件人格式无效：须为 3 到 32 位英文字母或数字（工号）" })
  })
})

describe("上游发送", () => {
  const ENDPOINT = "https://upstream.example.test/send"

  function stub(handler: (init: RequestInit) => Response | Promise<Response>) {
    const calls: { url: string; init: RequestInit }[] = []
    const fetch = (async (input: FetchInput, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} })
      return handler(init ?? {})
    }) as typeof globalThis.fetch
    return { fetch, calls }
  }

  function endpointError(endpoint: string): IntegrationError {
    try { createXiaolubanUpstream(endpoint) } catch (error) { return error as IntegrationError }
    throw new Error("期望地址被拒绝")
  }

  it("没有配置就没有通道；地址不合规在构造时抛固定错误，文案不回显地址", () => {
    expect(createXiaolubanUpstream(undefined)).toBeNull()
    expect(createXiaolubanUpstream("   ")).toBeNull()
    for (const bad of ["http://upstream.example.test/send", "https://user:pw@upstream.example.test/send", "https://upstream.example.test/send#frag", "ftp://upstream.example.test", "not a url", "https://exa mple.test/send"]) {
      const error = endpointError(bad)
      expect(error.code).toBe("integration_upstream_endpoint_invalid")
      expect(error.status).toBe(500)
      expect(error.message).not.toContain(bad)
    }
    expect(typeof createXiaolubanUpstream(ENDPOINT)).toBe("function")
  })

  /** 把生产传输里的 node:https 换成替身：记录请求选项与写出的请求体，并回一个只有状态码的假返回（status 为 null 表示拿不到状态码）。 */
  function fakeHttps(status: number | null = 200) {
    const seen: https.RequestOptions[] = []
    const written: string[] = []
    const spy = vi.spyOn(https, "request").mockImplementation(((_url: URL, options: https.RequestOptions, callback: (res: unknown) => void) => {
      seen.push(options)
      const request = new EventEmitter() as EventEmitter & { end: (chunk?: unknown) => void }
      request.end = (chunk) => {
        written.push(String(chunk))
        callback(Object.assign(new Readable({ read() { this.push(null) } }), { statusCode: status ?? undefined, headers: {} }))
      }
      return request
    }) as unknown as typeof https.request)
    return { seen, written, restore: () => spy.mockRestore() }
  }

  it("请求形态：固定地址、POST、不跟随跳转、请求头不带 Authorization、Token 只在请求体的 auth 字段里、收件人透传到 receiver", async () => {
    const { fetch, calls } = stub(() => new Response(null, { status: 200 }))
    const send = createXiaolubanUpstream(`  ${ENDPOINT}  `, { fetch })!
    // 收件人是请求级的：每次发送各带各的收件人，原样进入请求体的 receiver 字段（没有任何服务端固定值）。
    expect(await send(TOKEN, TEXT, OTHER_RECIPIENT)).toBe("accepted")
    expect(await send(TOKEN, TEXT, RECIPIENT)).toBe("accepted")
    expect(calls).toHaveLength(2)
    for (const call of calls) expect(call.url).toBe(ENDPOINT)
    const init = calls[0]!.init
    expect(init.method).toBe("POST")
    expect(init.redirect).toBe("manual")
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.headers).toEqual({ "content-type": "application/json", accept: "application/json" })
    expect(JSON.stringify(init.headers)).not.toContain(TOKEN)
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ content: TEXT, receiver: OTHER_RECIPIENT, auth: TOKEN })
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ content: TEXT, receiver: RECIPIENT, auth: TOKEN })
    expect(String(init.body)).not.toContain("sender")
  })

  it("请求体按官方契约：只有 content、receiver、auth 三个字段，正文原样放入，收件人放在 receiver，特殊字符按 JSON 转义", () => {
    const body = xiaolubanRequestBody(TEXT, TOKEN, RECIPIENT)
    expect(Object.keys(JSON.parse(body))).toEqual(["content", "receiver", "auth"])
    expect(JSON.parse(body)).toEqual({ content: TEXT, receiver: RECIPIENT, auth: TOKEN })
    const awkward = '带"引号"、\\反斜杠 与\n换行 😀'
    expect(JSON.parse(xiaolubanRequestBody(awkward, TOKEN, RECIPIENT))).toEqual({ content: awkward, receiver: RECIPIENT, auth: TOKEN })
  })

  it.each([
    ["200", 200, "accepted"],
    ["201", 201, "accepted"],
    ["202", 202, "accepted"],
    ["204（没有返回正文）", 204, "accepted"],
    ["299（2xx 的上界）", 299, "accepted"],
    ["301", 301, "unknown"],
    ["处理完 POST 后再跳转的 302", 302, "unknown"],
    ["303 同样按结果未确认", 303, "unknown"],
    ["307 与 308 都不跟随", 307, "unknown"],
    ["308", 308, "unknown"],
    ["400", 400, "rejected"],
    ["鉴权失败", 401, "rejected"],
    ["403", 403, "rejected"],
    ["不存在", 404, "rejected"],
    ["422", 422, "rejected"],
    ["请求超时：上游可能已经收到并处理", 408, "unknown"],
    ["被上游限流", 429, "rejected"],
    ["上游故障", 500, "unknown"],
    ["502", 502, "unknown"],
    ["503", 503, "unknown"],
    ["网关超时", 504, "unknown"],
  ])("结局分类只看状态码：%s => %s", async (_name, status, expected) => {
    const send = createXiaolubanUpstream(ENDPOINT, { fetch: stub(() => new Response(null, { status })).fetch })!
    expect(await send(TOKEN, TEXT, RECIPIENT)).toBe(expected)
  })

  it("返回正文不参与判定：200 配任何正文都受理，401 与 500 即使正文写着 ok 也不改变结局", async () => {
    const sendWith = (response: Response) => createXiaolubanUpstream(ENDPOINT, { fetch: stub(() => response).fetch })!(TOKEN, TEXT, RECIPIENT)
    expect(await sendWith(jsonResponse(200, { status: "error" }))).toBe("accepted")
    expect(await sendWith(new Response("not json"))).toBe("accepted")
    expect(await sendWith(new Response(null, { status: 200 }))).toBe("accepted")
    expect(await sendWith(jsonResponse(200, { status: "ok" }, { "content-length": String(100_000) }))).toBe("accepted")
    const streamed = new Response(new ReadableStream({ pull: (controller) => { controller.enqueue(new Uint8Array(70_000)); controller.close() } }))
    expect(await sendWith(streamed)).toBe("accepted")
    // 一读取就会失败的返回正文：仍然受理，说明返回正文确实没有被读取。
    const unreadable = new Response(new ReadableStream({ pull: () => { throw new Error("返回正文不应被读取") } }))
    expect(await sendWith(unreadable)).toBe("accepted")
    expect(await sendWith(jsonResponse(401, { status: "ok" }))).toBe("rejected")
    expect(await sendWith(jsonResponse(500, { status: "ok" }))).toBe("unknown")
  })

  it("超时、连接失败、证书校验失败：一律结果未确认，且不抛出", async () => {
    const aborting = (async (_input: FetchInput, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason))
    })) as typeof globalThis.fetch
    expect(await createXiaolubanUpstream(ENDPOINT, { fetch: aborting, timeoutMs: 20 })!(TOKEN, TEXT, RECIPIENT)).toBe("unknown")
    const failing = (async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("cert"), { code: "CERT_HAS_EXPIRED" }) }) }) as typeof globalThis.fetch
    expect(await createXiaolubanUpstream(ENDPOINT, { fetch: failing })!(TOKEN, TEXT, RECIPIENT)).toBe("unknown")
  })

  it("生产传输每次请求都显式要求证书校验：即使进程设置了 NODE_TLS_REJECT_UNAUTHORIZED=0", async () => {
    const transport = fakeHttps()
    try {
      await withTlsSwitchOff(() => createXiaolubanUpstream(ENDPOINT)!(TOKEN, TEXT, RECIPIENT))
      expect(transport.seen).toHaveLength(1)
      expect(transport.seen[0]).toMatchObject({ method: "POST", rejectUnauthorized: true, minVersion: "TLSv1.2", agent: false })
      expect(transport.seen[0]!.signal).toBeInstanceOf(AbortSignal)
      expect(transport.seen[0]!.headers).toEqual({
        "content-type": "application/json", accept: "application/json",
        "content-length": String(Buffer.byteLength(xiaolubanRequestBody(TEXT, TOKEN, RECIPIENT))),
      })
      expect(transport.seen[0]!.headers).not.toHaveProperty("authorization")
      // 写到连接上的请求体与 content-length 一致，Token 只在请求体的 auth 字段里。
      expect(transport.written).toEqual([xiaolubanRequestBody(TEXT, TOKEN, RECIPIENT)])
      expect(JSON.parse(transport.written[0]!)).toEqual({ content: TEXT, receiver: RECIPIENT, auth: TOKEN })
    } finally {
      transport.restore()
    }
  })

  it.each([
    ["200", 200, "accepted"],
    ["201", 201, "accepted"],
    ["302", 302, "unknown"],
    ["401", 401, "rejected"],
    ["408", 408, "unknown"],
    ["500", 500, "unknown"],
    ["拿不到状态码", null, "unknown"],
  ] as Array<[string, number | null, string]>)("生产传输同样只看状态码：%s => %s", async (_name, status, expected) => {
    const transport = fakeHttps(status)
    try {
      expect(await createXiaolubanUpstream(ENDPOINT)!(TOKEN, TEXT, RECIPIENT)).toBe(expected)
      expect(transport.seen).toHaveLength(1)
    } finally {
      transport.restore()
    }
  })

  it.skipIf(!OPEN_SSL)("生产传输校验证书：环境开关为 0 时未受信任的证书仍被拒绝、请求到不了服务端；受信任时按官方契约提交，返回 200 即受理", async () => {
    const tls = createSyntheticTls()
    const received: { headers: IncomingHttpHeaders; body: string }[] = []
    const server = https.createServer({ cert: tls.cert, key: tls.key }, async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") })
      // 返回 200 即可；正文故意不是 JSON，证明结局不依赖返回内容。
      res.writeHead(200, { "content-type": "text/plain" })
      res.end("ok")
    })
    try {
      await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
      const target = `https://127.0.0.1:${(server.address() as AddressInfo).port}/send`
      await withTlsSwitchOff(async () => {
        // 对照：显式信任这张合成证书的请求可以连通，说明下面被拒绝的原因确实是证书校验。
        const trusted = await new Promise<number | null>((resolve) => {
          https.get({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, path: "/", agent: false, ca: tls.ca, rejectUnauthorized: true, minVersion: "TLSv1.2" }, (res) => {
            res.resume()
            res.on("end", () => resolve(res.statusCode ?? null))
          }).on("error", () => resolve(null))
        })
        expect(trusted).toBe(200)
        expect(received).toHaveLength(1)
        // 生产传输没有注入替身：使用系统信任库，这张合成证书不在其中。
        expect(await createXiaolubanUpstream(target)!(TOKEN, TEXT, RECIPIENT)).toBe("unknown")
        expect(received).toHaveLength(1)
        // 只在这一步把合成 CA 交给生产传输当信任锚（生产代码给出的请求选项原样保留，只多一个 ca）：
        // 连通之后提交的是官方契约的请求体（收件人透传到 receiver），请求头不带 Authorization。
        const original = https.request
        const spy = vi.spyOn(https, "request").mockImplementation(((url: URL, options: https.RequestOptions, callback: (res: unknown) => void) =>
          original(url, { ...options, ca: tls.ca }, callback)) as unknown as typeof https.request)
        try {
          expect(await createXiaolubanUpstream(target)!(TOKEN, TEXT, OTHER_RECIPIENT)).toBe("accepted")
        } finally {
          spy.mockRestore()
        }
        expect(received).toHaveLength(2)
        const sent = received[1]!
        expect(JSON.parse(sent.body)).toEqual({ content: TEXT, receiver: OTHER_RECIPIENT, auth: TOKEN })
        expect(sent.headers.authorization).toBeUndefined()
        expect(sent.headers["content-type"]).toBe("application/json")
        expect(sent.headers.accept).toBe("application/json")
        expect(sent.headers["content-length"]).toBe(String(Buffer.byteLength(sent.body)))
      })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => { server.close(() => resolve()) })
      tls.dispose()
    }
  }, 60_000)

  it("生产传输连不上上游（连接被拒绝）：按结果未确认回报，不抛出", async () => {
    // 先占住一个回环端口再放开，得到一个确定没有监听的地址；只涉及本机回环，不访问真实网络。
    const probe = http.createServer()
    await new Promise<void>((resolve) => { probe.listen(0, "127.0.0.1", resolve) })
    const port = (probe.address() as AddressInfo).port
    await new Promise<void>((resolve) => { probe.close(() => resolve()) })
    expect(await createXiaolubanUpstream(`https://127.0.0.1:${port}/send`, { timeoutMs: 5_000 })!(TOKEN, TEXT, RECIPIENT)).toBe("unknown")
  })

  it("Token、正文或收件人形态不对时不发请求，直接按未受理", async () => {
    const { fetch, calls } = stub(() => new Response(null, { status: 200 }))
    const send = createXiaolubanUpstream(ENDPOINT, { fetch })!
    expect(await send("bad token", TEXT, RECIPIENT)).toBe("rejected")
    expect(await send(TOKEN, "", RECIPIENT)).toBe("rejected")
    // 收件人由请求带来，上游这一层发送前再校验一次：空值、带空格、带 @、超长、含中文都不发请求。
    for (const bad of ["", "   ", "a b", "user@example.com", "a".repeat(33), "张三"]) {
      expect(await send(TOKEN, TEXT, bad), JSON.stringify(bad)).toBe("rejected")
    }
    expect(calls).toHaveLength(0)
  })
})

describe("密文与主密钥", () => {
  type SecretOptions = ConstructorParameters<typeof XiaolubanSecretStore>[1]
  const store = (dir: string, options: SecretOptions = { key: KEY }) => new XiaolubanSecretStore(dir, options)

  it("写入后可解回；落盘内容里没有明文 Token", () => {
    const dir = tempDir()
    store(dir).save(store(dir).put(emptyXiaolubanSecrets(), 1, TOKEN))
    expect(store(dir).reveal(store(dir).load(), 1)).toBe(TOKEN)
    const raw = readFileSync(path.join(dir, XIAOLUBAN_SECRETS_FILE), "utf8")
    expect(raw).not.toContain(TOKEN)
    expect(JSON.parse(raw)).toMatchObject({ version: 1, records: { "1": { accountId: 1 } } })
  })

  it("AAD 绑定账号与连接代次：挪给别的账号、改代次、改密文、换主密钥都解不开", () => {
    const dir = tempDir()
    const doc = store(dir).put(emptyXiaolubanSecrets(), 1, TOKEN)
    const record = doc.records["1"]!
    const moved: XiaolubanSecretDocument = { version: 1, records: { "2": { ...record, accountId: 2 } } }
    expectCode(() => store(dir).reveal(moved, 2), "integration_secret_undecryptable")
    expectCode(() => store(dir).reveal({ version: 1, records: { "1": { ...record, generation: randomUUID() } } }, 1), "integration_secret_undecryptable")
    expectCode(() => store(dir).reveal({ version: 1, records: { "1": { ...record, ciphertext: Buffer.from("tampered").toString("base64") } } }, 1), "integration_secret_undecryptable")
    expectCode(() => store(dir, { key: OTHER_KEY }).reveal(doc, 1), "integration_secret_undecryptable")
    expectCode(() => store(dir).reveal(emptyXiaolubanSecrets(), 1), "integration_not_configured")
  })

  it("文档严格解析：多余字段、坏编码、越界数量都判为损坏；文件缺失按空文档，损坏则抛错", () => {
    const dir = tempDir()
    expect(store(dir).load()).toEqual(emptyXiaolubanSecrets())
    const doc = store(dir).put(emptyXiaolubanSecrets(), 1, TOKEN)
    expect(parseXiaolubanSecrets(JSON.parse(JSON.stringify(doc)))).toEqual(doc)
    const record = doc.records["1"] as unknown as Record<string, unknown>
    for (const bad of [null, [], { version: 2, records: {} }, { version: 1, records: [] }, { version: 1, records: {}, extra: 1 },
      { version: 1, records: { "1": { ...record, note: "x" } } }, { version: 1, records: { "1": { ...record, iv: "AAAA" } } },
      { version: 1, records: { "01": record } }, { version: 1, records: { "2": record } }]) {
      expectCode(() => parseXiaolubanSecrets(bad), "integration_store_unavailable")
    }
    writeFileSync(path.join(dir, XIAOLUBAN_SECRETS_FILE), "{ broken", "utf8")
    expectCode(() => store(dir).load(), "integration_store_unavailable")
  })

  it.runIf(process.platform !== "win32")("非 Windows：首次使用生成 0600 密钥文件，之后复用同一把密钥", () => {
    const dir = tempDir()
    const doc = store(dir, { platform: process.platform }).put(emptyXiaolubanSecrets(), 1, TOKEN)
    const file = path.join(dir, XIAOLUBAN_SECRETS_KEY_FILE)
    expect(statSync(file).size).toBe(32)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(store(dir, { platform: process.platform }).reveal(doc, 1)).toBe(TOKEN)
  })

  it.runIf(process.platform === "win32")("Windows 缺省构造：主密钥由 DPAPI CurrentUser 保护，同一系统账号重启后可解", () => {
    const dir = tempDir()
    // 缺省保护器使用系统 PowerShell 的绝对路径：在本机做一次真实的 DPAPI 加保护、解保护往返。
    expect(path.win32.isAbsolute(systemPowershell())).toBe(true)
    expect(systemPowershell()).toBe(path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"))
    const protector = dpapiProtector()
    const protectedKey = protector.protect(KEY)
    expect(protectedKey.subarray(0, DPAPI_HEADER.length).equals(DPAPI_HEADER)).toBe(true)
    expect(protector.unprotect(protectedKey)).toEqual(KEY)
    // 生产里的唯一用法：缺省构造，主密钥由 DPAPI 保护后落盘。
    const doc = new XiaolubanSecretStore(dir).put(emptyXiaolubanSecrets(), 1, TOKEN)
    const blob = readFileSync(path.join(dir, XIAOLUBAN_SECRETS_KEY_FILE))
    expect(blob.length).toBeGreaterThan(32)
    expect(blob.subarray(0, DPAPI_HEADER.length).equals(DPAPI_HEADER)).toBe(true)
    // 另一个实例（模拟服务重启）用同一系统账号解开同一把密钥。
    expect(new XiaolubanSecretStore(dir).reveal(doc, 1)).toBe(TOKEN)
    expect(readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(false)
  }, 60_000)

  it("密钥文件丢失而密文还在：绝不生成替代密钥，也不改动任何文件", () => {
    const dir = tempDir()
    const first = store(dir, { platform: "linux" })
    first.save(first.put(emptyXiaolubanSecrets(), 1, TOKEN))
    const doc = first.load()
    const before = readFileSync(path.join(dir, XIAOLUBAN_SECRETS_FILE))
    rmSync(path.join(dir, XIAOLUBAN_SECRETS_KEY_FILE))
    const again = store(dir, { platform: "linux" })
    expectCode(() => again.reveal(doc, 1), "integration_master_key_unavailable")
    expectCode(() => again.put(doc, 2, TOKEN_2), "integration_master_key_unavailable")
    expect(existsSync(path.join(dir, XIAOLUBAN_SECRETS_KEY_FILE))).toBe(false)
    expect(readFileSync(path.join(dir, XIAOLUBAN_SECRETS_FILE))).toEqual(before)
    // 没有任何密文时才允许创建密钥文件。
    const fresh = tempDir()
    expect(store(fresh, { platform: "linux" }).put(emptyXiaolubanSecrets(), 1, TOKEN).records["1"]).toBeDefined()
    expect(existsSync(path.join(fresh, XIAOLUBAN_SECRETS_KEY_FILE))).toBe(true)
  })

  it.runIf(process.platform === "win32")("系统 PowerShell 的固定路径：有 SystemRoot 时按它解析，没有时落到 C 盘 Windows 目录（期望值是完整字面量）", () => {
    expect(systemPowershell({ SystemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
    expect(systemPowershell({})).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
    // SystemRoot 是空串或相对路径（含“盘符:目录”这种相对写法）时不采用，回退到固定位置。
    for (const invalid of ["", "Windows", "C:Windows", ".\\Windows"]) {
      expect(systemPowershell({ SystemRoot: invalid })).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
    }
  })

  it("系统 PowerShell 解析为绝对路径且不按名称查找；测试可以显式注入其它可执行文件", () => {
    // 删除 SystemRoot 变量，或它是空串、相对路径：兜底仍是绝对路径，不能是“盘符:目录”这种相对于当前目录的写法。
    for (const env of [{}, { SystemRoot: "" }, { SystemRoot: "Windows" }, { SystemRoot: "C:Windows" }]) {
      expect(path.win32.isAbsolute(systemPowershell(env))).toBe(true)
      expect(systemPowershell(env)).not.toMatch(/^[A-Za-z]:[^\\/]/)
    }
    expect(systemPowershell()).not.toBe("powershell.exe")
    // 显式注入：指向不存在的可执行文件时保护器直接失败，不会悄悄改用系统 PowerShell，也不留下密钥文件。
    const dir = tempDir()
    const protector = dpapiProtector(path.join(dir, "missing-powershell.exe"))
    expect(() => protector.protect(KEY)).toThrow()
    expectCode(() => store(dir, { platform: "win32", protector }).put(emptyXiaolubanSecrets(), 1, TOKEN), "integration_master_key_unavailable")
    expect(existsSync(path.join(dir, XIAOLUBAN_SECRETS_KEY_FILE))).toBe(false)
  })

  it("Windows 形态（替身保护器）：裸密钥文件不降级使用也不改写；保护器失败或回读不一致都返回固定错误", () => {
    const dir = tempDir()
    const keyFile = path.join(dir, XIAOLUBAN_SECRETS_KEY_FILE)
    writeFileSync(keyFile, KEY, { mode: 0o600 })
    const legacy = store(dir, { key: KEY }).put(emptyXiaolubanSecrets(), 1, TOKEN)
    expectCode(() => store(dir, { platform: "win32", protector: FAKE_PROTECTOR }).reveal(legacy, 1), "integration_master_key_unavailable")
    expect(readFileSync(keyFile)).toEqual(KEY)
    const broken: XiaolubanKeyProtector = { protect: () => { throw new Error("dpapi down") }, unprotect: FAKE_PROTECTOR.unprotect }
    expectCode(() => store(tempDir(), { platform: "win32", protector: broken }).put(emptyXiaolubanSecrets(), 1, TOKEN), "integration_master_key_unavailable")
    const corrupt: XiaolubanKeyProtector = { protect: (key) => Buffer.concat([FAKE_PREFIX, key, Buffer.from([0])]), unprotect: FAKE_PROTECTOR.unprotect }
    const empty = tempDir()
    expectCode(() => store(empty, { platform: "win32", protector: corrupt }).put(emptyXiaolubanSecrets(), 1, TOKEN), "integration_master_key_unavailable")
    expect(existsSync(path.join(empty, XIAOLUBAN_SECRETS_KEY_FILE))).toBe(false)
  })

  it("请求摘要：同一内容（正文与收件人）结果稳定，正文、收件人、账号或编号不同则不同，且不含正文", () => {
    const dir = tempDir()
    const secrets = store(dir)
    const id = randomUUID()
    const digest = secrets.requestDigest(1, id, TEXT, RECIPIENT)
    expect(digest).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(secrets.requestDigest(1, id, TEXT, RECIPIENT)).toBe(digest)
    expect(secrets.requestDigest(1, id, `${TEXT}!`, RECIPIENT)).not.toBe(digest)
    // 收件人属于请求内容：同一编号换了收件人，摘要就不同。
    expect(secrets.requestDigest(1, id, TEXT, OTHER_RECIPIENT)).not.toBe(digest)
    expect(secrets.requestDigest(2, id, TEXT, RECIPIENT)).not.toBe(digest)
    expect(secrets.requestDigest(1, randomUUID(), TEXT, RECIPIENT)).not.toBe(digest)
    expect(store(dir, { key: OTHER_KEY }).requestDigest(1, id, TEXT, RECIPIENT)).not.toBe(digest)
  })
})

describe("持久数据：密钥表与发送账本", () => {
  it("密钥表：往返一致；结构、重复 ID 或重复哈希任一不符都判为损坏", () => {
    const dir = tempDir()
    expect(loadXiaolubanKeys(dir)).toEqual({ version: 1, keys: [] })
    expect(loadXiaolubanLedger(dir)).toEqual({ version: 1, requests: {}, sends: {}, lastResult: {} })
    const row = { id: randomUUID(), accountId: 1, name: "电脑", tokenHash: "a".repeat(64), generation: randomUUID(), credentialsVersion: 0, createdAt: SAVED_AT }
    const doc = { version: 1 as const, keys: [row] }
    expect(parseXiaolubanKeys(JSON.parse(JSON.stringify(doc)))).toEqual(doc)
    for (const bad of [null, [], { version: 2, keys: [] }, { version: 1, keys: {} }, { version: 1, keys: [], extra: 1 }, { version: 1, keys: [{ ...row, extra: 1 }] },
      { version: 1, keys: [row, row] }, { version: 1, keys: [row, { ...row, id: randomUUID() }] }, { version: 1, keys: [{ ...row, tokenHash: "abc" }] }]) {
      expectCode(() => parseXiaolubanKeys(bad), "integration_store_unavailable")
    }
  })

  it("账本：pending 不能带结局，done 必须带合法结局，摘要与编号形态固定", () => {
    const row = { requestId: randomUUID(), generation: randomUUID(), digest: "A".repeat(22), state: "done", outcome: "accepted", createdAt: START, updatedAt: START }
    const doc = { version: 1, requests: { "1": [row] }, sends: { "1": [START] }, lastResult: { "1": { generation: row.generation, outcome: "accepted", at: SAVED_AT } } }
    expect(parseXiaolubanLedger(JSON.parse(JSON.stringify(doc)))).toEqual(doc)
    for (const bad of [
      { ...doc, requests: { "1": [{ ...row, state: "pending" }] } },
      { ...doc, requests: { "1": [{ ...row, outcome: null }] } },
      { ...doc, requests: { "1": [{ ...row, outcome: "maybe" }] } },
      { ...doc, requests: { "1": [{ ...row, digest: "short" }] } },
      { ...doc, requests: { "1": [row, row] } },
      { ...doc, sends: { "1": ["now"] } },
      { ...doc, extra: true },
    ]) {
      expectCode(() => parseXiaolubanLedger(bad), "integration_store_unavailable")
    }
  })

  it("损坏的文件读不出固定错误：不是 JSON、不是普通文件都一样", () => {
    const dir = tempDir()
    writeFileSync(path.join(dir, XIAOLUBAN_KEYS_FILE), "{ broken", "utf8")
    expectCode(() => loadXiaolubanKeys(dir), "integration_store_unavailable")
    mkdirSync(path.join(dir, XIAOLUBAN_LEDGER_FILE))
    expectCode(() => loadXiaolubanLedger(dir), "integration_store_unavailable")
  })
})

describe("连接与密钥", () => {
  it("未配置时的状态；保存后已配置，磁盘上没有明文 Token", () => {
    const { service, dir, account } = fixture()
    expect(service.status(account())).toEqual({ connection: { configured: false, savedAt: null, lastResult: null }, keys: [], upstreamReady: true })
    const status = service.save(account(), `  ${TOKEN}\n`)
    expect(status.connection).toEqual({ configured: true, savedAt: SAVED_AT, lastResult: null })
    expect(status.keys).toEqual([])
    expect(everythingUnder(dir)).not.toContain(TOKEN)
  })

  it("Token 不合规时拒绝保存，什么也不写", async () => {
    const { service, dir, account } = fixture()
    expect((await failure(() => service.save(account(), "带空 格"))).code).toBe("integration_token_invalid")
    expect(existsSync(path.join(dir, XIAOLUBAN_SECRETS_FILE))).toBe(false)
  })

  it("更换 Token 即换新代次：旧密钥失效；断开后连接、密钥与最近结果一并清除", () => {
    const { service, dir, account } = fixture()
    service.save(account(), TOKEN)
    const first = service.issueKey(account(), "电脑 A")
    expect(service.authenticate(first.token)).toEqual(account())
    service.save(account(), TOKEN)
    expect(service.authenticate(first.token)).toBeNull()
    expect(service.status(account()).keys).toEqual([])
    const second = service.issueKey(account(), "电脑 B")
    expect(service.status(account()).keys.map((key) => key.name)).toEqual(["电脑 B"])
    expect(service.disconnect(account()).connection).toEqual({ configured: false, savedAt: null, lastResult: null })
    expect(service.authenticate(second.token)).toBeNull()
    expect(JSON.parse(readFileSync(path.join(dir, XIAOLUBAN_SECRETS_FILE), "utf8"))).toEqual({ version: 1, records: {} })
  })

  it("签发：明文只返回一次，磁盘只存哈希；每账号最多 5 把；必须先保存 Token", () => {
    const { service, dir, account } = fixture()
    service.save(account(), TOKEN)
    const issued = [...Array(5)].map((_, index) => service.issueKey(account(), `密钥 ${index}`))
    for (const { token, key } of issued) {
      expect(token).toMatch(new RegExp(`^${XIAOLUBAN_MCP_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`))
      expect(service.authenticate(token)).toEqual(account())
      expect(key).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: expect.stringMatching(/^密钥 \d$/), createdAt: SAVED_AT })
    }
    expect(everythingUnder(dir)).not.toContain(TOKEN)
    for (const { token } of issued) expect(everythingUnder(dir)).not.toContain(token)
    expectCode(() => service.issueKey(account(), "第六把"), "integration_key_limit")
    const other = fixture()
    expectCode(() => other.service.issueKey(other.account(), "电脑"), "integration_not_configured")
    expectCode(() => service.issueKey(account(), ""), "integration_key_name_invalid")
  })

  it("撤销：只能撤销本人密钥；坏 ID、不存在的 ID 与他人密钥回同一个 404", async () => {
    const { service, account } = fixture()
    service.save(account(), TOKEN)
    service.save(account(2), TOKEN_2)
    const mine = service.issueKey(account(), "我的")
    const theirs = service.issueKey(account(2), "他的")
    for (const bad of ["", "not-a-id", randomUUID(), theirs.key.id]) {
      expect(await failure(() => service.revokeKey(account(), bad))).toMatchObject({ code: "integration_key_not_found", status: 404 })
    }
    expect(service.authenticate(theirs.token)).toEqual(account(2))
    service.revokeKey(account(), mine.key.id)
    expect(service.authenticate(mine.token)).toBeNull()
    expect(service.status(account()).keys).toEqual([])
    expect(service.status(account(2)).keys.map((key) => key.id)).toEqual([theirs.key.id])
  })

  it("改密或停用后：连接保留，旧密钥永久失效，重新启用也不复活", () => {
    const { service, account, versions } = fixture()
    service.save(account(), TOKEN)
    const issued = service.issueKey(account(), "电脑")
    versions.set(1, 1)
    expect(service.authenticate(issued.token)).toBeNull()
    expect(service.status({ ...account(), credentialsVersion: 1 }).connection.configured).toBe(true)
    expect(service.status({ ...account(), credentialsVersion: 1 }).keys).toEqual([])
    versions.set(1, 2)
    expect(service.authenticate(issued.token)).toBeNull()
    // 用新版本重新签发的密钥正常可用。
    const fresh = service.issueKey({ ...account(), credentialsVersion: 2 }, "电脑")
    expect(service.authenticate(fresh.token)).toEqual({ id: 1, credentialsVersion: 2 })
  })

  it("鉴权入口：垃圾输入返回 null；损坏的密钥表抛固定错误而不是放行", () => {
    const { service, dir } = fixture()
    for (const bad of ["", "smxb_", `smxb_${"x".repeat(200)}`, TOKEN, `${XIAOLUBAN_MCP_TOKEN_PREFIX}${"x".repeat(43)}`]) {
      expect(service.authenticate(bad)).toBeNull()
    }
    writeFileSync(path.join(dir, XIAOLUBAN_KEYS_FILE), "{ broken", "utf8")
    expectCode(() => service.authenticate("smxb_x"), "integration_store_unavailable")
  })

  it("账号不存在或凭据版本已变：所有操作一律 401；账号存储读不出来：503，且不回显原因", async () => {
    const { service, account, versions, dir, upstream } = fixture()
    service.save(account(), TOKEN)
    const issued = service.issueKey(account(), "电脑")
    versions.delete(1)
    for (const run of [() => service.status(account()), () => service.save(account(), TOKEN), () => service.disconnect(account()), () => service.issueKey(account(), "x"),
      () => service.revokeKey(account(), issued.key.id), () => service.sendTest(account(), randomUUID(), RECIPIENT)]) {
      expect(await failure(run)).toMatchObject({ code: "integration_account_invalid", status: 401 })
    }
    // 密钥还在，但签发它的账号已经不可用：按密钥无效处理。
    expect(await failure(() => service.sendWithKey(issued.token, TEXT, randomUUID(), RECIPIENT))).toMatchObject({ code: "integration_unauthorized", status: 401 })
    // 账号回来了，但凭据版本已经不是调用方手里的那一个。
    versions.set(1, 5)
    expect(await failure(() => service.status({ id: 1, credentialsVersion: 0 }))).toMatchObject({ code: "integration_account_invalid", status: 401 })
    const broken = new XiaolubanService({ dir, getAccount: () => { throw new Error("synthetic account store failure with details") }, upstream, secrets: { key: KEY } })
    expect(await failure(() => broken.status({ id: 1, credentialsVersion: 0 }))).toMatchObject({ code: "integration_account_unavailable", status: 503 })
  })

  it("两个账号互不可见：看不到也撤销不了对方的密钥", () => {
    const { service, account } = fixture()
    service.save(account(), TOKEN)
    service.save(account(2), TOKEN_2)
    service.issueKey(account(), "甲")
    service.issueKey(account(2), "乙")
    expect(service.status(account()).keys.map((key) => key.name)).toEqual(["甲"])
    expect(service.status(account(2)).keys.map((key) => key.name)).toEqual(["乙"])
  })

  it("缺省收件人：取密钥所属账号的本人用户名并规范化；账号不存在、未注入查询或用户名不合规时为 null，账号存储读不出来抛固定错误", () => {
    const usernames: Record<number, string> = { 1: `  ${RECIPIENT}  `, 2: "张三", 3: "legacy-admin" }
    const { service, dir, upstream } = fixture({ usernames })
    expect(service.defaultRecipient(1)).toBe(RECIPIENT)
    // 用户名不是合规工号（含中文或连字符）时得不到缺省收件人：不猜测，也不退回到任何固定值。
    expect(service.defaultRecipient(2)).toBeNull()
    expect(service.defaultRecipient(3)).toBeNull()
    expect(service.defaultRecipient(99)).toBeNull()
    // 没有注入“按账号取用户名”的查询：同样为 null。
    expect(fixture().service.defaultRecipient(1)).toBeNull()
    const broken = new XiaolubanService({
      dir, getAccount: () => ({ id: 1, credentialsVersion: 0 }), upstream, secrets: { key: KEY },
      getAccountUsername: () => { throw new Error("synthetic account store failure with details") },
    })
    expectCode(() => broken.defaultRecipient(1), "integration_account_unavailable", 503)
  })
})

describe("发送：请求级收件人、幂等、限流与结局入账", () => {
  /** 已保存 Token 并签发了一把密钥的现成环境；send() 用这把密钥发送，收件人缺省为 RECIPIENT（调用方显式传入）。 */
  function ready(options: { upstream?: XiaolubanUpstream | null; limits?: Partial<XiaolubanLimits> } = {}) {
    const context = fixture(options)
    context.service.save(context.account(), TOKEN)
    const issued = context.service.issueKey(context.account(), "电脑")
    const send = (text: string, id: string = randomUUID(), recipient: string = RECIPIENT) => context.service.sendWithKey(issued.token, text, id, recipient)
    return { ...context, issued, send }
  }

  it("MCP 发送：上游拿到解密后的 Token、原样正文与本次请求的收件人；界面测试发送固定正文；最近结果随之更新", async () => {
    const { service, calls, send, account, dir } = ready()
    expect(await send(TEXT)).toEqual({ outcome: "accepted", replayed: false })
    // 收件人透传到上游（去首尾空白后的值），不是任何服务端固定值。
    expect(await send(TEXT, randomUUID(), `  ${OTHER_RECIPIENT}  `)).toEqual({ outcome: "accepted", replayed: false })
    expect(calls).toEqual([
      { token: TOKEN, text: TEXT, recipient: RECIPIENT },
      { token: TOKEN, text: TEXT, recipient: OTHER_RECIPIENT },
    ])
    expect(service.status(account()).connection.lastResult).toEqual({ outcome: "accepted", at: SAVED_AT })
    expect(await service.sendTest(account(), randomUUID(), OTHER_RECIPIENT)).toEqual({ outcome: "accepted", replayed: false })
    expect(calls[2]).toEqual({ token: TOKEN, text: XIAOLUBAN_TEST_MESSAGE, recipient: OTHER_RECIPIENT })
    const ledger = readFileSync(path.join(dir, XIAOLUBAN_LEDGER_FILE), "utf8")
    expect(ledger).not.toContain(TEXT)
    expect(ledger).not.toContain(XIAOLUBAN_TEST_MESSAGE)
    expect(everythingUnder(dir)).not.toContain(TOKEN)
  })

  it("收件人不合规：核心在登记前拒绝（400 固定错误，不回显收件人），不发请求、不留记录，改正后同一编号可以发送", async () => {
    const { service, send, calls, account, dir } = ready()
    const id = randomUUID()
    for (const bad of ["", "   ", "带 空格", "user@example.com", "a".repeat(33), "张三"]) {
      expect(await failure(() => send(TEXT, id, bad))).toMatchObject({ code: "integration_recipient_invalid", status: 400 })
      expect(await failure(() => service.sendTest(account(), id, bad))).toMatchObject({ code: "integration_recipient_invalid", status: 400 })
    }
    expect(calls).toHaveLength(0)
    expect(existsSync(path.join(dir, XIAOLUBAN_LEDGER_FILE))).toBe(false)
    expect(await send(TEXT, id)).toEqual({ outcome: "accepted", replayed: false })
    expect(calls).toEqual([{ token: TOKEN, text: TEXT, recipient: RECIPIENT }])
  })

  it("发送前的拒绝：密钥无效 401、正文或编号不合规 400、未保存 Token 409、通道未配置 503，都不发请求、不留记录", async () => {
    const { service, calls, issued, send, account } = ready()
    expect(await failure(() => service.sendWithKey("smxb_bad", TEXT, randomUUID(), RECIPIENT))).toMatchObject({ code: "integration_unauthorized", status: 401 })
    expect(await failure(() => send("", randomUUID()))).toMatchObject({ code: "integration_text_invalid", status: 400 })
    expect(await failure(() => send(TEXT, "not-a-uuid"))).toMatchObject({ code: "integration_request_id_invalid", status: 400 })
    service.revokeKey(account(), issued.key.id)
    expect(await failure(() => send(TEXT))).toMatchObject({ code: "integration_unauthorized", status: 401 })
    service.disconnect(account())
    expect(await failure(() => service.sendTest(account(), randomUUID(), RECIPIENT))).toMatchObject({ code: "integration_not_configured", status: 409 })
    const offline = ready({ upstream: null })
    expect(offline.service.status(offline.account()).upstreamReady).toBe(false)
    expect(await failure(() => offline.send(TEXT))).toMatchObject({ code: "integration_not_ready", status: 503 })
    expect(existsSync(path.join(offline.dir, XIAOLUBAN_LEDGER_FILE))).toBe(false)
    expect(calls).toHaveLength(0)
  })

  it("重放：同一编号同一内容返回已入账的结局且不再发送，重启后仍然如此", async () => {
    const { send, calls, build, issued } = ready({ upstream: async () => "rejected" })
    const id = randomUUID()
    expect(await send(TEXT, id)).toEqual({ outcome: "rejected", replayed: false })
    expect(await send(TEXT, id)).toEqual({ outcome: "rejected", replayed: true })
    expect(await build().sendWithKey(issued.token, TEXT, id, RECIPIENT)).toEqual({ outcome: "rejected", replayed: true })
    expect(calls).toHaveLength(1)
  })

  it("幂等跨连接代次：更换 Token 并重新签发密钥后，重放旧编号仍是重放，不会再次发送", async () => {
    const { service, account, send, calls } = ready({ upstream: async () => "rejected" })
    const id = randomUUID()
    await send(TEXT, id)
    // 换新代次：旧密钥随之失效，但账本按账号计，不受代次影响。
    service.save(account(), TOKEN)
    const fresh = service.issueKey(account(), "新密钥")
    expect(await service.sendWithKey(fresh.token, TEXT, id, RECIPIENT)).toEqual({ outcome: "rejected", replayed: true })
    expect(calls).toHaveLength(1)
  })

  it("界面测试与 MCP 共用同一个账本：同一编号、同一正文、同一收件人也只发一次", async () => {
    const { service, send, calls, account } = ready()
    const id = randomUUID()
    await service.sendTest(account(), id, RECIPIENT)
    expect(await send(XIAOLUBAN_TEST_MESSAGE, id, RECIPIENT)).toEqual({ outcome: "accepted", replayed: true })
    // 同一编号但正文不同（这里是测试正文与普通正文）：拒绝，不发送。
    expect(await failure(() => send(TEXT, id))).toMatchObject({ code: "integration_request_conflict", status: 409 })
    expect(calls).toHaveLength(1)
  })

  it("同一编号换了收件人：409，不发送也不冒充重放；换新编号才发给新收件人（换收件人需换 request_id）", async () => {
    const { service, send, calls, account } = ready()
    const id = randomUUID()
    await send(TEXT, id)
    expect(await failure(() => send(TEXT, id, OTHER_RECIPIENT))).toMatchObject({ code: "integration_request_conflict", status: 409 })
    // 首尾空白不改变收件人：同一编号重放仍返回已入账的结局。
    expect(await send(TEXT, id, `  ${RECIPIENT}  `)).toEqual({ outcome: "accepted", replayed: true })
    // 界面测试与 MCP 共用账本：测试正文配另一个收件人，同一编号同样被拒。
    expect(await failure(() => service.sendTest(account(), id, OTHER_RECIPIENT))).toMatchObject({ code: "integration_request_conflict", status: 409 })
    expect(calls).toEqual([{ token: TOKEN, text: TEXT, recipient: RECIPIENT }])
    expect(await send(TEXT, randomUUID(), OTHER_RECIPIENT)).toEqual({ outcome: "accepted", replayed: false })
    expect(calls[1]).toEqual({ token: TOKEN, text: TEXT, recipient: OTHER_RECIPIENT })
  })

  it("同一编号换了内容：409，不发送也不冒充重放", async () => {
    const { send, calls } = ready()
    const id = randomUUID()
    await send(TEXT, id)
    expect(await failure(() => send(`${TEXT} 改了`, id))).toMatchObject({ code: "integration_request_conflict", status: 409 })
    expect(calls).toHaveLength(1)
  })

  it("并发提交同一编号：第二个立即得到“未确认 + 重放”，上游只被调用一次", async () => {
    const gate = deferred<IntegrationOutcome>()
    const context = ready({ upstream: async () => gate.promise })
    const id = randomUUID()
    const first = context.send(TEXT, id)
    expect(await context.send(TEXT, id)).toEqual({ outcome: "unknown", replayed: true })
    gate.resolve("accepted")
    expect(await first).toEqual({ outcome: "accepted", replayed: false })
    expect(await context.send(TEXT, id)).toEqual({ outcome: "accepted", replayed: true })
    expect(context.calls).toHaveLength(1)
  })

  it("上游结果未确认或异常：如实回报；重放得到同样的答复，绝不自动重发", async () => {
    const unknown = ready({ upstream: async () => "unknown" })
    const id = randomUUID()
    expect(await unknown.send(TEXT, id)).toEqual({ outcome: "unknown", replayed: false })
    expect(await unknown.send(TEXT, id)).toEqual({ outcome: "unknown", replayed: true })
    expect(unknown.calls).toHaveLength(1)
    const throwing = ready({ upstream: async () => { throw new Error("synthetic upstream crash") } })
    expect(await throwing.send(TEXT)).toEqual({ outcome: "unknown", replayed: false })
    const garbage = ready({ upstream: async () => "maybe" as never })
    expect(await garbage.send(TEXT)).toEqual({ outcome: "unknown", replayed: false })
  })

  it.each([302, 303, 408])("上游返回 %s：按结果未确认入账，重放同一编号不会自动重发", async (status) => {
    const transport = createXiaolubanUpstream("https://upstream.example.test/send", {
      fetch: (async () => new Response(null, { status, headers: { location: "https://elsewhere.example.test/" } })) as typeof globalThis.fetch,
    })!
    const context = ready({ upstream: transport })
    const id = randomUUID()
    expect(await context.send(TEXT, id)).toEqual({ outcome: "unknown", replayed: false })
    expect(await context.send(TEXT, id)).toEqual({ outcome: "unknown", replayed: true })
    expect(context.calls).toHaveLength(1)
    expect(context.service.status(context.account()).connection.lastResult).toEqual({ outcome: "unknown", at: SAVED_AT })
  })

  it("结局写不进账本：按“结果未确认”回报，记录停在 pending，重启后重放也不再发送", async () => {
    const { send, calls, dir, build, issued } = ready()
    const restore = breakResultWrite()
    const id = randomUUID()
    expect(await send(TEXT, id)).toEqual({ outcome: "unknown", replayed: false })
    restore()
    expect(calls).toHaveLength(1)
    expect(loadXiaolubanLedger(dir).requests["1"]?.[0]).toMatchObject({ requestId: id, state: "pending", outcome: null })
    expect(await build().sendWithKey(issued.token, TEXT, id, RECIPIENT)).toEqual({ outcome: "unknown", replayed: true })
    expect(calls).toHaveLength(1)
  })

  it("幂等只覆盖保留期：过期记录（done 或 pending）重放时按新请求处理，并替换旧记录", async () => {
    // done：期间没有别的请求触发清理，重复同一编号也会重新发送，不会一直被重放。
    const done = ready({ limits: { requestRetentionMs: 60_000 } })
    const id = randomUUID()
    await done.send(TEXT, id)
    done.clock.value += 60_001
    expect(await done.send(TEXT, id)).toEqual({ outcome: "accepted", replayed: false })
    expect(done.calls).toHaveLength(2)
    const rows = loadXiaolubanLedger(done.dir).requests["1"]!
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ requestId: id, state: "done", createdAt: done.clock.value })
    // pending（进程在写入结局前退出）：保留期内重放只得到“未确认”，过期后按新请求处理。
    const pending = ready({ limits: { requestRetentionMs: 60_000 } })
    const pendingId = randomUUID()
    const restore = breakResultWrite()
    expect(await pending.send(TEXT, pendingId)).toEqual({ outcome: "unknown", replayed: false })
    restore()
    expect(await pending.send(TEXT, pendingId)).toEqual({ outcome: "unknown", replayed: true })
    expect(pending.calls).toHaveLength(1)
    pending.clock.value += 60_001
    expect(await pending.send(TEXT, pendingId)).toEqual({ outcome: "accepted", replayed: false })
    expect(pending.calls).toHaveLength(2)
    expect(loadXiaolubanLedger(pending.dir).requests["1"]!).toHaveLength(1)
    expect(loadXiaolubanLedger(pending.dir).requests["1"]![0]).toMatchObject({ requestId: pendingId, state: "done" })
  })

  it("默认限额：请求记录保留 24 小时，远大于上游超时，在途请求的记录不会在结局返回前过期", () => {
    expect(XIAOLUBAN_LIMITS.requestRetentionMs).toBe(24 * 60 * 60 * 1000)
    expect(XIAOLUBAN_LIMITS.requestRetentionMs).toBeGreaterThan(XIAOLUBAN_UPSTREAM_TIMEOUT_MS * 100)
  })

  it("发送期间更换 Token 或断开：旧请求的结局不会写到新连接的“最近结果”上", async () => {
    for (const action of ["save", "disconnect"] as const) {
      const gate = deferred<IntegrationOutcome>()
      const context = ready({ upstream: async () => gate.promise })
      const account = context.account()
      const pending = context.send(TEXT)
      if (action === "save") context.service.save(account, TOKEN_2)
      else context.service.disconnect(account)
      gate.resolve("accepted")
      expect(await pending).toEqual({ outcome: "accepted", replayed: false })
      expect(context.service.status(account).connection).toEqual({
        configured: action === "save", savedAt: action === "save" ? SAVED_AT : null, lastResult: null,
      })
    }
  })

  it("发送期间账号被停用：结局照常入账，但旧密钥此后不再可用", async () => {
    const gate = deferred<IntegrationOutcome>()
    const context = ready({ upstream: async () => gate.promise })
    const pending = context.send(TEXT)
    context.versions.delete(1)
    gate.resolve("accepted")
    expect(await pending).toEqual({ outcome: "accepted", replayed: false })
    context.versions.set(1, 1)
    expect(context.service.authenticate(context.issued.token)).toBeNull()
    expect(await failure(() => context.send(TEXT))).toMatchObject({ code: "integration_unauthorized" })
    expect(loadXiaolubanLedger(context.dir).requests["1"]?.[0]).toMatchObject({ state: "done", outcome: "accepted" })
  })

  it("账号级限流：超限 429 且不发送；重放不计数；窗口过后恢复；重启后额度不清零", async () => {
    const { send, calls, clock, build, issued } = ready({ limits: { rateMax: 2, rateWindowMs: 60_000 } })
    const first = randomUUID()
    await send(TEXT, first)
    await send(TEXT)
    expect(await failure(() => send(TEXT))).toMatchObject({ code: "integration_rate_limited", status: 429 })
    expect(await send(TEXT, first)).toEqual({ outcome: "accepted", replayed: true })
    expect(calls).toHaveLength(2)
    expect(await failure(() => build().sendWithKey(issued.token, TEXT, randomUUID(), RECIPIENT))).toMatchObject({ code: "integration_rate_limited" })
    clock.value += 60_001
    expect(await send(TEXT)).toEqual({ outcome: "accepted", replayed: false })
    expect(calls).toHaveLength(3)
  })

  it("账本容量：清理过期记录后仍满则拒发且不登记，已有记录不被挤掉；过期后同一编号会被当作新请求", async () => {
    const { send, calls, clock } = ready({ limits: { requestsPerAccount: 2, requestRetentionMs: 60_000 } })
    const first = randomUUID()
    await send(TEXT, first)
    await send(TEXT)
    expect(await failure(() => send(TEXT))).toMatchObject({ code: "integration_capacity", status: 429 })
    expect(calls).toHaveLength(2)
    expect(await send(TEXT, first)).toEqual({ outcome: "accepted", replayed: true })
    clock.value += 60_001
    expect(await send(TEXT)).toEqual({ outcome: "accepted", replayed: false })
    // 幂等保证以保留时长为界：过期记录被清理后，旧编号会被当作新的请求。
    expect(await send(TEXT, first)).toEqual({ outcome: "accepted", replayed: false })
    expect(calls).toHaveLength(4)
  })

  it("全局容量：满了先清全部账号的过期记录，仍满才拒发", async () => {
    const context = ready({ limits: { requestsTotal: 2, requestRetentionMs: 60_000 } })
    context.service.save(context.account(2), TOKEN_2)
    const key2 = context.service.issueKey(context.account(2), "乙")
    const send2 = (text: string) => context.service.sendWithKey(key2.token, text, randomUUID(), OTHER_RECIPIENT)
    await context.send(TEXT)
    context.clock.value += 60_001
    await send2(TEXT)
    await send2(TEXT)
    expect(context.calls).toHaveLength(3)
    expect(await failure(() => send2(TEXT))).toMatchObject({ code: "integration_capacity" })
  })

  it("同时在途上限：超过即拒绝且不登记，同一个编号稍后可以原样重试", async () => {
    const gate = deferred<IntegrationOutcome>()
    const context = ready({ upstream: async () => gate.promise, limits: { maxInFlight: 1 } })
    const id = randomUUID()
    const first = context.send(TEXT)
    expect(await failure(() => context.send(TEXT, id))).toMatchObject({ code: "integration_busy" })
    expect(loadXiaolubanLedger(context.dir).requests["1"]).toHaveLength(1)
    gate.resolve("accepted")
    expect(await first).toEqual({ outcome: "accepted", replayed: false })
    expect(await context.send(TEXT, id)).toEqual({ outcome: "accepted", replayed: false })
  })
})

describe("状态损坏与密钥不可用时一律拒绝", () => {
  it("密文文件损坏：状态与保存都报固定错误，原文件不被覆盖", () => {
    const { service, dir, account } = fixture()
    service.save(account(), TOKEN)
    const file = path.join(dir, XIAOLUBAN_SECRETS_FILE)
    writeFileSync(file, "{ broken", "utf8")
    for (const run of [() => service.status(account()), () => service.save(account(), TOKEN_2), () => service.disconnect(account())]) {
      expectCode(run, "integration_store_unavailable")
    }
    expect(readFileSync(file, "utf8")).toBe("{ broken")
  })

  it("密钥表或账本损坏：鉴权、签发与发送一律拒绝，不发送也不覆盖原文件", async () => {
    const { service, dir, account, calls } = fixture()
    service.save(account(), TOKEN)
    const issued = service.issueKey(account(), "电脑")
    const keysFile = path.join(dir, XIAOLUBAN_KEYS_FILE)
    writeFileSync(keysFile, "{ broken", "utf8")
    expectCode(() => service.authenticate(issued.token), "integration_store_unavailable")
    expectCode(() => service.issueKey(account(), "另一把"), "integration_store_unavailable")
    expectCode(() => service.status(account()), "integration_store_unavailable")
    expect(readFileSync(keysFile, "utf8")).toBe("{ broken")
    // 人工移走损坏的密钥表后可以重新签发；这次账本损坏，发送在登记前被拒。
    rmSync(keysFile)
    const token = service.issueKey(account(), "电脑").token
    const ledgerFile = path.join(dir, XIAOLUBAN_LEDGER_FILE)
    writeFileSync(ledgerFile, "{ broken", "utf8")
    expect(await failure(() => service.sendWithKey(token, TEXT, randomUUID(), RECIPIENT))).toMatchObject({ code: "integration_store_unavailable" })
    expect(readFileSync(ledgerFile, "utf8")).toBe("{ broken")
    expect(calls).toHaveLength(0)
  })

  it("主密钥不可用（密文还在、密钥文件丢失）：保存与发送都拒绝，且不生成替代密钥", async () => {
    const dir = tempDir()
    const versions = new Map<number, number>([[1, 0]])
    const getAccount = (id: number) => ({ id, credentialsVersion: versions.get(id)! })
    new XiaolubanService({ dir, getAccount, upstream: null, secrets: { platform: "linux" } }).save({ id: 1, credentialsVersion: 0 }, TOKEN)
    rmSync(path.join(dir, XIAOLUBAN_SECRETS_KEY_FILE))
    const service = new XiaolubanService({ dir, getAccount, upstream: async () => "accepted", secrets: { platform: "linux" } })
    const account = { id: 1, credentialsVersion: 0 }
    expect(service.status(account).connection.configured).toBe(true)
    expect(await failure(() => service.save(account, TOKEN_2))).toMatchObject({ code: "integration_master_key_unavailable", status: 503 })
    expect(await failure(() => service.sendTest(account, randomUUID(), RECIPIENT))).toMatchObject({ code: "integration_master_key_unavailable" })
    expect(existsSync(path.join(dir, XIAOLUBAN_SECRETS_KEY_FILE))).toBe(false)
    expect(existsSync(path.join(dir, XIAOLUBAN_LEDGER_FILE))).toBe(false)
  })
})
