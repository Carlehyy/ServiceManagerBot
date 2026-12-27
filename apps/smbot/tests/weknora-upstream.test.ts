/**
 * WeKnora 上游客户端测试：配置解析、作用域与请求头、跳转、严格投影、结局分类、字节上限、时限、工作区探测、TLS。
 *
 * 全部对着进程内起的合成上游（回环地址、随机端口）运行；密钥、工作区、文档都是合成值，不访问外部网络，
 * 不读取任何真实凭据。合成上游按 WeKnora v0.9.1 的响应结构回包；用例里改写的结构都对应真实会出现的异常
 * （上游并发写入、版本差异、网关返回的登录页等），用来验证客户端在结构不符时整次失败。
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import http, { type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http"
import https from "node:https"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  WEKNORA_ENV_KEYS, WEKNORA_MAX_DOWNLOAD_BYTES, WEKNORA_MAX_DOCUMENTS, WEKNORA_MAX_SEARCH_HITS, WEKNORA_MAX_UPLOAD_BYTES,
  UpstreamError, createWeKnoraUpstream, type KnowledgeKind, type KnowledgeUpstream, type UpstreamErrorCode, type UpstreamHit,
  type WeKnoraUpstreamOptions,
} from "../src/knowledge/upstream.js"
import type { DataMode } from "../src/paths.js"
import { createSyntheticTls } from "./fixtures/xiaoluban-tls.js"

const PRIVATE_KEY = "synthetic-private-key-not-a-real-credential"
const SHARED_KEY = "synthetic-shared-key-not-a-real-credential"
const PRIVATE_MODEL = "synthetic-embedding-model-private"
const SHARED_MODEL = "synthetic-embedding-model-shared"
const PRIVATE_TENANT = 7
const SHARED_TENANT = 8
const NOW = "2026-12-20T00:00:00Z"
const HTTPS_ORIGIN = "https://kb.example.invalid"
const MIB = 1024 * 1024

/** 形如 UUID 的合成 ID（上游用 uuid）。 */
const uid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

function envFor(baseUrl: string, patch: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    [WEKNORA_ENV_KEYS.baseUrl]: baseUrl,
    [WEKNORA_ENV_KEYS.privateApiKey]: PRIVATE_KEY,
    [WEKNORA_ENV_KEYS.sharedApiKey]: SHARED_KEY,
    [WEKNORA_ENV_KEYS.privateEmbeddingModelId]: PRIVATE_MODEL,
    [WEKNORA_ENV_KEYS.sharedEmbeddingModelId]: SHARED_MODEL,
    SMBOT_WEKNORA_SHARED_SUMMARY_MODEL_ID: "shared-generation",
    ...patch,
  }
}

/** 不含任何调用方信息的合成环境变量，键名来自被测模块。 */
const without = (key: string): NodeJS.ProcessEnv => {
  const env = envFor(HTTPS_ORIGIN)
  delete env[key]
  return env
}

interface SeenRequest {
  method: string
  path: string
  query: URLSearchParams
  headers: IncomingHttpHeaders
  body: Buffer
}

interface FakeState {
  docs: Record<string, unknown>[]
  hits: Record<string, unknown>[]
  files: Map<string, Buffer>
  next: number
}

type FakeHandler = (req: SeenRequest, res: ServerResponse, state: FakeState) => void

/** 合成的上游知识条目，字段与 v0.9.1 的 types.Knowledge 一致。 */
function knowledge(n: number, kbId: string, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: uid(n), tenant_id: PRIVATE_TENANT, knowledge_base_id: kbId, tags: [], type: "file", title: `手册-${n}.pdf`, description: "",
    source: "", channel: "api", parse_status: "completed", pending_subtasks_count: 0, summary_status: "none", enable_status: "enabled",
    embedding_model_id: PRIVATE_MODEL, file_name: `手册-${n}.pdf`, folder_path: "", file_type: "pdf", file_size: 1024 + n,
    file_hash: "0".repeat(64), file_path: `kb/${kbId}/${n}.pdf`, storage_size: 1024 + n, metadata: null, custom_metadata: {},
    last_faq_import_result: null, created_at: NOW, updated_at: NOW, processed_at: NOW, error_message: "", deleted_at: null,
    knowledge_base_name: "SMBot", ...patch,
  }
}

/** 合成的检索命中，字段与 v0.9.1 的 types.SearchResult 一致。 */
function hit(n: number, kbId: string, docId: string, content: string, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: uid(n), content, knowledge_id: docId, chunk_index: 0, knowledge_title: "手册", start_at: 0, end_at: 10, seq: 0, score: 0.9,
    match_type: "vector", sub_chunk_id: [], metadata: {}, chunk_type: "text", parent_chunk_id: "", image_info: "",
    knowledge_filename: "手册.pdf", knowledge_source: "", knowledge_channel: "api", knowledge_base_id: kbId, ...patch,
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body), "utf8")
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": String(payload.length) })
  res.end(payload)
}

interface MultipartPart {
  name: string
  filename: string | undefined
  contentType: string | undefined
  content: Buffer
}

/** 最小 multipart 解析：按分隔符切段，取每段的头与原始字节。 */
function parseMultipart(body: Buffer, contentType: string | undefined): MultipartPart[] {
  const boundary = /boundary=([^;]+)/i.exec(contentType ?? "")?.[1]?.trim().replace(/^"|"$/g, "")
  if (!boundary) return []
  const marker = `--${boundary}`
  const parts: MultipartPart[] = []
  let cursor = body.indexOf(marker)
  while (cursor !== -1) {
    // 标记行之后是 CRLF + 段头 + 空行 + 正文，正文到下一个「CRLF + 标记」为止。
    const headerStart = cursor + marker.length + 2
    const headerEnd = body.indexOf("\r\n\r\n", headerStart)
    const contentStart = headerEnd + 4
    const end = body.indexOf(`\r\n${marker}`, contentStart)
    if (headerEnd === -1 || end === -1) break
    const headerText = body.subarray(headerStart, headerEnd).toString("utf8")
    parts.push({
      name: /name="([^"]*)"/.exec(headerText)?.[1] ?? "",
      filename: /filename="([^"]*)"/.exec(headerText)?.[1],
      contentType: /content-type:\s*([^\r\n]+)/i.exec(headerText)?.[1],
      content: body.subarray(contentStart, end),
    })
    cursor = end + 2
  }
  return parts
}

const tenantOf = (key: string | undefined): number => (key === PRIVATE_KEY ? PRIVATE_TENANT : key === SHARED_KEY ? SHARED_TENANT : 0)

/** 合成上游对 v0.9.1 契约的实现：只覆盖客户端用到的接口，响应结构照官方源码。 */
const v091: FakeHandler = (req, res, state) => {
  const key = req.headers["x-api-key"]
  if (key !== PRIVATE_KEY && key !== SHARED_KEY) {
    sendJson(res, 401, { error: "Unauthorized: invalid API key" })
    return
  }
  const tenantId = tenantOf(key)
  if (req.method === "GET" && req.path === "/api/v1/auth/me") {
    sendJson(res, 200, {
      success: true,
      data: {
        user: {
          id: `system-${tenantId}`, username: `system-${tenantId}`, email: `system-${tenantId}@api-key.local`, avatar: "", tenant_id: tenantId,
          is_active: true, can_access_all_tenants: false, is_system_admin: false, preferences: {}, created_at: NOW, updated_at: NOW,
        },
        preference_defaults: { browser_search_instructions: "" },
        tenant: {
          id: tenantId, name: `工作区-${tenantId}`, description: "", status: "active", retriever_engines: {}, business: "", storage_quota: 0,
          storage_used: 0, created_at: NOW, updated_at: NOW, deleted_at: null,
        },
        memberships: [],
        tenant_required: false,
        capabilities: { can_create_tenant: false, auto_accept_invitation: false },
      },
    })
    return
  }
  if (req.method === "POST" && req.path === "/api/v1/knowledge-bases") {
    const body = JSON.parse(req.body.toString("utf8")) as { name?: string; type?: string; embedding_model_id?: string; summary_model_id?: string }
    if (!body.name?.trim()) {
      sendJson(res, 400, { success: false, error: { code: "BadRequest", message: "name cannot be empty" } })
      return
    }
    const id = uid(state.next++)
    sendJson(res, 201, {
      success: true,
      data: {
        id, name: body.name, type: body.type ?? "document", description: "", tenant_id: tenantId, embedding_model_id: body.embedding_model_id,
        summary_model_id: body.summary_model_id ?? "", created_at: NOW, updated_at: NOW, knowledge_count: 0, chunk_count: 0, is_processing: false,
        capabilities: { document: true, faq: false, wiki: false },
      },
    })
    return
  }
  let match: RegExpExecArray | null
  if (req.method === "GET" && (match = /^\/api\/v1\/knowledge-bases\/([^/]+)\/knowledge$/.exec(req.path))) {
    const kbId = match?.[1] ?? ""
    const docs = state.docs.filter((doc) => doc.knowledge_base_id === kbId)
    // 与上游一致：缺省每页 20 条，并原样回显 page 与 page_size。
    const page = Number(req.query.get("page") ?? "1")
    const size = Number(req.query.get("page_size") ?? "20")
    sendJson(res, 200, { success: true, data: docs, total: docs.length, page, page_size: size })
    return
  }
  if (req.method === "POST" && (match = /^\/api\/v1\/knowledge-bases\/([^/]+)\/knowledge\/file$/.exec(req.path))) {
    const kbId = match?.[1] ?? ""
    const file = parseMultipart(req.body, req.headers["content-type"] as string | undefined).find((part) => part.name === "file")
    if (!file?.filename) {
      sendJson(res, 400, { success: false, error: { code: "BadRequest", message: "File upload failed" } })
      return
    }
    const fileType = file.filename.split(".").pop() ?? ""
    const fileHash = createHash("sha256").update(file.content).digest("hex")
    // 与上游一致：同一知识库里字节与扩展名都相同即重复，失败与删除中的条目不参与判重。
    const duplicate = state.docs.find((doc) =>
      doc.knowledge_base_id === kbId && doc.file_hash === fileHash && doc.file_type === fileType
      && doc.parse_status !== "failed" && doc.parse_status !== "deleting")
    if (duplicate) {
      sendJson(res, 409, {
        success: false, message: `File already exists: ${String(duplicate.file_name)}`, data: duplicate, code: "duplicate_file",
      })
      return
    }
    const row = knowledge(state.next++, kbId, {
      title: file.filename, file_name: file.filename, file_type: fileType, file_size: file.content.length, file_hash: fileHash,
      parse_status: "pending", enable_status: "disabled",
    })
    state.docs.push(row)
    state.files.set(String(row.id), file.content)
    sendJson(res, 200, { success: true, data: row })
    return
  }
  if (req.method === "POST" && req.path === "/api/v1/knowledge-search") {
    sendJson(res, 200, {
      success: true,
      data: state.hits,
      meta: {
        rerank: {
          applied: false, outcome: "disabled", threshold: 0, effective_threshold: 0, top_score: 0,
          candidate_count: state.hits.length, result_count: state.hits.length,
        },
      },
    })
    return
  }
  if (req.method === "GET" && (match = /^\/api\/v1\/knowledge\/([^/]+)\/download$/.exec(req.path))) {
    const file = state.files.get(match?.[1] ?? "")
    if (!file) {
      sendJson(res, 500, { success: false, error: { code: "InternalServerError", message: "Failed to retrieve file" } })
      return
    }
    res.writeHead(200, {
      "content-type": "application/octet-stream", "content-length": String(file.length), "content-description": "File Transfer",
      "content-transfer-encoding": "binary", expires: "0", "cache-control": "private, no-store",
      "content-disposition": "attachment; filename=manual.pdf",
    })
    res.end(file)
    return
  }
  if (req.method === "DELETE" && (match = /^\/api\/v1\/knowledge\/([^/]+)$/.exec(req.path))) {
    sendJson(res, 200, { success: true, message: "Delete task submitted", data: { task_id: `task-${state.next++}` } })
    return
  }
  sendJson(res, 404, { success: false, error: { code: "NotFound", message: "404 page not found" } })
}

const open: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (open.length) await open.pop()!()
})

/** 起一个合成上游；handler 省略时按 v0.9.1 契约回包。返回的 baseUrl 用回环地址与本次独占的端口。 */
async function startFake(tls?: { cert: Buffer; key: Buffer }, handler: FakeHandler | null = null, host = "127.0.0.1") {
  const state: FakeState = { docs: [], hits: [], files: new Map(), next: 1 }
  const seen: SeenRequest[] = []
  const server: Server = tls ? https.createServer({ cert: tls.cert, key: tls.key }) : http.createServer()
  server.on("request", (req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("error", () => {})
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://smbot.invalid")
      const record: SeenRequest = {
        method: req.method ?? "", path: url.pathname, query: url.searchParams, headers: req.headers, body: Buffer.concat(chunks),
      }
      seen.push(record)
      try {
        (handler ?? v091)(record, res, state)
      } catch {
        if (!res.headersSent) sendJson(res, 500, { success: false, error: { code: "InternalServerError", message: "fake handler failed" } })
        else res.end()
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, host, () => resolve())
  })
  const { port } = server.address() as AddressInfo
  const close = async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  open.push(close)
  return { baseUrl: `${tls ? "https" : "http"}://${host === "::1" ? "[::1]" : host}:${port}`, seen, state, close }
}

/** 针对合成上游装配被测客户端；https 地址同时兼容 shared 与 isolated。配置没被接受属于测试自身的问题。 */
function client(fake: { baseUrl: string }, options: WeKnoraUpstreamOptions = {}): KnowledgeUpstream {
  const upstream = createWeKnoraUpstream(envFor(fake.baseUrl), fake.baseUrl.startsWith("https:") ? "shared" : "isolated", options)
  if (upstream === null) throw new TypeError("合成上游的地址没有被接受，用例无法进行")
  return upstream
}

async function failure(run: Promise<unknown>): Promise<UpstreamError> {
  const error = await run.then(() => null, (cause: unknown) => cause)
  expect(error).toBeInstanceOf(UpstreamError)
  return error as UpstreamError
}

async function expectCode(run: Promise<unknown>, code: UpstreamErrorCode): Promise<UpstreamError> {
  const error = await failure(run)
  expect(error.code).toBe(code)
  return error
}

/** 收集一次失败产生的全部错误文本（文案、堆栈、序列化结果与全部自有属性），用来核对里面没有敏感内容。 */
async function errorTexts(run: () => Promise<unknown>): Promise<string> {
  const error = await failure(run())
  return [error.message, String(error), error.stack ?? "", JSON.stringify(error), String(Object.values(error))].join("\n")
}

describe("配置解析", () => {
  it("导出的上限与约定一致", () => {
    expect(WEKNORA_MAX_DOCUMENTS).toBe(50)
    expect(WEKNORA_MAX_DOWNLOAD_BYTES).toBe(10 * MIB)
    expect(WEKNORA_MAX_UPLOAD_BYTES).toBe(WEKNORA_MAX_DOWNLOAD_BYTES)
    expect(WEKNORA_MAX_SEARCH_HITS).toBe(12)
    expect(Object.values(WEKNORA_ENV_KEYS)).toEqual([
      "SMBOT_WEKNORA_BASE_URL", "SMBOT_WEKNORA_PRIVATE_API_KEY", "SMBOT_WEKNORA_SHARED_API_KEY",
      "SMBOT_WEKNORA_PRIVATE_EMBEDDING_MODEL_ID", "SMBOT_WEKNORA_SHARED_EMBEDDING_MODEL_ID",
    ])
  })

  it("未配置或缺任一项都返回 null，不抛错", () => {
    expect(createWeKnoraUpstream({}, "isolated")).toBeNull()
    expect(createWeKnoraUpstream({ ...envFor(HTTPS_ORIGIN, { [WEKNORA_ENV_KEYS.baseUrl]: "", [WEKNORA_ENV_KEYS.privateApiKey]: "   " }) }, "shared")).toBeNull()
    for (const key of Object.values(WEKNORA_ENV_KEYS)) expect(createWeKnoraUpstream(without(key), "shared"), key).toBeNull()
  })

  it("shared 只接受 https：明文地址即使指向回环也无效；无法识别的模式按 shared 处理", () => {
    expect(createWeKnoraUpstream(envFor(HTTPS_ORIGIN), "shared")).not.toBeNull()
    for (const url of [
      "http://127.0.0.1:8080", "http://localhost:8080", "http://[::1]:8080", "http://kb.example.invalid",
      "ftp://kb.example.invalid", "ws://kb.example.invalid", "file:///etc/passwd", "kb.example.invalid", "https://kb.example.invalid:0",
    ]) {
      expect(createWeKnoraUpstream(envFor(url), "shared"), url).toBeNull()
    }
    expect(createWeKnoraUpstream(envFor("http://127.0.0.1:8080"), "other" as DataMode)).toBeNull()
  })

  it("地址按 URL 标准规范化：多余斜杠、大小写与末尾斜折不改变同一个 origin", () => {
    // https:///host 在 URL 标准里就是 https://host，不是“没有主机”的地址。
    expect(createWeKnoraUpstream(envFor("https:///kb.example.invalid"), "shared")!.workspaceOrigin).toBe("https://kb.example.invalid")
  })

  it("isolated 放宽到回环 http（127.0.0.0/8 与 [::1]）；其他主机的明文地址仍然无效", () => {
    for (const url of ["http://127.0.0.1:4180", "http://127.0.0.1", "http://127.12.34.56:4180", "http://[::1]:4180", "https://127.0.0.1:4180"]) {
      expect(createWeKnoraUpstream(envFor(url), "isolated"), url).not.toBeNull()
    }
    for (const url of ["http://localhost:4180", "http://192.168.1.10:8080", "http://10.0.0.1", "http://0.0.0.0:8080", "http://127.0.0.1.evil.invalid:8080", "http://[::ffff:127.0.0.1]:8080", "http://example.invalid"]) {
      expect(createWeKnoraUpstream(envFor(url), "isolated"), url).toBeNull()
    }
  })

  it("地址只能是 origin：带路径、查询串、片段或用户信息都无效", () => {
    for (const url of [
      "https://kb.example.invalid/api", "https://kb.example.invalid/api/", "https://kb.example.invalid?x=1", "https://kb.example.invalid/#top",
      "https://someone:placeholder@kb.example.invalid", "https://someone@kb.example.invalid",
    ]) {
      expect(createWeKnoraUpstream(envFor(url), "shared"), url).toBeNull()
    }
    // 末尾的斜杠与大小写不改变 origin。
    expect(createWeKnoraUpstream(envFor("HTTPS://KB.EXAMPLE.INVALID/"), "shared")).not.toBeNull()
  })

  it("地址内部的空白与控制字符无效；两端的空白可以容忍", () => {
    for (const url of ["https://kb.example.invalid/a b", "https://kb.\texample.invalid", "https://kb.example.invalid\n.evil", "https://kb example.invalid"]) {
      expect(createWeKnoraUpstream(envFor(url), "shared"), url).toBeNull()
    }
    expect(createWeKnoraUpstream(envFor("  https://kb.example.invalid  "), "shared")).not.toBeNull()
  })

  it("两把密钥必须不同，且只含可见 ASCII（不含空白与控制字符）", () => {
    const key = WEKNORA_ENV_KEYS.privateApiKey
    for (const value of [PRIVATE_KEY + " ", " " + PRIVATE_KEY, PRIVATE_KEY + "\n", "a".repeat(513), "synthetic\tkey", "synthetic\nkey", "密钥不是ASCII"]) {
      expect(createWeKnoraUpstream(envFor(HTTPS_ORIGIN, { [key]: value }), "shared"), JSON.stringify(value)).toBeNull()
    }
    expect(createWeKnoraUpstream(envFor(HTTPS_ORIGIN, { [key]: SHARED_KEY }), "shared")).toBeNull()
    expect(createWeKnoraUpstream(envFor(HTTPS_ORIGIN, { [key]: "another-synthetic-private-key" }), "shared")).not.toBeNull()
  })

  it("两个向量模型 ID 都必填，且只含可见 ASCII", () => {
    for (const name of [WEKNORA_ENV_KEYS.privateEmbeddingModelId, WEKNORA_ENV_KEYS.sharedEmbeddingModelId]) {
      for (const value of ["", " ", "model id", "model\tid", "m".repeat(129)]) {
        expect(createWeKnoraUpstream(envFor(HTTPS_ORIGIN, { [name]: value }), "shared"), `${name}=${JSON.stringify(value)}`).toBeNull()
      }
    }
    // 两个库可以共用同一个模型。
    expect(createWeKnoraUpstream(envFor(HTTPS_ORIGIN, { [WEKNORA_ENV_KEYS.sharedEmbeddingModelId]: PRIVATE_MODEL }), "shared")).not.toBeNull()
  })

  it("workspaceOrigin 是规范 origin：小写主机、省略默认端口、去掉末尾斜杠与两端空白", () => {
    expect(createWeKnoraUpstream(envFor("  HTTPS://KB.Example.Invalid:443/  "), "shared")!.workspaceOrigin).toBe("https://kb.example.invalid")
    expect(createWeKnoraUpstream(envFor("https://kb.example.invalid:8443"), "shared")!.workspaceOrigin).toBe("https://kb.example.invalid:8443")
    expect(createWeKnoraUpstream(envFor("http://127.0.0.1:4180/"), "isolated")!.workspaceOrigin).toBe("http://127.0.0.1:4180")
    expect(createWeKnoraUpstream(envFor("http://[::1]:4180"), "isolated")!.workspaceOrigin).toBe("http://[::1]:4180")
  })
})

describe("作用域与请求头", () => {
  it("所有接口都只带 X-API-Key；个人库与共享库各用自己的密钥，不带 Cookie、Authorization、X-Tenant-ID", async () => {
    const fake = await startFake()
    const kb = uid(900)
    const doc = uid(901)
    fake.state.docs.push(knowledge(901, kb))
    fake.state.files.set(doc, Buffer.from("%PDF-1.4 synthetic"))
    const upstream = client(fake)
    for (const kind of ["private", "shared"] as const satisfies KnowledgeKind[]) {
      await upstream.createLibrary(kind, "SMBot-synthetic")
      await upstream.listDocuments(kind, kb)
      await upstream.uploadDocument(kind, kb, `手册-${kind}.pdf`, Buffer.from(`%PDF ${kind}`))
      await upstream.search(kind, kb, "报销")
      await upstream.downloadDocument(kind, doc)
      await upstream.deleteDocument(kind, doc)
      await upstream.probeWorkspace(kind)
    }
    expect(fake.seen).toHaveLength(14)
    for (const sent of fake.seen) {
      expect([PRIVATE_KEY, SHARED_KEY]).toContain(sent.headers["x-api-key"])
      for (const name of ["cookie", "authorization", "proxy-authorization", "x-tenant-id", "referer", "origin"]) {
        expect(sent.headers[name], `${sent.method} ${sent.path} 带了 ${name}`).toBeUndefined()
      }
    }
    const keysOf = (from: number, count: number) => fake.seen.slice(from, from + count).map((sent) => sent.headers["x-api-key"])
    expect(keysOf(0, 7)).toEqual(Array<string>(7).fill(PRIVATE_KEY))
    expect(keysOf(7, 7)).toEqual(Array<string>(7).fill(SHARED_KEY))
  })

  it("不带正文的请求只有 accept、host、connection 与 x-api-key 四个请求头", async () => {
    const fake = await startFake()
    const upstream = client(fake)
    await upstream.listDocuments("private", uid(1))
    await upstream.deleteDocument("shared", uid(2))
    await upstream.probeWorkspace("shared")
    for (const sent of fake.seen) {
      expect(Object.keys(sent.headers).sort()).toEqual(["accept", "connection", "host", "x-api-key"])
      expect(sent.headers.accept).toBe("application/json")
      expect(sent.headers.host).toBe(`127.0.0.1:${new URL(fake.baseUrl).port}`)
    }
  })

  it("统一工作区显式开启向量、关键词和标准 Wiki，新建与共享共用工作区", async () => {
    const fake = await startFake()
    const upstream = createWeKnoraUpstream({
      SMBOT_WEKNORA_BASE_URL: fake.baseUrl, SMBOT_WEKNORA_API_KEY: PRIVATE_KEY,
      SMBOT_WEKNORA_EMBEDDING_MODEL_ID: PRIVATE_MODEL, SMBOT_WEKNORA_SUMMARY_MODEL_ID: "synthetic-generation",
    }, "isolated")!
    expect(upstream.unified).toBe(true)
    for (const kind of ["private", "shared"] as const) {
      await upstream.createLibrary(kind, "SMBot-1")
      const request = fake.seen.at(-1)!
      expect(request.headers["x-api-key"]).toBe(PRIVATE_KEY)
      expect(JSON.parse(request.body.toString())).toMatchObject({
        type: "document", embedding_model_id: PRIVATE_MODEL, summary_model_id: "synthetic-generation",
        indexing_strategy: { vector_enabled: true, keyword_enabled: true, wiki_enabled: true, graph_enabled: false },
        wiki_config: { auto_generate: true, extraction_granularity: "standard" },
      })
    }
  })

  it("enables the BM25 compatibility option and focused extraction only when requested", async () => {
    const fake = await startFake()
    for (const level of ["focused", "exhaustive", "standard", "unexpected"]) {
      const enabled = level === "focused"
      const up = createWeKnoraUpstream({
        SMBOT_WEKNORA_BASE_URL: fake.baseUrl, SMBOT_WEKNORA_API_KEY: PRIVATE_KEY,
        SMBOT_WEKNORA_EMBEDDING_MODEL_ID: PRIVATE_MODEL, SMBOT_WEKNORA_SUMMARY_MODEL_ID: "synthetic-generation",
        SMBOT_WEKNORA_GENERATE_QUESTIONS: enabled ? "1" : "0",
        SMBOT_WEKNORA_WIKI_GRANULARITY: level,
      }, "isolated")!
      await up.createLibrary("private", "Synthetic")
      const payload = JSON.parse(fake.seen.at(-1)!.body.toString())
      expect(payload.question_generation_config).toEqual(enabled ? { enabled: true, question_count: 1 } : undefined)
      expect(payload.wiki_config.extraction_granularity).toBe(level === "unexpected" ? "standard" : level)
    }
  })

  it("reports only the current Wiki job, not its summary or an older attempt", async () => {
    const wiki = { name: "postprocess.wiki", status: "running" }
    const data = { attempt: 1, latest_attempt: 1, knowledge_id: uid(2),
      trace: { status: "done", children: [{ name: "postprocess", status: "done", children: [wiki] }] } }
    const fake = await startFake(undefined, (_req, res) => sendJson(res, 200, { success: true, data }))
    const read = () => client(fake).timeline!("private", uid(1), uid(2))
    expect((await read()).wikiProgress).toBe("running")
    wiki.status = "pending"
    expect((await read()).wikiProgress).toBe("pending")
    wiki.status = "done"
    expect((await read()).wikiProgress).toBeUndefined()
    wiki.status = "running"
    wiki.name = "postprocess.wiki.summary"
    expect((await read()).wikiProgress).toBeUndefined()
    wiki.name = "postprocess.wiki"
    data.latest_attempt = 2
    expect((await read()).wikiProgress).toBeUndefined()
  })

  it("projects nested processing history without names, model inputs or provider diagnostics", async () => {
    const trace = { status: "failed", children: [{ name: "docreader", status: "failed", duration_ms: 107,
      output: { pages: 7, model: "private" }, error_message: "quota private", children: [{ status: "done", name: "/private/file" }] }] }
    const data = { attempt: 1, latest_attempt: 3, knowledge_id: uid(2), trace }
    const fake = await startFake(undefined, (_req, res) => sendJson(res, 200, { success: true, data }))
    const read = () => client(fake).timeline!("private", uid(1), uid(2), 1)
    const result = await read()
    expect(fake.seen[0]?.query.get("attempt")).toBe("1")
    expect(result.trace.children[0]).toMatchObject({ title: "文档解析", duration: 107, detail: ["页数 7"],
      problem: expect.stringContaining("额度"), children: [{ title: "子任务" }] })
    expect(JSON.stringify(result)).not.toContain("private")
    data.attempt = 2
    await expectCode(read(), "knowledge_unavailable")
    data.attempt = 1
    data.knowledge_id = uid(3)
    await expectCode(read(), "knowledge_unavailable")
  })

  it("updates only the requested fields and checks the response owner", async () => {
    const data = { knowledge_base_id: uid(1), id: uid(2) }
    const fake = await startFake(undefined, (_req, res) => sendJson(res, 200, { success: true, data }))
    const up = client(fake)
    await up.quality!("private", uid(1), uid(2), { action: "metadata", value: {} })
    await up.quality!("private", uid(1), uid(2), { action: "summary", value: "交接" })
    await up.quality!("private", uid(1), uid(2), { action: "regenerate" })
    await up.quality!("private", uid(1), uid(2), { action: "cancel" })
    expect(fake.seen.map(r => JSON.parse(r.body.toString()))).toEqual([{ custom_metadata: {} }, { description: "交接" }, {}, {}])
    expect(fake.seen[2]?.path).toMatch(/regenerate-summary$/)
    expect(fake.seen[3]?.path).toMatch(/cancel-parse$/)
    data.knowledge_base_id = uid(3)
    await expectCode(up.quality!("private", uid(1), uid(2), { action: "regenerate" }), "knowledge_unavailable")
  })

  it("guards wiki writes with the current published version and rejects foreign folders", async () => {
    const page = { slug: "concept/demo", title: "Demo", version: 2, content: "v2", status: "published", knowledge_base_id: uid(1) }
    const fake = await startFake(undefined, (req, res) => {
      if (req.path.includes("folders")) return sendJson(res, 200, { parent_id: "", folders: [
        { id: uid(2), knowledge_base_id: uid(3), name: "Other", path: "Other", parent_id: "", has_children: false },
      ] })
      sendJson(res, 200, req.method === "PUT" ? { ...page, version: 3, content: "v3" } : page)
    })
    const up = client(fake)
    const update = (version: number) => up.wikiAction!("private", uid(1),
      { action: "edit", slug: page.slug, version, title: "Demo", content: "v3" }, () => {})
    await expectCode(update(1), "wiki_conflict")
    expect(fake.seen.every(req => req.method === "GET")).toBe(true)
    await update(2)
    expect(JSON.parse(fake.seen.at(-1)!.body.toString())).toEqual({ title: "Demo", version: 2, content: "v3" })
    await expectCode(up.wikiAction!("private", uid(1), { action: "folders" }, () => {}), "knowledge_unavailable")
  })

  it("checks the wiki grant before sending edits and never returns draft revision content", async () => {
    const page = { slug: "concept/demo", title: "Demo", version: 2, content: "v2", status: "published", knowledge_base_id: uid(1) }
    const fake = await startFake(undefined, (req, res) => sendJson(res, 200, req.path.includes("revisions/")
      ? { total: 1, current_version: 2, revisions: [{ ...page, version: 1, status: "draft", edited_at: "2026-01-01" }] } : page))
    const up = client(fake)
    let checks = 0
    const check = () => { if (++checks === 3) throw new Error("revoked") }
    await expect(up.wikiAction!("private", uid(1), { action: "edit", slug: page.slug, title: "Hello", content: "v3", version: 2 }, check))
      .rejects.toThrow("revoked")
    await expectCode(up.wikiAction!("private", uid(1), { action: "history", slug: page.slug, page: 1, target: 1 }, () => {}), "knowledge_unavailable")
    expect(fake.seen.every(req => req.method === "GET")).toBe(true)
  })

  it("图片重解析只用同工作区的模型，优先视觉模型，普通重试不覆盖配置", async () => {
    const fake = await startFake(undefined, (_req, res) => sendJson(res, 200, {
      success: true, data: { id: uid(6), knowledge_base_id: uid(5) },
    }))
    const env = { SMBOT_WEKNORA_BASE_URL: fake.baseUrl, SMBOT_WEKNORA_API_KEY: PRIVATE_KEY,
      SMBOT_WEKNORA_EMBEDDING_MODEL_ID: PRIVATE_MODEL }
    for (const vision of ["synthetic-vision", undefined]) {
      const u = createWeKnoraUpstream({ ...env, SMBOT_WEKNORA_VLM_MODEL_ID: vision,
        SMBOT_WEKNORA_SUMMARY_MODEL_ID: "synthetic-summary" }, "isolated")!
      await u.reparse!("private", uid(5), uid(6), true)
      expect(JSON.parse(fake.seen.at(-1)!.body.toString()).process_config).toMatchObject({
        enable_multimodel: true, vlm_config: { enabled: true, model_id: vision ?? "synthetic-summary" },
        image_pipeline: "default", image_pipeline_params: { "default.caption_enabled": true, "default.ocr_enabled": true },
      })
      await u.reparse!("private", uid(5), uid(6))
      expect(fake.seen.at(-1)!.body.toString()).toBe("{}")
    }
    await expect(createWeKnoraUpstream(env, "isolated")!.reparse!("private", uid(5), uid(6), true)).rejects.toThrow()
    expect(fake.seen).toHaveLength(4)
  })

  it("新库只在统一工作区显式配置视觉模型时启动图片解析", async () => {
    const fake = await startFake()
    for (const model of [undefined, "invalid id", "synthetic-vision"]) {
      const upstream = createWeKnoraUpstream({
        SMBOT_WEKNORA_BASE_URL: fake.baseUrl, SMBOT_WEKNORA_API_KEY: PRIVATE_KEY,
        SMBOT_WEKNORA_EMBEDDING_MODEL_ID: PRIVATE_MODEL, SMBOT_WEKNORA_VLM_MODEL_ID: model,
      }, "isolated")!
      await upstream.createLibrary("private", "SMBot-1")
      expect(JSON.parse(fake.seen.at(-1)!.body.toString()).vlm_config)
        .toEqual(model === "synthetic-vision" ? { enabled: true, model_id: model } : undefined)
      await upstream.uploadDocument("private", uid(5), "报告.pdf", Buffer.from("%PDF-1.4 " + model))
      const sent = fake.seen.at(-1)!
      const names = parseMultipart(sent.body, sent.headers["content-type"]).map(p => p.name)
      expect(names).toEqual(model === "synthetic-vision" ? ["file"] : ["file", "enable_multimodel"])
    }
  })

  it("画廊按原文页码排序并保留来源、启用状态与图片页码", async () => {
    const fake = await startFake(undefined, (_req, res) => sendJson(res, 200, { success: true, total: 1, data: [
      { id: "chunk#0", knowledge_id: uid(2), url: "local://image.png", is_enabled: true, attrs: { "source.page": 3 } },
    ] }))
    const page = await client(fake).gallery!("private", uid(1), {
      keyword: "", document: uid(2), page: 1, order: "asc", sort: "page", enabled: true,
    })
    expect(JSON.parse(fake.seen.at(-1)!.body.toString())).toMatchObject({
      page_size: 24, knowledge_ids: [uid(2)], sort_order: "asc", sort_by: "builtin:page", is_enabled: true,
    })
    expect(page.images[0]).toMatchObject({ document: uid(2), enabled: true, page: 3 })
  })

  it("网页导入拒绝越库回执，文件目录通过单独的表单字段传输", async () => {
    const fake = await startFake(undefined, (req, res) => {
      sendJson(res, 200, { success: true, data: knowledge(3, req.path.endsWith("/url") ? uid(2) : uid(1)) })
    })
    const up = client(fake)
    await expectCode(up.importWeb!("private", uid(1), "https://example.org/"), "knowledge_unavailable")
    await up.uploadDocument("private", uid(1), "交接.txt", Buffer.from("正文"), "运营/班组")
    expect(fake.seen.at(-1)!.body.toString()).toContain('name="fileName"\r\n\r\n运营/班组/交接.txt\r\n')
    await expect(up.uploadDocument("private", uid(1), "交接.txt", Buffer.from("正文"), "运营/../旧")).rejects.toBeInstanceOf(TypeError)
  })

  it("原文读取包含启用的图片文字和描述，不暴露停用的图片片段", async () => {
    const chunk = { knowledge_base_id: uid(1), knowledge_id: uid(3), is_enabled: true }
    const fake = await startFake(undefined, (_req, res) => sendJson(res, 200, { success: true, page: 1, total: 4, data: [
      { ...chunk, chunk_type: "text", content: "正文" },
      { ...chunk, chunk_type: "image_ocr", content: "Batch 24" },
      { ...chunk, chunk_type: "image_caption", content: "柱状图" },
      { ...chunk, chunk_type: "image_ocr", content: "停用", is_enabled: false },
    ] }))
    const result = await client(fake).chunks!("private", uid(1), uid(3), 1, true)
    expect(fake.seen[0]!.query.getAll("chunk_type")).toEqual(["text", "image_ocr", "image_caption"])
    expect(result.content).toContain("Batch 24")
    expect(result.content).toContain("柱状图")
    expect(result.content).not.toContain("停用")
  })

  it("拒绝其它库的 Wiki、文章和解析片段", async () => {
    const fake = await startFake(undefined, (_req, res) => {
      const foreign = { knowledge_base_id: uid(2), id: uid(3), knowledge_id: uid(3), title: "标题", status: "published",
        slug: "summary/demo", content: "正文", type: "manual", metadata: { content: "正文", version: 1 } }
      sendJson(res, 200, { ...foreign, success: true, data: _req.path.includes("chunks") ? [foreign] : foreign, page: 1, total: 1 })
    })
    const up = client(fake)
    await expectCode(up.wiki!("private", uid(1), 1, "summary/demo"), "knowledge_unavailable")
    await expectCode(up.article!("private", uid(1), uid(3)), "knowledge_unavailable")
    await expectCode(up.chunks!("private", uid(1), uid(3), 1), "knowledge_unavailable")
  })

  it("双工作区对照各自的摘要模型核对绑定，旧共享库不启用 Wiki", async () => {
    const fake = await startFake(undefined, (req, res) => {
      const shared = req.headers["x-api-key"] === SHARED_KEY
      if (req.method === "GET") return sendJson(res, 200, { success: true, data: [
        { id: uid(1), updated_at: NOW, knowledge_count: 1, summary_model_id: "shared-generation" },
      ] })
      sendJson(res, 201, { success: true, data: { id: uid(2), type: "document",
        embedding_model_id: shared ? SHARED_MODEL : PRIVATE_MODEL, summary_model_id: "shared-generation" } })
    })
    const up = createWeKnoraUpstream(envFor(fake.baseUrl, { SMBOT_WEKNORA_SUMMARY_MODEL_ID: "personal-generation" }), "isolated")!
    await up.createLibrary("shared", "SMBot-1")
    expect(JSON.parse(fake.seen[0]!.body.toString())).toEqual({
      name: "SMBot-1", type: "document", embedding_model_id: SHARED_MODEL, summary_model_id: "shared-generation",
    })
    expect((await up.stats!("shared")).get(uid(1))?.generationBound).toBe(true)
    expect((await up.stats!("private")).get(uid(1))?.generationBound).toBe(false)
  })

  it("双工作区共享模型缺失、非法或误填个人模型时拒绝建库，旧库仍可读", async () => {
    const fake = await startFake()
    for (const model of ["", "bad id", "personal-generation"]) {
      const up = createWeKnoraUpstream(envFor(fake.baseUrl, { SMBOT_WEKNORA_SUMMARY_MODEL_ID: "personal-generation",
        SMBOT_WEKNORA_SHARED_SUMMARY_MODEL_ID: model }), "isolated")!
      await expectCode(up.createLibrary("shared", "SMBot-1"), "creation_rejected")
      await up.listDocuments("shared", uid(1))
    }
    expect(fake.seen.map(r => r.method)).toEqual(["GET", "GET", "GET"])
  })

  it("共享库回包缺少请求的摘要模型时不确认创建", async () => {
    const fake = await startFake(undefined, (_req, res) => sendJson(res, 201, { success: true, data: {
      id: uid(1), type: "document", embedding_model_id: SHARED_MODEL, summary_model_id: "",
    } }))
    await expectCode(client(fake).createLibrary("shared", "SMBot-1"), "knowledge_unavailable")
  })

  it("建库使用对应工作区的模型", async () => {
    const fake = await startFake()
    const upstream = client(fake)
    expect(await upstream.createLibrary("private", "  SMBot-个人库  ")).toBe(uid(1))
    expect(await upstream.createLibrary("shared", "SMBot-共享库")).toBe(uid(2))
    const [personal, shared] = fake.seen
    expect(personal!.method).toBe("POST")
    expect(personal!.path).toBe("/api/v1/knowledge-bases")
    expect(personal!.headers["content-type"]).toBe("application/json")
    expect(personal!.headers["content-length"]).toBe(String(personal!.body.length))
    expect(JSON.parse(personal!.body.toString("utf8"))).toEqual({ name: "SMBot-个人库", type: "document", embedding_model_id: PRIVATE_MODEL })
    expect(JSON.parse(shared!.body.toString("utf8"))).toEqual({ name: "SMBot-共享库", type: "document", embedding_model_id: SHARED_MODEL, summary_model_id: "shared-generation" })
  })

  it("文档列表：GET /knowledge-bases/{kb}/knowledge?page=1&page_size=51，不带其他查询参数", async () => {
    const fake = await startFake()
    await client(fake).listDocuments("private", uid(5))
    expect(fake.seen).toHaveLength(1)
    const sent = fake.seen[0]!
    expect(sent.method).toBe("GET")
    expect(sent.path).toBe(`/api/v1/knowledge-bases/${uid(5)}/knowledge`)
    expect([...sent.query.entries()]).toEqual([["page", "1"], ["page_size", "51"]])
    expect(sent.body.length).toBe(0)
  })

  it("检索：POST /api/v1/knowledge-search，只带这一个知识库，match_count=12，rerank 关闭", async () => {
    const fake = await startFake()
    await client(fake).search("shared", uid(5), "  报销流程  ")
    expect(fake.seen).toHaveLength(1)
    const sent = fake.seen[0]!
    expect(sent.method).toBe("POST")
    expect(sent.path).toBe("/api/v1/knowledge-search")
    expect(JSON.parse(sent.body.toString("utf8"))).toEqual({ query: "报销流程", knowledge_base_ids: [uid(5)], match_count: 12, rerank: { enabled: false } })
  })

  it("上传：multipart/form-data，file 字段带文件名与原始字节，enable_multimodel=false，不传 fileName", async () => {
    const fake = await startFake()
    const content = Buffer.concat([Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n"), Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x2d, 0x2d])])
    await client(fake).uploadDocument("private", uid(5), "报销手册.pdf", content)
    expect(fake.seen).toHaveLength(1)
    const sent = fake.seen[0]!
    expect(sent.method).toBe("POST")
    expect(sent.path).toBe(`/api/v1/knowledge-bases/${uid(5)}/knowledge/file`)
    expect(sent.headers["content-type"]).toMatch(/^multipart\/form-data; boundary=smbot-weknora-[0-9a-f]{32}$/)
    expect(sent.headers["content-length"]).toBe(String(sent.body.length))
    const parts = parseMultipart(sent.body, sent.headers["content-type"])
    expect(parts.map((part) => part.name)).toEqual(["file", "enable_multimodel"])
    expect(parts[0]).toMatchObject({ filename: "报销手册.pdf", contentType: "application/octet-stream" })
    expect(Buffer.compare(parts[0]!.content, content)).toBe(0)
    expect(parts[1]).toMatchObject({ filename: undefined, content: Buffer.from("false") })
    expect(sent.body.includes(Buffer.from("fileName"))).toBe(false)
  })

  it("下载与删除按文档 ID 走 /api/v1/knowledge/{id}；下载只要二进制", async () => {
    const fake = await startFake()
    const doc = uid(7)
    fake.state.files.set(doc, Buffer.from("%PDF-1.4 synthetic"))
    const upstream = client(fake)
    expect(await upstream.downloadDocument("private", doc)).toEqual(Buffer.from("%PDF-1.4 synthetic"))
    await upstream.deleteDocument("shared", doc)
    expect(fake.seen.map((sent) => [sent.method, sent.path, sent.headers.accept])).toEqual([
      ["GET", `/api/v1/knowledge/${doc}/download`, "application/octet-stream"],
      ["DELETE", `/api/v1/knowledge/${doc}`, "application/json"],
    ])
  })

  it("工作区探测走 GET /api/v1/auth/me", async () => {
    const fake = await startFake()
    const upstream = client(fake)
    expect(await upstream.probeWorkspace("private")).toBe(String(PRIVATE_TENANT))
    expect(await upstream.probeWorkspace("shared")).toBe(String(SHARED_TENANT))
    expect(fake.seen.map((sent) => [sent.method, sent.path])).toEqual([["GET", "/api/v1/auth/me"], ["GET", "/api/v1/auth/me"]])
  })

  it("非法 ID 在发请求前拒绝，不产生任何请求", async () => {
    const fake = await startFake()
    const upstream = client(fake)
    const bad = ["", " ", "../admin", "a/b", "a?x=1", "a#b", "%2e%2e", "-leading", "_leading", "含中文", "x".repeat(65), "a\r\nb"]
    for (const value of bad) {
      await expect(upstream.listDocuments("private", value)).rejects.toBeInstanceOf(TypeError)
      await expect(upstream.uploadDocument("private", value, "a.pdf", Buffer.from("x"))).rejects.toBeInstanceOf(TypeError)
      await expect(upstream.search("private", value, "q")).rejects.toBeInstanceOf(TypeError)
      await expect(upstream.downloadDocument("private", value)).rejects.toBeInstanceOf(TypeError)
      await expect(upstream.deleteDocument("private", value)).rejects.toBeInstanceOf(TypeError)
    }
    await expect(upstream.downloadDocument("private", 7 as unknown as string)).rejects.toBeInstanceOf(TypeError)
    expect(fake.seen).toHaveLength(0)
  })

  it("其他不合法的调用参数同样在发请求前拒绝", async () => {
    const fake = await startFake()
    const upstream = client(fake)
    const badKind = "team" as KnowledgeKind
    for (const name of ["", "   ", "x".repeat(101), "第一行\n第二行", "tab\tname"]) {
      await expect(upstream.createLibrary("private", name)).rejects.toBeInstanceOf(TypeError)
    }
    for (const filename of ["", "  ", ".", "..", "...", "dir/a.pdf", "dir\\a.pdf", 'a"b.pdf', "a\nb.pdf", `${"长".repeat(256)}.pdf`]) {
      await expect(upstream.uploadDocument("private", uid(1), filename, Buffer.from("x"))).rejects.toBeInstanceOf(TypeError)
    }
    await expect(upstream.uploadDocument("private", uid(1), "a.pdf", "text" as unknown as Buffer)).rejects.toBeInstanceOf(TypeError)
    await expect(upstream.uploadDocument("private", uid(1), "a.pdf", Buffer.alloc(WEKNORA_MAX_UPLOAD_BYTES + 1))).rejects.toBeInstanceOf(TypeError)
    await expect(upstream.search("private", uid(1), "   ")).rejects.toBeInstanceOf(TypeError)
    await expect(upstream.search("private", uid(1), "q".repeat(501))).rejects.toBeInstanceOf(TypeError)
    await expect(upstream.createLibrary(badKind, "x")).rejects.toBeInstanceOf(TypeError)
    await expect(upstream.listDocuments(badKind, uid(1))).rejects.toBeInstanceOf(TypeError)
    await expect(upstream.uploadDocument(badKind, uid(1), "a.pdf", Buffer.from("x"))).rejects.toBeInstanceOf(TypeError)
    await expect(upstream.search(badKind, uid(1), "q")).rejects.toBeInstanceOf(TypeError)
    await expect(upstream.downloadDocument(badKind, uid(1))).rejects.toBeInstanceOf(TypeError)
    await expect(upstream.deleteDocument(badKind, uid(1))).rejects.toBeInstanceOf(TypeError)
    await expect(upstream.probeWorkspace(badKind)).rejects.toBeInstanceOf(TypeError)
    expect(fake.seen).toHaveLength(0)
  })

  it("[::1] 回环地址实际可连", async (context) => {
    const fake = await startFake(undefined, null, "::1").catch((error: unknown) => {
      // 本机没有 IPv6 回环时跳过：这不影响被测逻辑，配置解析已在上面的用例里覆盖。
      if ((error as { code?: string }).code === "EADDRNOTAVAIL") return null
      throw error
    })
    if (fake === null) return context.skip()
    expect(await client(fake).listDocuments("private", uid(1))).toEqual([])
    expect(fake.seen[0]!.headers.host).toMatch(/^\[::1\]:\d+$/)
  })
})

describe("不跟随跳转", () => {
  it.each([301, 302, 303, 307, 308])("上游回 %i 时按不可用处理，跳转目标零请求；建库的跳转不算明确拒绝", async (status) => {
    let landings = 0
    const fake = await startFake(undefined, (req, res) => {
      if (req.path === "/api/v1/landing") {
        landings++
        sendJson(res, 200, { success: true, data: [] })
        return
      }
      // 同源相对地址与跨源绝对地址都不跟随。
      res.writeHead(status, { location: status % 2 === 0 ? "/api/v1/landing" : "http://127.0.0.1:9/elsewhere" })
      res.end()
    })
    const upstream = client(fake)
    const kb = uid(1)
    await expectCode(upstream.createLibrary("private", "SMBot-1"), "knowledge_unavailable")
    await expectCode(upstream.listDocuments("private", kb), "knowledge_unavailable")
    await expectCode(upstream.uploadDocument("private", kb, "a.pdf", Buffer.from("x")), "knowledge_unavailable")
    await expectCode(upstream.search("private", kb, "q"), "knowledge_unavailable")
    await expectCode(upstream.downloadDocument("private", kb), "knowledge_unavailable")
    await expectCode(upstream.deleteDocument("private", kb), "knowledge_unavailable")
    await expectCode(upstream.probeWorkspace("private"), "knowledge_unavailable")
    expect(landings).toBe(0)
    expect(fake.seen).toHaveLength(7)
    expect(fake.seen.every((sent) => sent.headers["x-api-key"] === PRIVATE_KEY && !sent.path.includes("landing") && !sent.path.includes("elsewhere"))).toBe(true)
  })

  it.each([301, 302, 303, 307, 308])("跳转响应带着看起来会成功的正文（%i）同样不算数：状态码先于正文", async (status) => {
    const kb = uid(1)
    const bodies: Record<string, unknown> = {
      "/api/v1/knowledge-bases": { success: true, data: { id: uid(2), type: "document", embedding_model_id: PRIVATE_MODEL } },
      [`/api/v1/knowledge-bases/${kb}/knowledge`]: { success: true, data: [], total: 0, page: 1, page_size: 51 },
      [`/api/v1/knowledge-bases/${kb}/knowledge/file`]: { success: true, data: knowledge(3, kb) },
      "/api/v1/knowledge-search": { success: true, data: [hit(4, kb, uid(3), "x")], meta: { rerank: { result_count: 1 } } },
      "/api/v1/auth/me": {
        success: true, data: { user: { tenant_id: PRIVATE_TENANT }, tenant: { id: PRIVATE_TENANT }, tenant_required: false },
      },
      [`/api/v1/knowledge/${kb}/download`]: "%PDF-1.4",
      [`/api/v1/knowledge/${kb}`]: { success: true, message: "Delete task submitted", data: { task_id: "t" } },
    }
    const fake = await startFake(undefined, (req, res) => {
      const binary = req.path.endsWith("/download")
      const payload = Buffer.from(binary ? String(bodies[req.path]) : JSON.stringify(bodies[req.path]))
      res.writeHead(status, {
        location: "/api/v1/landing", "content-type": binary ? "application/octet-stream" : "application/json; charset=utf-8",
        "content-length": String(payload.length),
      })
      res.end(payload)
    })
    const upstream = client(fake)
    // 每一种接口的正文单独看都是合法的成功回包；因为状态码是跳转，一律不采信，也不会去请求跳转目标。
    await expectCode(upstream.createLibrary("private", "SMBot-1"), "knowledge_unavailable")
    await expectCode(upstream.listDocuments("private", kb), "knowledge_unavailable")
    await expectCode(upstream.uploadDocument("private", kb, "a.pdf", Buffer.from("x")), "knowledge_unavailable")
    await expectCode(upstream.search("private", kb, "q"), "knowledge_unavailable")
    await expectCode(upstream.downloadDocument("private", kb), "knowledge_unavailable")
    await expectCode(upstream.deleteDocument("private", kb), "knowledge_unavailable")
    await expectCode(upstream.probeWorkspace("private"), "knowledge_unavailable")
    expect(fake.seen).toHaveLength(7)
    expect(fake.seen.every((sent) => sent.path !== "/api/v1/landing")).toBe(true)
  })
})

describe("严格投影：文档列表", () => {
  it("only exposes editable custom fields, retaining the previous summary during a refresh", async () => {
    const kb = uid(100)
    const fake = await startFake()
    fake.state.docs.push(
      knowledge(1, kb, { summary_status: "processing", description: "previous", metadata: { content: "private" }, custom_metadata: { 编号: "P-01" } }),
      knowledge(2, kb, { custom_metadata: { broken: { inner: "private" } } }),
    )
    const rows = await client(fake).listDocuments("private", kb)
    expect(rows[0]).toMatchObject({ meta: { 编号: "P-01" }, summaryBusy: true, summary: "previous" })
    expect(rows[1]).toMatchObject({ invalidMeta: true })
    expect(JSON.stringify(rows)).not.toContain("private")
  })

  it("only returns classified failure hints, keeping partial summary failures distinct", async () => {
    const kb = uid(100)
    const fake = await startFake()
    fake.state.docs.push(
      knowledge(1, kb, { parse_status: "failed", error_message: "429 internal-path" }),
      knowledge(2, kb, { parse_status: "failed", error_message: "deadline exceeded internal-path" }),
      knowledge(3, kb, { parse_status: "failed", error_message: "internal-path" }),
      knowledge(4, kb, { summary_status: "failed", error_message: "internal-path" }),
      knowledge(5, kb, { parse_status: "failed", error_message: "Failed to parse: timeout-429-internal-path.pdf" }),
    )
    const rows = await client(fake).listDocuments("private", kb)
    expect(rows.map(r => r.issue)).toEqual(["limit", "timeout", undefined, "summary", "empty"])
    expect(JSON.stringify(rows)).not.toContain("internal-path")
  })

  it("投影文档标识、名称、大小、状态和启用标志；没见过的状态记为 unknown，其余字段丢弃", async () => {
    const kb = uid(100)
    const fake = await startFake()
    fake.state.docs.push(
      knowledge(1, kb),
      knowledge(2, kb, { parse_status: "finalizing", file_name: "流程.docx", title: "流程说明", file_size: 2048, description: "x".repeat(5000) }),
      knowledge(3, kb, { parse_status: "some-future-state", enable_status: "disabled" }),
      knowledge(4, kb, { parse_status: "pending", enable_status: undefined, file_name: "", title: "只有标题", file_size: 0 }),
    )
    expect(await client(fake).listDocuments("private", kb)).toEqual([
      { id: uid(1), name: "手册-1.pdf", size: 1025, updated: new Date(NOW).toISOString(), status: "completed", enabled: true },
      { id: uid(2), name: "流程.docx", size: 2048, updated: new Date(NOW).toISOString(), status: "finalizing", enabled: true },
      { id: uid(3), name: "手册-3.pdf", size: 1027, updated: new Date(NOW).toISOString(), status: "unknown", enabled: false },
      { id: uid(4), name: "只有标题", size: 0, updated: new Date(NOW).toISOString(), status: "pending", enabled: false },
    ])
  })

  it("网页尚无标题时只用站点名，不暴露 URL 参数", async () => {
    const kb = uid(100)
    const fake = await startFake()
    fake.state.docs.push(knowledge(1, kb, { type: "url", title: "", file_name: "", source: "https://www.example.org/guide?q=private" }))
    const docs = await client(fake).listDocuments("private", kb)
    expect(docs[0]).toMatchObject({ web: true, name: "www.example.org" })
    expect(JSON.stringify(docs)).not.toContain("private")
  })

  it("空库返回空数组；恰好 50 份是完整列表", async () => {
    const kb = uid(100)
    const fake = await startFake()
    expect(await client(fake).listDocuments("private", kb)).toEqual([])
    for (let n = 1; n <= WEKNORA_MAX_DOCUMENTS; n++) fake.state.docs.push(knowledge(n, kb))
    expect(await client(fake).listDocuments("private", kb)).toHaveLength(WEKNORA_MAX_DOCUMENTS)
  })

  it.each([
    { label: "文档属于别的知识库", rows: (kb: string) => [knowledge(1, uid(999))], total: 1 },
    { label: "文档缺少 knowledge_base_id", rows: (kb: string) => [{ ...knowledge(1, kb), knowledge_base_id: undefined }], total: 1 },
    { label: "同一页里 ID 重复", rows: (kb: string) => [knowledge(1, kb), knowledge(1, kb)], total: 2 },
    { label: "total 多于 data（没看全）", rows: (kb: string) => [knowledge(1, kb)], total: 2 },
    { label: "total 少于 data", rows: (kb: string) => [knowledge(1, kb), knowledge(2, kb)], total: 1 },
    { label: "多出第 51 份", rows: (kb: string) => Array.from({ length: 51 }, (_, n) => knowledge(n, kb)), total: 51 },
    { label: "total 超过上限", rows: (kb: string) => Array.from({ length: 50 }, (_, n) => knowledge(n, kb)), total: 51 },
    { label: "total 不是整数", rows: (kb: string) => [knowledge(1, kb)], total: 1.5 },
    { label: "total 是字符串", rows: (kb: string) => [knowledge(1, kb)], total: "1" },
    { label: "条目不是对象", rows: (kb: string) => [null], total: 1 },
    { label: "条目缺少 parse_status", rows: (kb: string) => [{ ...knowledge(1, kb), parse_status: undefined }], total: 1 },
    { label: "file_size 是小数", rows: (kb: string) => [knowledge(1, kb, { file_size: 1024.5 })], total: 1 },
    { label: "file_size 是负数", rows: (kb: string) => [knowledge(1, kb, { file_size: -1 })], total: 1 },
    { label: "file_size 是字符串", rows: (kb: string) => [knowledge(1, kb, { file_size: "1024" })], total: 1 },
    { label: "id 为空", rows: (kb: string) => [knowledge(1, kb, { id: "" })], total: 1 },
    { label: "id 带路径字符", rows: (kb: string) => [knowledge(1, kb, { id: "../other" })], total: 1 },
    { label: "file_name 与 title 都为空", rows: (kb: string) => [knowledge(1, kb, { file_name: "", title: "" })], total: 1 },
    { label: "file_name 含控制字符", rows: (kb: string) => [knowledge(1, kb, { file_name: "a\u0000b.pdf" })], total: 1 },
  ])("结构不符时整次失败：$label", async ({ rows, total }) => {
    const kb = uid(100)
    const fake = await startFake(undefined, (req, res) => {
      sendJson(res, 200, { success: true, data: rows(kb), total, page: 1, page_size: 51 })
    })
    await expectCode(client(fake).listDocuments("private", kb), "knowledge_unavailable")
  })

  it.each([
    { label: "success 为 false", body: { success: false, error: { code: "InternalServerError", message: "boom" } } },
    { label: "data 不是数组", body: { success: true, data: { id: uid(1) }, total: 1, page: 1, page_size: 51 } },
    // 回归：空库的合法形态是 []（仓储层经 GORM 得到非 nil 空切片），null 不是这个接口的形态。
    { label: "data 为 null", body: { success: true, data: null, total: 0, page: 1, page_size: 51 } },
    { label: "data 为 null 且 total 不为 0", body: { success: true, data: null, total: 2, page: 1, page_size: 51 } },
    { label: "page 不是 1", body: { success: true, data: [], total: 0, page: 2, page_size: 51 } },
    { label: "page_size 为 0", body: { success: true, data: [], total: 0, page: 1, page_size: 0 } },
    { label: "page_size 不是整数", body: { success: true, data: [], total: 0, page: 1, page_size: "51" } },
    { label: "缺少 total", body: { success: true, data: [], page: 1, page_size: 51 } },
    { label: "顶层是数组", body: [] },
    { label: "顶层是 null", body: null },
  ])("信封不符时整次失败：$label", async ({ body }) => {
    const fake = await startFake(undefined, (_req, res) => sendJson(res, 200, body))
    await expectCode(client(fake).listDocuments("private", uid(1)), "knowledge_unavailable")
  })

  it.each([
    { label: "不是 JSON", respond: (res: ServerResponse) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>登录</html>") } },
    { label: "JSON 被截断", respond: (res: ServerResponse) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"success":true,"data":[') } },
    { label: "空正文", respond: (res: ServerResponse) => { res.writeHead(200, { "content-type": "application/json" }); res.end() } },
    { label: "UTF-8 乱码", respond: (res: ServerResponse) => { res.writeHead(200, { "content-type": "application/json" }); res.end(Buffer.concat([Buffer.from('{"success":true,"data":[],"total":0,"page":1,"page_size":51,"x":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}')])) } },
    { label: "500", respond: (res: ServerResponse) => sendJson(res, 500, { success: false, error: { code: "InternalServerError", message: "secret-detail" } }) },
    { label: "401", respond: (res: ServerResponse) => sendJson(res, 401, { error: "Unauthorized: invalid API key" }) },
    { label: "403", respond: (res: ServerResponse) => sendJson(res, 403, { error: "Forbidden: scope does not allow this operation" }) },
    { label: "404", respond: (res: ServerResponse) => sendJson(res, 404, { success: false, error: { code: "NotFound", message: "secret-detail" } }) },
    { label: "204 无正文", respond: (res: ServerResponse) => { res.writeHead(204); res.end() } },
  ])("状态码或正文不是预期时失败：$label", async ({ respond }) => {
    const fake = await startFake(undefined, (_req, res) => respond(res))
    await expectCode(client(fake).listDocuments("private", uid(1)), "knowledge_unavailable")
  })
})

describe("严格投影：建库、上传、检索、删除、下载", () => {
  it("建库只取 data.id；data.type 不是 document 或向量模型不符时失败", async () => {
    const kb = uid(1)
    const cases: Array<{ label: string; data: unknown; ok: boolean }> = [
      { label: "正常", data: { id: kb, name: "SMBot-1", type: "document", embedding_model_id: PRIVATE_MODEL }, ok: true },
      { label: "多了字段仍只取 id", data: { id: kb, name: "SMBot-1", type: "document", embedding_model_id: PRIVATE_MODEL, vector_store_id: "x", capabilities: {} }, ok: true },
      { label: "向量模型被改写", data: { id: kb, name: "SMBot-1", type: "document", embedding_model_id: "other-model" }, ok: false },
      { label: "类型不是 document", data: { id: kb, name: "SMBot-1", type: "faq", embedding_model_id: PRIVATE_MODEL }, ok: false },
      { label: "缺少 id", data: { name: "SMBot-1", type: "document", embedding_model_id: PRIVATE_MODEL }, ok: false },
      { label: "id 不是合法形态", data: { id: "../kb", name: "SMBot-1", type: "document", embedding_model_id: PRIVATE_MODEL }, ok: false },
      { label: "data 是数组", data: [{ id: kb }], ok: false },
      { label: "data 为 null", data: null, ok: false },
      { label: "缺少 data", data: undefined, ok: false },
    ]
    for (const example of cases) {
      const fake = await startFake(undefined, (_req, res) => sendJson(res, 201, example.data === undefined ? { success: true } : { success: true, data: example.data }))
      const run = client(fake).createLibrary("private", "SMBot-1")
      if (example.ok) expect(await run, example.label).toBe(kb)
      else await expectCode(run, "knowledge_unavailable")
    }
  })

  it("建库回 200 但结构完整时同样接受（以正文为准）", async () => {
    const fake = await startFake(undefined, (_req, res) => sendJson(res, 200, { success: true, data: { id: uid(1), type: "document", embedding_model_id: SHARED_MODEL, summary_model_id: "shared-generation" } }))
    expect(await client(fake).createLibrary("shared", "SMBot-1")).toBe(uid(1))
  })

  it("上传的回包必须 success 且 data 属于目标知识库并带合法 id", async () => {
    const kb = uid(1)
    const cases: Array<{ label: string; body: unknown }> = [
      { label: "文档属于别的知识库", body: { success: true, data: knowledge(1, uid(999)) } },
      { label: "缺少 knowledge_base_id", body: { success: true, data: { ...knowledge(1, kb), knowledge_base_id: undefined } } },
      { label: "缺少 id", body: { success: true, data: { ...knowledge(1, kb), id: undefined } } },
      { label: "success 为 false", body: { success: false, message: "boom" } },
      { label: "data 为 null", body: { success: true, data: null } },
      { label: "空对象", body: {} },
    ]
    for (const example of cases) {
      const fake = await startFake(undefined, (_req, res) => sendJson(res, 200, example.body))
      await expectCode(client(fake).uploadDocument("private", kb, "a.pdf", Buffer.from("x")), "knowledge_unavailable")
    }
  })

  it("检索只取 knowledge_id 与 content；同一文档的多段可以重复出现，其余字段丢弃", async () => {
    const kb = uid(100)
    const fake = await startFake()
    fake.state.hits.push(
      hit(1, kb, uid(9), "第一段"),
      hit(2, kb, uid(9), "第二段", { match_type: "keyword", knowledge_base_id: kb, metadata: { secret: "internal" } }),
      hit(3, kb, uid(10), ""),
    )
    const expected: UpstreamHit[] = [{ documentId: uid(9), content: "第一段" }, { documentId: uid(9), content: "第二段" }, { documentId: uid(10), content: "" }]
    expect(await client(fake).search("private", kb, "q")).toEqual(expected)
  })

  it("空结果的两种合法形态都返回空数组：data 为 []，或 data 为 null 且 result_count 为 0", async () => {
    // 默认契约：召回为空，上游返回非 nil 的空切片。
    const empty = await startFake()
    expect(await client(empty).search("private", uid(100), "没有结果")).toEqual([])
    // rerank 或合并淘汰了全部候选：上游的 MergeResult 保持 nil，序列化成 null，result_count 为 0。
    const nullData = await startFake(undefined, (_req, res) => sendJson(res, 200, {
      success: true, data: null,
      meta: { rerank: { applied: false, outcome: "all_below_threshold", threshold: 0.5, effective_threshold: 0.5, top_score: 0, candidate_count: 3, result_count: 0 } },
    }))
    expect(await client(nullData).search("private", uid(100), "q")).toEqual([])
  })

  it.each([
    { label: "data 为 null 但 result_count 不为 0", body: { success: true, data: null, meta: { rerank: { result_count: 2 } } } },
    { label: "data 为 null 且没有 meta", body: { success: true, data: null } },
    { label: "data 为 null 且没有 rerank 诊断", body: { success: true, data: null, meta: {} } },
    { label: "data 为 null 且 result_count 不是数字", body: { success: true, data: null, meta: { rerank: { result_count: "0" } } } },
    { label: "data 为 [] 但 result_count 不为 0", body: { success: true, data: [], meta: { rerank: { result_count: 2 } } } },
  ])("空结果形态不符即失败：$label", async ({ body }) => {
    const fake = await startFake(undefined, (_req, res) => sendJson(res, 200, body))
    await expectCode(client(fake).search("private", uid(1), "q"), "knowledge_unavailable")
  })

  it("result_count 与条数不一致时失败；没有 meta 时不做这项核对", async () => {
    const kb = uid(1)
    const mismatch = await startFake(undefined, (_req, res) => sendJson(res, 200, { success: true, data: [hit(1, kb, uid(9), "x")], meta: { rerank: { result_count: 2 } } }))
    await expectCode(client(mismatch).search("private", kb, "q"), "knowledge_unavailable")
    const noMeta = await startFake(undefined, (_req, res) => sendJson(res, 200, { success: true, data: [hit(1, kb, uid(9), "x")] }))
    expect(await client(noMeta).search("private", kb, "q")).toEqual([{ documentId: uid(9), content: "x" }])
  })

  it.each([
    { label: "命中缺少 knowledge_base_id", build: (kb: string) => [{ ...hit(1, kb, uid(9), "x"), knowledge_base_id: undefined }] },
    { label: "命中属于别的知识库", build: (kb: string) => [hit(1, kb, uid(9), "x"), hit(2, uid(999), uid(9), "y")] },
    { label: "命中缺少 knowledge_id", build: (kb: string) => [{ ...hit(1, kb, uid(9), "x"), knowledge_id: undefined }] },
    { label: "content 不是字符串", build: (kb: string) => [hit(1, kb, uid(9), "x", { content: { text: "x" } })] },
    { label: "命中不是对象", build: (kb: string) => ["x"] },
    { label: "超过 12 条", build: (kb: string) => Array.from({ length: WEKNORA_MAX_SEARCH_HITS + 1 }, (_, n) => hit(n, kb, uid(9), `第${n}段`)) },
  ])("检索结果结构不符时整次失败：$label", async ({ build }) => {
    const kb = uid(100)
    const fake = await startFake(undefined, (_req, res) => sendJson(res, 200, { success: true, data: build(kb), meta: {} }))
    await expectCode(client(fake).search("private", kb, "q"), "knowledge_unavailable")
  })

  it("检索信封不符（data 不是数组、success 为 false、400）时失败", async () => {
    for (const body of [{ success: true, data: { results: [] }, meta: {} }, { success: false, error: { code: "BadRequest", message: "Query content cannot be empty" } }]) {
      const fake = await startFake(undefined, (_req, res) => sendJson(res, 200, body))
      await expectCode(client(fake).search("private", uid(1), "q"), "knowledge_unavailable")
    }
    const fake = await startFake(undefined, (_req, res) => sendJson(res, 400, { success: false, error: { code: "BadRequest", message: "x" } }))
    await expectCode(client(fake).search("private", uid(1), "q"), "knowledge_unavailable")
  })

  it("核对上游库标识再清理，拒绝误删、假成功和非契约的 404", async () => {
    const id = uid(1)
    const name = "SMBot-" + uid(2)
    const calls: string[] = []
    let marker = "other"
    let status = 200
    let success = false
    const fake = await startFake(undefined, (req, res) => {
      calls.push(req.method + " " + req.path)
      sendJson(res, status, req.method === "GET" ? { success: true, data: { id, name: marker } } : { success })
    })
    const remove = () => client(fake).deletePrivateLibrary(id, name)
    await expectCode(remove(), "knowledge_unavailable")
    expect(calls).toEqual(["GET /api/v1/knowledge-bases/" + id])
    marker = name
    status = 404
    await expectCode(remove(), "knowledge_unavailable")
    status = 200
    await expectCode(remove(), "knowledge_unavailable")
    success = true
    await remove()
    expect(calls.slice(-2)).toEqual(["GET /api/v1/knowledge-bases/" + id, "DELETE /api/v1/knowledge-bases/" + id])
    const gone = await startFake(undefined, (_req, res) => sendJson(res, 404, { success: false, error: { code: "NOT_FOUND" } }))
    await client(gone).deletePrivateLibrary(id, name)
  })

  it("删除只认 success=true：任务已提交的回包才算成功", async () => {
    const ok = await startFake()
    await client(ok).deleteDocument("private", uid(1))
    for (const body of [{ success: false, message: "One or more knowledge entries not found" }, { message: "Delete task submitted" }, {}, null]) {
      const fake = await startFake(undefined, (_req, res) => sendJson(res, 200, body))
      await expectCode(client(fake).deleteDocument("private", uid(1)), "knowledge_unavailable")
    }
    const missing = await startFake(undefined, (_req, res) => sendJson(res, 404, { success: false, error: { code: "NotFound", message: "Knowledge not found" } }))
    await expectCode(client(missing).deleteDocument("private", uid(1)), "knowledge_unavailable")
  })

  it.each([
    { label: "JSON 错误包装", status: 200, headers: { "content-type": "application/json; charset=utf-8" }, payload: Buffer.from('{"success":false}') },
    { label: "登录页", status: 200, headers: { "content-type": "text/html; charset=utf-8" }, payload: Buffer.from("<html>登录</html>") },
    { label: "空正文且类型是 JSON", status: 200, headers: { "content-type": "application/json" }, payload: Buffer.alloc(0) },
    { label: "404", status: 404, headers: { "content-type": "application/json" }, payload: Buffer.from('{"success":false}') },
    // 上游下载固定回 application/octet-stream；其他成功类型说明回的不是这个接口的文件内容。
    { label: "真实 MIME 的 PDF", status: 200, headers: { "content-type": "application/pdf" }, payload: Buffer.from("%PDF-1.4") },
    { label: "text/plain", status: 200, headers: { "content-type": "text/plain" }, payload: Buffer.from("plain") },
    { label: "缺少 content-type", status: 200, headers: {}, payload: Buffer.from("%PDF-1.4") },
  ])("下载回的不是文件内容时失败：$label", async ({ status, headers, payload }) => {
    const fake = await startFake(undefined, (_req, res) => {
      res.writeHead(status, { ...headers, "content-length": String(payload.length) })
      res.end(payload)
    })
    await expectCode(client(fake).downloadDocument("private", uid(1)), "knowledge_unavailable")
  })

  it("下载只认 application/octet-stream（忽略参数与大小写）：空文件与二进制都原样返回", async () => {
    const doc = uid(1)
    const bytes = Buffer.from([0x00, 0xff, 0x0d, 0x0a])
    for (const type of ["application/octet-stream", "application/octet-stream; charset=binary", "Application/Octet-Stream"]) {
      const fake = await startFake(undefined, (_req, res) => { res.writeHead(200, { "content-type": type }); res.end(bytes) })
      expect(await client(fake).downloadDocument("private", doc), type).toEqual(bytes)
    }
    const empty = await startFake(undefined, (_req, res) => { res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "0" }); res.end() })
    expect(await client(empty).downloadDocument("private", doc)).toEqual(Buffer.alloc(0))
  })
})

describe("结局分类", () => {
  it.each([401, 403])("建库遇到 %i 是明确拒绝（creation_rejected），不管正文是什么", async (status) => {
    for (const payload of [
      Buffer.from('{"error":"Unauthorized: invalid API key"}'),
      Buffer.from("<html>企业统一登录</html>"),
      Buffer.alloc(0),
    ]) {
      const fake = await startFake(undefined, (_req, res) => { res.writeHead(status, { "content-length": String(payload.length) }); res.end(payload) })
      await expectCode(client(fake).createLibrary("private", "SMBot-1"), "creation_rejected")
    }
  })

  it.each([400, 404, 405, 409, 413, 422, 429, 500, 502, 503, 504])("建库遇到 %i 保持未确认（knowledge_unavailable），预留不释放", async (status) => {
    // 409 的正文是上游对平台密钥的 TENANT_REQUIRED，不是重复。
    const fake = await startFake(undefined, (_req, res) => sendJson(res, status, { success: false, error: { code: "X", message: "secret-detail" } }))
    await expectCode(client(fake).createLibrary("private", "SMBot-1"), "knowledge_unavailable")
  })

  it.each([400, 401, 403, 404, 413, 500, 503])("上传遇到 %i 不是重复（knowledge_unavailable）", async (status) => {
    const fake = await startFake(undefined, (_req, res) => sendJson(res, status, { success: false, error: { code: "X", message: "secret-detail" } }))
    await expectCode(client(fake).uploadDocument("private", uid(1), "a.pdf", Buffer.from("x")), "knowledge_unavailable")
  })

  it("上传遇到 409：正文是 duplicate_file 才算重复", async () => {
    const duplicate = await startFake(undefined, (_req, res) => sendJson(res, 409, {
      success: false, message: "File already exists: a.pdf", data: knowledge(1, uid(1)), code: "duplicate_file",
    }))
    await expectCode(client(duplicate).uploadDocument("private", uid(1), "a.pdf", Buffer.from("x")), "duplicate_file")
    const notDuplicate: Array<[string, unknown]> = [
      ["平台密钥的 TENANT_REQUIRED", { error: "Workspace required: platform API keys must send X-Tenant-ID", code: "TENANT_REQUIRED" }],
      ["别的重复种类", { success: false, code: "duplicate_url" }],
      ["只有文案没有 code", { success: false, message: "File already exists: a.pdf" }],
      ["code 对但 success 不对", { success: true, code: "duplicate_file" }],
      ["空正文", undefined],
    ]
    for (const [label, body] of notDuplicate) {
      const fake = await startFake(undefined, (_req, res) => {
        if (body === undefined) { res.writeHead(409); res.end() } else sendJson(res, 409, body)
      })
      const error = await expectCode(client(fake).uploadDocument("private", uid(1), "a.pdf", Buffer.from("x")), "knowledge_unavailable")
      expect(error.code, label).toBe("knowledge_unavailable")
    }
  })

  it("按上游判重规则：字节与扩展名都相同才是重复；同名不同内容、同内容不同扩展名都可以再传", async () => {
    const kb = uid(1)
    const fake = await startFake()
    const upstream = client(fake)
    await upstream.uploadDocument("private", kb, "手册.pdf", Buffer.from("same-bytes"))
    await expectCode(upstream.uploadDocument("private", kb, "手册.pdf", Buffer.from("same-bytes")), "duplicate_file")
    await upstream.uploadDocument("private", kb, "手册.pdf", Buffer.from("other-bytes"))
    await upstream.uploadDocument("private", kb, "手册.txt", Buffer.from("same-bytes"))
    await upstream.uploadDocument("private", kb, "别名.pdf", Buffer.from("same-bytes-2"))
    expect(fake.state.docs.filter((doc) => doc.knowledge_base_id === kb)).toHaveLength(4)
  })

  it("创建与写入不重试：一次调用最多一个请求", async () => {
    let uploads = 0
    const fake = await startFake(undefined, (req, res) => {
      if (req.path.endsWith("/knowledge/file")) { uploads++; sendJson(res, 503, { success: false, error: { code: "X", message: "secret-detail" } }); return }
      sendJson(res, 500, { success: false, error: { code: "X", message: "secret-detail" } })
    })
    const upstream = client(fake)
    await expectCode(upstream.createLibrary("private", "SMBot-1"), "knowledge_unavailable")
    await expectCode(upstream.uploadDocument("private", uid(1), "a.pdf", Buffer.from("x")), "knowledge_unavailable")
    expect(uploads).toBe(1)
    expect(fake.seen).toHaveLength(2)
  })

  it("错误里只有固定的 code 与文案：不含地址、密钥、上游正文或底层异常，也没有 cause", async () => {
    const detail = "secret-detail-/var/lib/weknora/内部路径.pdf"
    const fake = await startFake(undefined, (req, res) => {
      if (req.path === "/api/v1/auth/me") { sendJson(res, 409, { error: `Workspace required ${detail}`, code: "TENANT_REQUIRED" }); return }
      if (req.path.endsWith("/download")) { res.writeHead(200, { "content-type": "text/html" }); res.end(`<html>${detail}</html>`); return }
      if (req.method === "DELETE") { res.writeHead(200, { "content-length": "50" }); res.end("{}"); return }
      sendJson(res, 500, { success: false, error: { code: "InternalServerError", message: `${detail} ${PRIVATE_KEY}` } })
    })
    const upstream = client(fake)
    const kb = uid(1)
    const texts = [
      await errorTexts(() => upstream.createLibrary("private", "SMBot-1")),
      await errorTexts(() => upstream.listDocuments("private", kb)),
      await errorTexts(() => upstream.uploadDocument("private", kb, "a.pdf", Buffer.from("x"))),
      await errorTexts(() => upstream.search("private", kb, "q")),
      await errorTexts(() => upstream.downloadDocument("private", kb)),
      await errorTexts(() => upstream.deleteDocument("private", kb)),
      await errorTexts(() => upstream.probeWorkspace("private")),
    ].join("\n")
    for (const secret of [PRIVATE_KEY, SHARED_KEY, PRIVATE_MODEL, SHARED_MODEL, detail, "secret-detail", fake.baseUrl, "127.0.0.1", "/api/v1/", "TENANT_REQUIRED"]) {
      expect(texts.includes(secret), `错误里出现了 ${secret}`).toBe(false)
    }
    const error = new UpstreamError("knowledge_unavailable")
    expect(Object.keys(error).sort()).toEqual(["code", "name"])
    expect(error).not.toHaveProperty("cause")
    expect(error.name).toBe("UpstreamError")
    expect(new UpstreamError("duplicate_file").message).not.toBe(new UpstreamError("knowledge_unavailable").message)
    expect(new UpstreamError("creation_rejected").message).not.toBe(new UpstreamError("knowledge_unavailable").message)
  })
})

describe("字节上限", () => {
  it("JSON 正文超过 4 MiB 即失败；50 份带长描述的文档仍然完整返回", async () => {
    const kb = uid(100)
    const oversized = await startFake(undefined, (_req, res) => sendJson(res, 200, { success: true, data: [], total: 0, page: 1, page_size: 51, padding: "x".repeat(4 * MIB + 1) }))
    await expectCode(client(oversized).listDocuments("private", kb), "knowledge_unavailable")
    const large = await startFake()
    for (let n = 1; n <= WEKNORA_MAX_DOCUMENTS; n++) large.state.docs.push(knowledge(n, kb, { description: "y".repeat(60_000) }))
    expect(await client(large).listDocuments("private", kb)).toHaveLength(WEKNORA_MAX_DOCUMENTS)
  })

  it("下载最多 10 MiB：恰好 10 MiB 原样返回，多 1 字节即失败且不返回半截数据", async () => {
    const doc = uid(1)
    const exact = Buffer.alloc(WEKNORA_MAX_DOWNLOAD_BYTES, 0x5a)
    const over = Buffer.alloc(WEKNORA_MAX_DOWNLOAD_BYTES + 1, 0x5a)
    const serve = (payload: Buffer, headers: Record<string, string>) => startFake(undefined, (_req, res) => { res.writeHead(200, headers); res.end(payload) })
    const justFits = await serve(exact, { "content-type": "application/octet-stream", "content-length": String(exact.length) })
    expect((await client(justFits).downloadDocument("private", doc)).equals(exact)).toBe(true)
    // 分块传输（没有 Content-Length）与带 Content-Length 的超限各验一次。
    const chunkedOver = await serve(over, { "content-type": "application/octet-stream" })
    await expectCode(client(chunkedOver).downloadDocument("private", doc), "knowledge_unavailable")
    const declaredOver = await serve(over, { "content-type": "application/octet-stream", "content-length": String(over.length) })
    await expectCode(client(declaredOver).downloadDocument("private", doc), "knowledge_unavailable")
    // Content-Length 声明超限时不读正文。
    const lying = await startFake(undefined, (_req, res) => { res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(WEKNORA_MAX_DOWNLOAD_BYTES + 1) }); res.write("%PDF"); })
    await expectCode(client(lying).downloadDocument("private", doc), "knowledge_unavailable")
    // 失败不影响下一次使用。
    expect((await client(justFits).downloadDocument("private", doc)).length).toBe(WEKNORA_MAX_DOWNLOAD_BYTES)
  })

  it("上传最多 10 MiB：恰好 10 MiB 发出，多 1 字节在本地拒绝", async () => {
    const fake = await startFake()
    const upstream = client(fake)
    await upstream.uploadDocument("private", uid(1), "a.pdf", Buffer.alloc(WEKNORA_MAX_UPLOAD_BYTES))
    expect(fake.state.docs).toHaveLength(1)
    expect(fake.state.docs[0]!.file_size).toBe(WEKNORA_MAX_UPLOAD_BYTES)
    await expect(upstream.uploadDocument("private", uid(1), "b.pdf", Buffer.alloc(WEKNORA_MAX_UPLOAD_BYTES + 1))).rejects.toBeInstanceOf(TypeError)
    expect(fake.seen).toHaveLength(1)
  })
})

describe("时限", () => {
  it("上游不回响应头时在时限内失败", async () => {
    const fake = await startFake(undefined, () => {})
    const started = Date.now()
    await expectCode(client(fake, { requestTimeoutMs: 150 }).listDocuments("private", uid(1)), "knowledge_unavailable")
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(100)
    expect(elapsed).toBeLessThan(3000)
  })

  it("响应头已到、正文迟迟不结束（慢速滴答）同样在时限内失败", async () => {
    const fake = await startFake(undefined, (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.write('{"success":true,"data":[')
      const drip = setInterval(() => res.write(" "), 20)
      res.on("close", () => clearInterval(drip))
    })
    await expectCode(client(fake, { requestTimeoutMs: 200 }).listDocuments("private", uid(1)), "knowledge_unavailable")
  })

  it("正文被截断（与 Content-Length 不符）时失败", async () => {
    const fake = await startFake(undefined, (_req, res) => { res.writeHead(200, { "content-type": "application/json", "content-length": "200" }); res.write('{"success":true'); res.destroy() })
    await expectCode(client(fake).listDocuments("private", uid(1)), "knowledge_unavailable")
  })

  it("连接被拒绝、连接被重置都按不可用处理", async () => {
    const reserved = http.createServer()
    await new Promise<void>((resolve) => reserved.listen(0, "127.0.0.1", resolve))
    const { port } = reserved.address() as AddressInfo
    await new Promise<void>((resolve) => reserved.close(() => resolve()))
    const refused = createWeKnoraUpstream(envFor(`http://127.0.0.1:${port}`), "isolated")!
    await expectCode(refused.listDocuments("private", uid(1)), "knowledge_unavailable")

    let reset = 0
    const fake = await startFake(undefined, (_req, res) => { reset++; res.socket?.destroy() })
    await expectCode(client(fake).listDocuments("private", uid(1)), "knowledge_unavailable")
    expect(reset).toBe(1)
  })

  it("下载使用单独的时限", async () => {
    const fake = await startFake(undefined, (_req, res) => { res.writeHead(200, { "content-type": "application/octet-stream" }); res.write("%PDF") })
    const upstream = client(fake, { requestTimeoutMs: 50, downloadTimeoutMs: 250 })
    const started = Date.now()
    await expectCode(upstream.downloadDocument("private", uid(1)), "knowledge_unavailable")
    expect(Date.now() - started).toBeGreaterThanOrEqual(200)
  })

  it("时限配置不合法时回退到默认值，而不是让请求同步出错", async () => {
    const fake = await startFake()
    for (const requestTimeoutMs of [0, -1, 1.5, Number.NaN, 2 ** 32]) {
      expect(await client(fake, { requestTimeoutMs }).listDocuments("private", uid(1))).toEqual([])
    }
    for (const options of [null, "fast", 5]) {
      const configured = createWeKnoraUpstream(envFor(fake.baseUrl), "isolated", options as unknown as WeKnoraUpstreamOptions)!
      expect(await configured.listDocuments("private", uid(1))).toEqual([])
    }
    expect(await createWeKnoraUpstream(null as unknown as NodeJS.ProcessEnv, "isolated")).toBeNull()
  })
})

describe("工作区探测", () => {
  it("两把密钥各自返回所属工作区", async () => {
    const fake = await startFake()
    const upstream = client(fake)
    expect(await upstream.probeWorkspace("private")).toBe(String(PRIVATE_TENANT))
    expect(await upstream.probeWorkspace("shared")).toBe(String(SHARED_TENANT))
  })

  it.each([409, 401, 403, 500, 404])("上游回 %i 时失败", async (status) => {
    const fake = await startFake(undefined, (_req, res) => sendJson(res, status, { error: "Workspace required: platform API keys must send X-Tenant-ID", code: "TENANT_REQUIRED" }))
    await expectCode(client(fake).probeWorkspace("private"), "knowledge_unavailable")
  })

  it("平台密钥的真实回包（409 + TENANT_REQUIRED）在默认契约下也失败", async () => {
    const fake = await startFake(undefined, (req, res) => {
      if (req.headers["x-api-key"] === PRIVATE_KEY) { sendJson(res, 409, { error: "Workspace required: platform API keys must send X-Tenant-ID", code: "TENANT_REQUIRED" }); return }
      v091(req, res, { docs: [], hits: [], files: new Map(), next: 1 })
    })
    const upstream = client(fake)
    await expectCode(upstream.probeWorkspace("private"), "knowledge_unavailable")
    expect(await upstream.probeWorkspace("shared")).toBe(String(SHARED_TENANT))
  })

  it.each([
    { label: "tenant 为 null、tenant_required 为 true", success: true, data: { user: { tenant_id: 0 }, tenant: null, tenant_required: true } },
    { label: "缺少 tenant", success: true, data: { user: { tenant_id: PRIVATE_TENANT }, tenant_required: false } },
    { label: "tenant_required 不是 false", success: true, data: { user: { tenant_id: PRIVATE_TENANT }, tenant: { id: PRIVATE_TENANT }, tenant_required: "false" } },
    { label: "tenant.id 是字符串", success: true, data: { user: { tenant_id: PRIVATE_TENANT }, tenant: { id: String(PRIVATE_TENANT) }, tenant_required: false } },
    { label: "tenant.id 为 0", success: true, data: { user: { tenant_id: 0 }, tenant: { id: 0 }, tenant_required: false } },
    { label: "tenant.id 超出安全整数", success: true, data: { user: { tenant_id: 2 ** 53 }, tenant: { id: 2 ** 53 }, tenant_required: false } },
    { label: "tenant.id 是小数", success: true, data: { user: { tenant_id: 7.5 }, tenant: { id: 7.5 }, tenant_required: false } },
    { label: "user.tenant_id 与 tenant.id 不一致", success: true, data: { user: { tenant_id: SHARED_TENANT }, tenant: { id: PRIVATE_TENANT }, tenant_required: false } },
    { label: "缺少 user", success: true, data: { tenant: { id: PRIVATE_TENANT }, tenant_required: false } },
    { label: "缺少 data", success: true, data: undefined },
    { label: "data 为 null", success: true, data: null },
    { label: "success 为 false", success: false, data: { tenant: { id: PRIVATE_TENANT }, tenant_required: false, user: { tenant_id: PRIVATE_TENANT } } },
  ])("回包结构不符即失败：$label", async ({ success, data }) => {
    const fake = await startFake(undefined, (_req, res) => sendJson(res, 200, data === undefined ? { success } : { success, data }))
    await expectCode(client(fake).probeWorkspace("private"), "knowledge_unavailable")
  })

  it("正文不是 JSON 时失败", async () => {
    const fake = await startFake(undefined, (_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html></html>") })
    await expectCode(client(fake).probeWorkspace("private"), "knowledge_unavailable")
  })
})

/** 合成证书夹具需要本机 openssl；找不到时跳过真实 TLS 用例。 */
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

describe("HTTPS 传输", () => {
  it.skipIf(!OPEN_SSL)("每次请求显式要求证书与主机名校验：环境开关为 0 时未受信任的证书仍被拒绝；受信任时按契约工作", async () => {
    const tls = createSyntheticTls()
    try {
      const fake = await startFake({ cert: tls.cert, key: tls.key })
      const upstream = client(fake)
      expect(fake.baseUrl).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/)
      // 同一个 https 回环地址在 isolated 与 shared 下都可用。
      expect(createWeKnoraUpstream(envFor(fake.baseUrl), "isolated")).not.toBeNull()
      await withTlsSwitchOff(async () => {
        // 对照：显式信任这张合成证书的请求可以连通，说明下面被拒绝的原因确实是证书校验。
        const trusted = await new Promise<number | null>((resolve) => {
          const control = https.get({
            host: "127.0.0.1", port: Number(new URL(fake.baseUrl).port), path: "/api/v1/auth/me", agent: false, ca: tls.ca,
            rejectUnauthorized: true, minVersion: "TLSv1.2", headers: { "x-api-key": PRIVATE_KEY },
          }, (res) => {
            res.resume()
            res.on("end", () => resolve(res.statusCode ?? null))
          }).on("error", () => resolve(null))
        })
        expect(trusted).toBe(200)
        // 上面的对照请求也被合成上游记了下来，从这里起只统计被测客户端发出的请求。
        fake.seen.length = 0
        // 生产传输使用系统默认信任库，这张合成证书不在其中：请求到不了应用层，密钥也不会发出。
        const error = await expectCode(upstream.listDocuments("private", uid(1)), "knowledge_unavailable")
        expect(error.message).not.toMatch(/certificate|self[- ]signed|UNABLE_TO_VERIFY/i)
        expect(fake.seen).toHaveLength(0)
        // 只在这一步把合成 CA 交给生产传输当信任锚：生产代码给出的请求选项原样保留，只多一个 ca。
        const original = https.request
        const seenOptions: https.RequestOptions[] = []
        const relay = (options: https.RequestOptions, callback: (res: http.IncomingMessage) => void) => {
          seenOptions.push(options)
          return original({ ...options, ca: tls.ca }, callback)
        }
        const spy = vi.spyOn(https, "request").mockImplementation(relay as unknown as typeof https.request)
        try {
          expect(await upstream.listDocuments("private", uid(1))).toEqual([])
          expect(await upstream.probeWorkspace("private")).toBe(String(PRIVATE_TENANT))
        } finally {
          spy.mockRestore()
        }
        expect(seenOptions).toHaveLength(2)
        for (const options of seenOptions) {
          expect(options).toMatchObject({ protocol: "https:", hostname: "127.0.0.1", agent: false, rejectUnauthorized: true, minVersion: "TLSv1.2" })
          expect(options.headers).toEqual({ "x-api-key": PRIVATE_KEY, accept: "application/json" })
          expect(options.signal).toBeInstanceOf(AbortSignal)
        }
        expect(fake.seen).toHaveLength(2)
        expect(fake.seen.every((sent) => sent.headers["x-api-key"] === PRIVATE_KEY)).toBe(true)
      })
    } finally {
      tls.dispose()
    }
  })
})

describe("WeKnora member detail contracts", () => {
  it("binds tags to the requested KB, uses nested pagination and never force deletes", async () => {
    const tag = { id: uid(5), knowledge_base_id: uid(1), name: "产品", knowledge_count: 0, chunk_count: 0 }
    const fake = await startFake(undefined, (req, res) => {
      sendJson(res, 200, { success: true, data: req.method === "GET" ? { total: 1, data: [tag] } : tag })
    })
    const up = client(fake)
    expect(await up.tags!("private", uid(1))).toEqual([{ id: tag.id, name: tag.name, used: false }])
    await up.changeTag!("private", uid(1), tag.id)
    const call = fake.seen.at(-1)!
    expect(call.method).toBe("DELETE")
    expect(call.path).toBe("/api/v1/knowledge-bases/" + uid(1) + "/tags/" + tag.id)
    expect(call.query.has("force")).toBe(false)
    await expectCode(up.tags!("private", uid(2)), "knowledge_unavailable")
    await up.assignTags!("private", { [uid(3)]: [] })
    expect(JSON.parse(fake.seen.at(-1)!.body.toString())).toEqual({ updates: { [uid(3)]: [] } })
  })

  it("sends only storage handles to the KB proxy and rejects active content disguised as images", async () => {
    const fake = await startFake(undefined, (_req, res) => {
      res.writeHead(200, { "content-type": "image/png" })
      res.end("<svg>invalid image</svg>")
    })
    const up = client(fake)
    await expectCode(up.image!("shared", uid(4), "https://example.invalid/image"), "knowledge_unavailable")
    expect(fake.seen).toHaveLength(0)
    await expectCode(up.image!("shared", uid(4), "local://demo/image.png"), "knowledge_unavailable")
    expect(fake.seen[0]!.path).toBe("/api/v1/knowledge-bases/" + uid(4) + "/files")
    expect(fake.seen[0]!.query.get("file_path")).toBe("local://demo/image.png")
    expect(fake.seen[0]!.headers["x-api-key"]).toBe(SHARED_KEY)
  })
})

it("elides draft graph titles, edges and degree counts and validates the draft scope", async () => {
  const fake = await startFake(undefined, (req, res) => {
    if (req.path.endsWith("/graph")) {
      sendJson(res, 200, { nodes: ["published", "draft"].map(slug => ({ title: slug, slug, page_type: "concept", link_count: 1 })),
        edges: [{ source: "published", target: "draft" }], meta: { total: 2, truncated: false } })
    } else sendJson(res, 200, { pages: [{ knowledge_base_id: uid(1), status: "draft", slug: "draft" }], total: 1 })
  })
  const up = client(fake)
  expect(await up.graph!("private", uid(1), "concept/页面", 2)).toEqual({
    nodes: [{ title: "published", slug: "published", type: "concept", count: 0 }], total: 1, truncated: false, edges: [],
  })
  expect(fake.seen[0]!.query.get("center")).toBe("concept/页面")
  expect(fake.seen[1]!.query.get("status")).toBe("draft")
  await expectCode(up.graph!("private", uid(2), "", 1), "knowledge_unavailable")
})
