/**
 * 知识治理（WeKnora 上游接入）候选的隔离浏览器验收预览（手动运行的局部夹具，不是 vitest 用例）。
 *
 * 启动（仓库根目录，先 npm run build 生成 dist/web）：
 *   npx tsx apps/smbot/tests/fixtures/knowledge-preview.ts
 * 停止：运行终端按 Ctrl+C（或 SIGTERM）；关闭链先关平台三个 HTTP 监听，再关本机 WeKnora 桩，
 * 最后删除本次临时目录（KNOWLEDGE_PREVIEW_KEEP_DATA=1 可保留排查）。
 *
 * 隔离保证（对齐 AGENTS.md「独立工作树、运行目录和合成数据自测」）：
 * - 每次从空的 os.tmpdir()/smbot-knowledge-preview-* 目录播种合成数据，不复制真实配置，不读写仓库
 *   eabot_config 与现网 data/；不占用 3111/4080/4081/4082（固定端口属现网，动态分配天然避开，
 *   显式指定时也会被拒绝）；host 一律 127.0.0.1。
 * - 不创建 GatewayClient（不连真实网关）；管理面 hostDiagnostics=false（不做本机端口探测与 PM2 操作）；
 *   回调入口传 { disabled: true }（/send、/review 一律 410）。
 * - 知识治理链路走真实装配：startServers 内部按正式代码 createWeKnoraUpstream(env, mode) 构造生产
 *   适配器，本夹具只通过 admin.env 提供指向回环桩的合成地址与两把合成 API Key——不注入替身、
 *   不绕过适配器。桩按 WeKnora v0.9.1 的线上协议（/tmp/weknora-research 源码）在内存里实现：
 *     GET  /api/v1/auth/me                          X-API-Key 身份与租户（tenant_required:false）
 *     POST /api/v1/knowledge-bases                  建库（201 {success,data:{id,...}}，ID 为 UUID）
 *     GET  /api/v1/knowledge-bases/:id/knowledge    文档分页（{success,data,total,page,page_size}）
 *     POST /api/v1/knowledge-bases/:id/knowledge/file  multipart 上传（字段 file，可选 fileName；
 *                                                    重复文件回 409 duplicate_file；解析异步：
 *                                                    processing → 约 1.2 秒后 completed）
 *     POST /api/v1/knowledge-search                 {query, knowledge_base_ids:[...]}
 *                                                    → {success,data:[{knowledge_id,knowledge_base_id,content,...}]}
 *     GET  /api/v1/knowledge/:id/download           原文件（octet-stream 附件）
 *     DELETE /api/v1/knowledge/:id                  删除（异步任务口径：{success,data:{task_id}}，
 *                                                    约 1.5 秒后真正移除，期间状态 deleting）
 *   两把合成 Key 各对应一个互不可见的内存租户（私人库租户 / 共享库租户），跨租户访问一律 404；
 *   桩只在回环监听、只存内存、不触网、不落盘。multipart 解析为自写的二进制安全解析器（Buffer 定位
 *   边界，只有部件头按 UTF-8 解码），不新增依赖。
 *
 * 固定合成凭证（仅存在于临时目录的 AuthService 种子账号）：
 *   管理员：admin / knowledge-preview-admin（创建共享库、维护成员授权：/api/admin/knowledge/libraries）
 *   成员一：wx990081 / knowledge-preview-member（主动创建个人库 / 上传 / 检索 / 下载 / 删除）
 *   成员二：wx990082 / knowledge-preview-member（验证共享库授权与库间隔离）
 * 成员用户名须符合 normalizePersonId 的 wx\d{6} 口径；两人在预置共享库里分别演示「可管理 / 可读」两档授权。
 * 成员按需创建个人知识库并共享。
 * WeKnora 合成 API Key 只出现在本进程内存与临时目录配置里，不读真实环境，也不打印。
 * 临时目录里另备三份合成 TXT/MD 样例（upload-samples/），供浏览器上传时直接选择。
 *
 * 预置共享演示库（缺省开启，KNOWLEDGE_PREVIEW_SEED_SHARED=0 关闭）：启动后经真实平台 HTTP 接口
 * （登录 → 管理员建共享库并授权 → 成员上传）预置一个名字明显区别于手工创建的共享库，内含一份已完成文档
 * 和一份持续「解析中」的演示文档（桩对文件名含「长解析」的上传永不置为 completed）。它只服务无法在
 * GUI 里挑文件的运行环境：浏览器上传、再建一个共享库、个人库协作的验收路径都不受影响。
 *
 * 端口默认动态分配；可用 KNOWLEDGE_PREVIEW_UI_PORT / _ADMIN_PORT / _CALLBACK_PORT / _WEKNORA_PORT
 * 固定回环端口。前端静态目录优先 KNOWLEDGE_PREVIEW_WEB_DIR，其次 <仓库根>/dist/web。
 */
import { deflateSync } from "node:zlib"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { emptyAccessPolicy, validateAccessPolicy } from "../../src/acl/access-policy.js"
import { AuthService } from "../../src/admin/auth.js"
import { createFeedbackStore } from "../../src/admin/feedback-store.js"
import { loadOrCreateToken } from "../../src/admin/token.js"
import { ConfigLoader } from "../../src/config/loader.js"
import { PRODUCTION_PORTS, type ListenPorts } from "../../src/config/ports.js"
import { startServers } from "../../src/http/server.js"
import { log } from "../../src/logger.js"
import { CONFIG_DIR_NAME } from "../../src/paths.js"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, "../../../..")
const PREVIEW_PREFIX = "smbot-knowledge-preview-"

/** 固定合成值：平台登录账号（管理员由 AuthService 种子创建，成员由夹具追加；成员名须符合 wx\d{6}）。 */
const ADMIN_USER = "admin"
const ADMIN_PASSWORD = "knowledge-preview-admin"
const MEMBER_PASSWORD = "knowledge-preview-member"
const MEMBER_USERS = [
  { username: "wx990081", name: "预览成员一" },
  { username: "wx990082", name: "预览成员二" },
] as const

/** WeKnora 桩的两把合成 API Key 与对应租户：私人库 / 共享库 各一个互不可见的内存租户。 */
const PRIVATE_API_KEY = "wk-preview-private-key"
const SHARED_API_KEY = "wk-preview-shared-key"
const PRIVATE_TENANT_ID = 101
const SHARED_TENANT_ID = 202
const PRIVATE_EMBEDDING_MODEL = "preview-private-embedding"
const SHARED_EMBEDDING_MODEL = "preview-shared-embedding"
/** 上传后模拟 WeKnora 异步解析的时长与删除任务真正生效的时长。 */
const PARSE_DONE_MS = 1200
const DELETE_DONE_MS = 1500
/** 检索命中上限：与生产适配器 WEKNORA_MAX_SEARCH_HITS 一致，超出即整次失败。 */
const SEARCH_HITS_MAX = 12

/** 预置共享演示库（缺省开启；KNOWLEDGE_PREVIEW_SEED_SHARED=0 关闭）：只经真实平台接口种入。 */
const SEED_SHARED_ENABLED = process.env.KNOWLEDGE_PREVIEW_SEED_SHARED !== "0"
const SEED_SHARED_NAME = "预置共享演示库（夹具种入）"
const SEED_SHARED_DESCRIPTION = "预览启动时经真实平台接口预置的合成共享库，可在界面上另行创建新的共享库"
const SEED_SHARED_DONE_FILE = "预置共享排障.txt"
const SEED_SHARED_DONE_BODY = "预置共享演示文档（仅用于知识治理预览验收）。\n关键词：预览排障。\n这份文件由夹具在启动时经成员上传接口写入，用于无法在 GUI 里挑文件的运行环境。\n"
const SEED_SHARED_PROCESSING_FILE = "预置长解析演示.txt"
const SEED_SHARED_PROCESSING_BODY = "预置共享演示文档（仅用于知识治理预览验收）：文件名含「长解析」，桩会让它一直停在解析中。\n"

/** 退出后保留临时目录（默认删除本次预览的合成数据）。 */
const KEEP_PREVIEW_DATA = process.env.KNOWLEDGE_PREVIEW_KEEP_DATA === "1"

/** 上传样例（合成内容，写到临时目录供浏览器文件选择器直接选用；检索词列在启动横幅里）。 */
const UPLOAD_SAMPLES: ReadonlyArray<{ file: string; body: string }> = [
  { file: "排障手册预览.txt", body: "合成排障手册（仅用于知识治理预览验收）。\n关键词：预览排障。\n第一步：确认现象与影响范围；第二步：按手册章节逐项核对；第三步：记录处理结果。\n" },
  { file: "值班交接预览.md", body: "# 合成值班交接（仅用于知识治理预览验收）\n\n关键词：预览交接。\n\n- 早班核对昨日工单\n- 晚班更新交接看板\n" },
  { file: "常见问题预览.txt", body: "合成常见问题（仅用于知识治理预览验收）。\n关键词：预览常见问题。\n问：如何申请权限？答：在平台提交申请单。\n" },
]

// ── WeKnora 协议桩（内存实现，回环监听） ──────────────────────────────────────────

interface StubKnowledgeBase {
  id: string
  tenantId: number
  name: string
  description: string
  embeddingModelId: string
  summaryModelId: string
  createdAt: string
}

// Small synthetic RGB charts for the gallery; no real uploads or image service.
function sampleChart(seed: number) {
  const chunk = (kind: string, value: Buffer) => {
    const data = Buffer.concat([Buffer.from(kind), value])
    let crc = -1
    for (const b of data) {
      crc ^= b
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
    const size = Buffer.alloc(4), check = Buffer.alloc(4)
    size.writeUInt32BE(value.length)
    check.writeUInt32BE((~crc) >>> 0)
    return Buffer.concat([size, data, check])
  }
  const width = 480, height = 270
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header.set([8, 2], 8)
  const pixels = Buffer.alloc(height * (1 + 3 * width))
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const col = Math.floor((x - 36) / 52)
    const bar = col >= 0 && col < 8 && (x - 36) % 52 < 36 && y < 236 && y > 195 - (seed * 38 + col * 71) % 158
    const line = (y - 36) % 40 === 0 && x > 22 && x < 458
    pixels.writeUIntBE(bar ? [0x377dc3, 0x197e73, 0x9b64bc][seed % 3]! : line ? 0xdce1ed : 0xf6f8fc, y * (1 + width * 3) + x * 3 + 1, 3)
  }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))])
}

type StubTag = { id: string; knowledge_base_id: string; name: string }
interface StubDocument {
  summary?: string
  meta?: object
  attempt?: number
  tags?: StubTag[]
  web?: boolean
  folder?: string
  revision?: number
  id: string
  kbId: string
  tenantId: number
  name: string
  content: Buffer
  hash: string
  status: "processing" | "finalizing" | "completed" | "deleting" | "failed" | "cancelled"
  createdAt: string
}

/** WeKnora 错误体：业务错误走 AppError 信封，鉴权失败是与 gin 中间件一致的平铺 error 字符串。 */
function appError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { success: false, error: { code, message } })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) })
  res.end(payload)
}

async function readBody(req: IncomingMessage, limitBytes: number): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const piece = chunk as Buffer
    total += piece.length
    if (total > limitBytes) return null
    chunks.push(piece)
  }
  return Buffer.concat(chunks)
}

/**
 * 二进制安全的 multipart/form-data 解析器：边界与内容一律按字节定位（Buffer.indexOf），
 * 只有每个部件的头区块按 UTF-8 解码取 name/filename；不新增依赖，文件内容零拷贝切片。
 * 预览只需要合成 UTF-8 文本文件，但解析本身不假设内容可解码。
 */
function parseMultipart(body: Buffer, contentType: string | undefined): Map<string, { filename?: string; data: Buffer }> | null {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType ?? "")
  const boundary = (match?.[1] ?? match?.[2])?.trim()
  if (!boundary) return null
  const delimiter = Buffer.from(`--${boundary}`)
  const crlf = Buffer.from("\r\n")
  const parts = new Map<string, { filename?: string; data: Buffer }>()
  let cursor = body.indexOf(delimiter)
  while (cursor !== -1) {
    const afterDelimiter = cursor + delimiter.length
    if (body.slice(afterDelimiter, afterDelimiter + 2).equals(Buffer.from("--"))) break // 结束边界
    const headerStart = body.indexOf(crlf, afterDelimiter)
    if (headerStart === -1) break
    const headerEnd = body.indexOf(Buffer.from("\r\n\r\n"), headerStart)
    if (headerEnd === -1) break
    const headers = body.slice(headerStart + 2, headerEnd).toString("utf8")
    const next = body.indexOf(delimiter, headerEnd + 4)
    if (next === -1) break
    // 部件内容到「分隔符前紧邻的 CRLF」为止，正文本身可以是任意字节。
    const data = body.slice(headerEnd + 4, next - 2)
    const name = /name="([^"]*)"/i.exec(headers)?.[1]
    if (name) parts.set(name, { filename: /filename="([^"]*)"/i.exec(headers)?.[1], data })
    cursor = next
  }
  return parts.size > 0 ? parts : null
}

function pictureRef(doc: StubDocument) {
  return "resource://" + doc.id.replaceAll("-", "").slice(0, 22)
}

function documentView(doc: StubDocument, kbName: string): Record<string, unknown> {
  const extension = /\.([a-z0-9]+)$/i.exec(doc.name)?.[1]?.toLowerCase() ?? ""
  return {
    id: doc.id,
    tenant_id: doc.tenantId,
    knowledge_base_id: doc.kbId,
    knowledge_base_name: kbName,
    type: doc.web ? "url" : doc.revision ? "manual" : "file",
    title: doc.name,
    description: doc.summary ?? "",
    source: "",
    channel: "api",
    parse_status: doc.status,
    error_message: doc.status === "failed"
      ? doc.name.includes("无文字") ? "Failed to parse: " + doc.name : "deadline exceeded" : "",
    summary_status: doc.summary ? "completed" : "none",
    enable_status: "enabled",
    file_name: doc.revision ? doc.name + ".md" : doc.name,
    folder_path: doc.folder ?? "",
    file_type: extension,
    file_size: doc.content.length,
    file_hash: doc.hash,
    created_at: doc.createdAt,
    updated_at: doc.createdAt,
    processed_at: doc.status === "completed" ? doc.createdAt : null,
    tags: doc.tags ?? [],
    metadata: doc.revision ? { content: doc.content.toString(), version: doc.revision } : {},
    custom_metadata: doc.meta ?? {},
  }
}

/** 检索摘要：命中词前后各取一段上下文，模拟 WeKnora 的 chunk content。 */
function excerptOf(content: string, query: string): string {
  const index = content.toLowerCase().indexOf(query.toLowerCase())
  if (index === -1) return content.slice(0, 120)
  const start = Math.max(0, index - 40)
  const end = Math.min(content.length, index + query.length + 80)
  return content.slice(start, end).replace(/\s+/g, " ").trim()
}

/**
 * WeKnora v0.9.1 协议的最小内存桩：两把合成 Key 各自一个租户；知识库与文档全在内存，
 * 建库 / 上传 / 检索 / 下载 / 删除按线上契约回包（见文件头注释里的路由清单）。
 * 异步语义保留：上传先 processing 再 completed，删除先 deleting 再真正移除。
 */
class WeKnoraStub {
  private readonly tags = new Map<string, StubTag>()
  private readonly kbs = new Map<string, StubKnowledgeBase>()
  private readonly docs = new Map<string, StubDocument>()
  private readonly keys: ReadonlyMap<string, number>
  private server: Server | undefined
  origin = ""

  constructor() {
    this.keys = new Map([
      [PRIVATE_API_KEY, PRIVATE_TENANT_ID],
      [SHARED_API_KEY, SHARED_TENANT_ID],
    ])
  }

  async start(port: number): Promise<string> {
    const server = createServer((req, res) => { void this.handle(req, res) })
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(port, "127.0.0.1", resolve)
    })
    this.server = server
    const address = server.address()
    if (address === null || typeof address === "string") throw new Error("WeKnora 桩监听地址异常")
    this.origin = `http://127.0.0.1:${address.port}`
    return this.origin
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (!server) return
    await new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  }

  private tenantOf(req: IncomingMessage): number | null {
    const key = req.headers["x-api-key"]
    const value = Array.isArray(key) ? key[0] : key
    return value === undefined ? null : this.keys.get(value) ?? null
  }

  private kbOf(id: string, tenantId: number): StubKnowledgeBase | null {
    const kb = this.kbs.get(id)
    return kb && kb.tenantId === tenantId ? kb : null
  }

  private docOf(id: string, tenantId: number): StubDocument | null {
    const doc = this.docs.get(id)
    return doc && doc.tenantId === tenantId ? doc : null
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.origin || "http://127.0.0.1")
    const route = `${req.method ?? "GET"} ${url.pathname}`
    try {
      const tenantId = this.tenantOf(req)
      if (tenantId === null) {
        log("WeKnora桩", `${route} 401（未带或未知的合成 API Key）`)
        res.writeHead(401, { "content-type": "application/json; charset=utf-8" })
        res.end(JSON.stringify({ error: "Unauthorized: missing authentication" }))
        return
      }
      const status = await this.dispatch(req, res, url, tenantId)
      log("WeKnora桩", `${route} ${status}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log("WeKnora桩", `${route} 处理异常：${message}`)
      if (!res.headersSent) appError(res, 500, "INTERNAL_SERVER_ERROR", "stub failure")
    }
  }

  private async dispatch(req: IncomingMessage, res: ServerResponse, url: URL, tenantId: number): Promise<number> {
    const method = req.method ?? "GET"
    const now = () => new Date().toISOString()

    if (method === "GET" && url.pathname === "/api/v1/auth/me") {
      // 线上口径：tenant_required=false、tenant 与 user 同租户；其余字段给足常见形状。
      sendJson(res, 200, {
        success: true,
        data: {
          user: {
            id: `usr-preview-${tenantId}`,
            tenant_id: tenantId,
            email: `preview-${tenantId}@example.invalid`,
            role: "admin",
            is_active: true,
            can_access_all_tenants: false,
          },
          tenant: { id: tenantId, name: `preview-tenant-${tenantId}`, owner_id: `usr-preview-${tenantId}` },
          tenant_required: false,
          memberships: [{ tenant_id: tenantId, role: "admin", is_owner: true }],
          capabilities: { can_create_tenant: false, auto_accept_invitation: false },
          preference_defaults: { browser_search_instructions: "" },
        },
      })
      return 200
    }

    const parts = url.pathname.split("/")
    if (method === "GET" && url.pathname === "/api/v1/knowledge-bases") {
      sendJson(res, 200, { success: true, data: [...this.kbs.values()].filter(k => k.tenantId === tenantId).map(k => ({
        id: k.id, embedding_model_id: k.embeddingModelId, summary_model_id: k.summaryModelId, indexing_strategy: { wiki_enabled: true }, updated_at: k.createdAt, knowledge_count: [...this.docs.values()].filter(d => d.kbId === k.id).length,
      })) })
      return 200
    }
    if (method === "POST" && url.pathname === "/api/v1/knowledge/folder") {
      const input = JSON.parse((await readBody(req, 4096))!.toString())
      const doc = this.docOf(input.knowledge_ids[0], tenantId)
      if (!doc || doc.kbId !== input.kb_id) { appError(res, 404, "NOT_FOUND", "missing"); return 404 }
      doc.folder = input.folder_path
      sendJson(res, 200, { success: true, data: { moved_count: 1 } })
      return 200
    }
    if (url.pathname === "/api/v1/models") {
      sendJson(res, 200, { success: true, data: [{ id: PRIVATE_EMBEDDING_MODEL, type: "Embedding" }, { id: "preview-generation", type: "KnowledgeQA" }] })
      return 200
    }
    if (method === "PUT" && url.pathname === "/api/v1/knowledge/tags") {
      const { updates } = JSON.parse((await readBody(req, 1024 * 1024))!.toString())
      for (const [id, ids] of Object.entries(updates)) {
        const doc = this.docOf(id, tenantId)
        if (!doc || !Array.isArray(ids)) { appError(res, 400, "INVALID", "invalid"); return 400 }
        doc.tags = ids.map(key => this.tags.get(key)!).filter(t => t.knowledge_base_id === doc.kbId)
      }
      sendJson(res, 200, { success: true })
      return 200
    }
    const kb = parts[3] === "knowledge-bases" && this.kbOf(parts[4]!, tenantId)
    if (parts[3] === "knowledge-bases" && parts.length === 5 && (method === "GET" || method === "DELETE")) {
      if (!kb) { appError(res, 404, "NOT_FOUND", "missing"); return 404 }
      if (method === "DELETE") {
        this.kbs.delete(kb.id)
        for (const doc of this.docs.values()) if (doc.kbId === kb.id) this.docs.delete(doc.id)
        for (const tag of this.tags.values()) if (tag.knowledge_base_id === kb.id) this.tags.delete(tag.id)
      }
      sendJson(res, 200, { success: true, data: { id: kb.id, name: kb.name } })
      return 200
    }
    if (kb && parts[5] === "tags") {
      const docs = this.listDocs(kb.id)
      const tags = [...this.tags.values()].filter(t => t.knowledge_base_id === kb.id)
      if (method === "GET") {
        const start = (Number(url.searchParams.get("page")) - 1) * 50
        sendJson(res, 200, { success: true, data: { total: tags.length, data: tags.slice(start, start + 50).map(t => ({
          ...t, knowledge_count: docs.filter(d => d.tags?.includes(t)).length, chunk_count: 0,
        })) } })
      } else {
        const t = method === "POST" ? { id: randomUUID(), name: "", knowledge_base_id: kb.id } : tags.find(t => t.id === parts[6])
        if (!t) { appError(res, 404, "NOT_FOUND", "missing"); return 404 }
        if (method === "DELETE") this.tags.delete(t.id)
        else { t.name = JSON.parse((await readBody(req, 4096))!.toString()).name; this.tags.set(t.id, t) }
        sendJson(res, 200, { success: true, data: t })
      }
      return 200
    }
    if (kb && method === "PUT" && parts[6] === "folders") {
      const { from, to } = JSON.parse((await readBody(req, 4096))!.toString())
      let moved_count = 0
      for (const doc of this.listDocs(kb.id)) {
        if (doc.folder === from || doc.folder?.startsWith(from + "/")) {
          doc.folder = to + doc.folder!.slice(from.length)
          moved_count++
        }
      }
      sendJson(res, 200, { success: true, data: { moved_count } })
      return 200
    }
    if (kb && method === "POST" && parts[5] === "images") {
      const query = JSON.parse((await readBody(req, 4096))!.toString())
      const images = this.listDocs(kb.id).filter(d => d.status === "completed").map((doc, i) => ({
        id: doc.id + "#0", knowledge_id: doc.id, url: pictureRef(doc),
        caption: ["各阶段交付进度", "近六周工单趋势", "知识库覆盖情况"][i % 3],
        ocr_text: doc.name + " · 合成图表", attrs: { "source.page": i + 1 }, is_enabled: true,
      })).filter(r => (!query.knowledge_ids || query.knowledge_ids.includes(r.knowledge_id))
        && query.is_enabled !== false && (r.caption + r.ocr_text).includes(query.keyword))
      if (query.sort_order === "asc") images.reverse()
      const start = (query.page - 1) * query.page_size
      sendJson(res, 200, { success: true, total: images.length, data: images.slice(start, start + query.page_size) })
      return 200
    }
    if (kb && method === "GET" && parts[5] === "files") {
      const index = this.listDocs(kb.id).findIndex(d => pictureRef(d) === url.searchParams.get("file_path"))
      if (index < 0) { appError(res, 404, "NOT_FOUND", "missing"); return 404 }
      res.writeHead(200, { "content-type": "image/png" })
      res.end(sampleChart(index))
      return 200
    }
    if (parts[3] === "knowledgebase" && parts[5] === "wiki" && this.kbOf(parts[4]!, tenantId)) {
      if (url.searchParams.get("status") === "draft") {
        sendJson(res, 200, { pages: [], total: 0 })
        return 200
      }
      const pages = this.listDocs(parts[4]!).filter(d => d.status === "completed")
        .map((d, i) => ({ title: d.name, page_type: ["summary", "concept", "entity"][i % 3]!, slug: "summary/" + d.id,
          source_refs: [d.id], knowledge_base_id: d.kbId, status: "published", content: "合成摘要 · " + d.name, in_links: [] as string[] }))
      const edges = pages.slice(1).map((p, i) => {
        const parent = pages[Math.floor(i / 2)]!
        parent.in_links.push(p.slug)
        p.content += "\n\n参见 [[" + parent.slug + "|" + parent.title + "]]"
        return { source: p.slug, target: parent.slug }
      })
      if (parts[6] === "folders") {
        sendJson(res, 200, { parent_id: "", folders: [] })
      } else if (parts[6] === "stats") {
        sendJson(res, 200, { pending_tasks: 0, is_active: false })
      } else if (parts[6] === "graph") {
        const center = url.searchParams.get("center")
        const visible = new Set(center ? [center] : pages.map(p => p.slug))
        for (let n = 0; n < Number(url.searchParams.get("depth")); n++) {
          const previous = new Set(visible)
          for (const { source, target } of edges) if (previous.has(source) || previous.has(target)) {
            visible.add(source)
            visible.add(target)
          }
        }
        const nodes = pages.filter(p => visible.has(p.slug)).map(p => ({
          slug: p.slug, title: p.title, page_type: p.page_type, link_count: edges.filter(e => e.target === p.slug || e.source === p.slug).length,
        }))
        sendJson(res, 200, { nodes, edges: edges.filter(e => visible.has(e.source) && visible.has(e.target)),
          meta: { total: pages.length, truncated: pages.length !== nodes.length } })
      } else {
        const offset = (Number(url.searchParams.get("page")) - 1) * 30
        sendJson(res, 200, parts[7] ? pages.find(p => p.slug === parts.slice(7).join("/")) ?? {} : { pages: pages.slice(offset, offset + 30), total: pages.length })
      }
      return 200
    }
    if (method === "GET" && parts[3] === "chunks") {
      const doc = this.docOf(parts[4]!, tenantId)
      if (!doc) { appError(res, 404, "NOT_FOUND", "missing"); return 404 }
      const chunk = { knowledge_id: doc.id, knowledge_base_id: doc.kbId, is_enabled: true }
      const data = [{ ...chunk, chunk_type: "text", content: /\.(xlsx|pptx)$/i.test(doc.name) ? "合成表格和演示文稿" : /\.(pdf|docx)$/i.test(doc.name) ? "合成正文\n\n![](" + pictureRef(doc) + ")" : doc.content.toString() }]
      if (url.searchParams.getAll("chunk_type").includes("image_ocr"))
        data.push({ ...chunk, chunk_type: "image_ocr", content: doc.name + " · 合成图表" })
      sendJson(res, 200, { success: true, page: 1, data, total: data.length })
      return 200
    }
    if (parts[3] === "knowledge" && parts[4]) {
      const doc = this.docOf(parts[4], tenantId)
      if (doc && method === "GET" && parts[5] === "spans") {
        const attempt = Number(url.searchParams.get("attempt")) || doc.attempt || 1
        const status = attempt < (doc.attempt ?? 1) ? "cancelled" : doc.status === "processing" ? "running" : ["completed", "finalizing"].includes(doc.status) ? "done" : doc.status
        const children = ["docreader", "chunking", "embedding", "multimodal", "postprocess"].map((name, i) => ({
          name, status: i && status !== "done" ? "pending" : status, duration_ms: i * 310 + 12, started_at: doc.createdAt,
          children: i === 4 ? [{ name: "postprocess.summary", status },
            ...(doc.status === "finalizing" ? [{ name: "postprocess.wiki", status: "running" }] : [])] : [],
        }))
        sendJson(res, 200, { success: true, data: { knowledge_id: doc.id, attempt, latest_attempt: doc.attempt ?? 1,
          trace: { status, children, started_at: doc.createdAt } } })
        return 200
      }
      if (doc && ((method === "PUT" && parts.length === 5) || (method === "POST" && ["regenerate-summary", "cancel-parse"].includes(parts[5]!)))) {
        const data = JSON.parse((await readBody(req, 65536))!.toString())
        if (data.custom_metadata) doc.meta = data.custom_metadata
        if (typeof data.description === "string") doc.summary = data.description
        if (parts[5] === "regenerate-summary") doc.summary = "合成摘要"
        if (parts[5] === "cancel-parse") doc.status = "cancelled"
        sendJson(res, 200, { success: true, data: documentView(doc, "") })
        return 200
      }
    }
    if (method === "POST" && parts[3] === "knowledge" && parts[5] === "reparse") {
      const doc = this.docOf(parts[4]!, tenantId)
      const { process_config } = JSON.parse((await readBody(req, 4096))!.toString())
      if (!doc || !["completed", "failed", "cancelled"].includes(doc.status) || (process_config &&
        (!process_config.enable_multimodel || process_config.vlm_config?.model_id !== "preview-generation"))) {
        appError(res, 400, "INVALID_PARAMETER", "invalid reparse")
        return 400
      }
      doc.attempt = (doc.attempt ?? 1) + 1
      doc.status = "processing"
      setTimeout(() => { if (doc.status === "processing") doc.status = "completed" }, PARSE_DONE_MS).unref()
      sendJson(res, 200, { success: true, data: documentView(doc, "") })
      return 200
    }
    if (method === "GET" && parts[3] === "knowledge" && parts.length === 5) {
      const doc = this.docOf(parts[4]!, tenantId)
      if (doc) { sendJson(res, 200, { success: true, data: documentView(doc, "") }); return 200 }
    }
    if (method === "POST" && parts[6] === "url") {
      const kb = this.kbOf(parts[4]!, tenantId)
      if (!kb) { appError(res, 404, "NOT_FOUND", "missing"); return 404 }
      const input = JSON.parse((await readBody(req, 4096))!.toString())
      const doc: StubDocument = { id: randomUUID(), web: true, kbId: kb.id, tenantId, name: new URL(input.url).hostname,
        content: Buffer.from("合成网页 · 离线预览"), hash: randomUUID(), status: "completed", createdAt: now() }
      this.docs.set(doc.id, doc)
      sendJson(res, 201, { success: true, data: documentView(doc, kb.name) })
      return 201
    }
    if ((method === "POST" && parts[6] === "manual") || (method === "PUT" && parts[4] === "manual")) {
      const old = method === "PUT" ? this.docOf(parts[5]!, tenantId) : undefined
      const kb = this.kbOf(old?.kbId ?? parts[4]!, tenantId)
      if (!kb) { appError(res, 404, "NOT_FOUND", "missing"); return 404 }
      const input = JSON.parse((await readBody(req, 830000))!.toString())
      const doc: StubDocument = { id: old?.id ?? randomUUID(), folder: old?.folder, tags: old?.tags, kbId: kb.id, tenantId, name: input.title, content: Buffer.from(input.content),
        hash: randomUUID(), status: "completed", createdAt: now(), revision: (old?.revision ?? 0) + 1 }
      this.docs.set(doc.id, doc)
      sendJson(res, 200, { success: true, data: documentView(doc, kb.name) })
      return 200
    }

    if (method === "POST" && url.pathname === "/api/v1/knowledge-bases") {
      const raw = await readBody(req, 64 * 1024)
      let body: { name?: unknown; description?: unknown; embedding_model_id?: unknown; summary_model_id?: unknown }
      try { body = JSON.parse((raw ?? Buffer.alloc(0)).toString("utf8")) as typeof body } catch { body = {} }
      const name = typeof body.name === "string" ? body.name.trim() : ""
      if (!name || name.length > 200) {
        appError(res, 400, "INVALID_PARAMETER", "name cannot be empty")
        return 400
      }
      const kb: StubKnowledgeBase = {
        id: randomUUID(),
        tenantId,
        name,
        description: typeof body.description === "string" ? body.description : "",
        summaryModelId: typeof body.summary_model_id === "string" ? body.summary_model_id : "",
        embeddingModelId: typeof body.embedding_model_id === "string" ? body.embedding_model_id : "",
        createdAt: now(),
      }
      this.kbs.set(kb.id, kb)
      sendJson(res, 201, {
        success: true,
        data: {
          id: kb.id, name: kb.name, description: kb.description, type: "document",
          embedding_model_id: kb.embeddingModelId, summary_model_id: kb.summaryModelId, tenant_id: kb.tenantId,
          created_at: kb.createdAt, updated_at: kb.createdAt, capabilities: {},
        },
      })
      return 201
    }

    let match = /^\/api\/v1\/knowledge-bases\/([^/]+)\/knowledge$/.exec(url.pathname)
    if (match && method === "GET") {
      const kb = this.kbOf(decodeURIComponent(match[1] ?? ""), tenantId)
      if (!kb) {
        appError(res, 404, "RESOURCE_NOT_FOUND", "knowledge base not found")
        return 404
      }
      const page = Math.max(1, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1)
      const requested = Number.parseInt(url.searchParams.get("page_size") ?? "20", 10)
      const pageSize = Math.min(Math.max(Number.isNaN(requested) ? 20 : requested, 1), 1000)
      const rows = this.listDocs(kb.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      const slice = rows.slice((page - 1) * pageSize, (page - 1) * pageSize + pageSize)
      sendJson(res, 200, {
        success: true,
        data: slice.map((doc) => documentView(doc, kb.name)),
        total: rows.length,
        page,
        page_size: pageSize,
      })
      return 200
    }

    match = /^\/api\/v1\/knowledge-bases\/([^/]+)\/knowledge\/file$/.exec(url.pathname)
    if (match && method === "POST") {
      const kb = this.kbOf(decodeURIComponent(match[1] ?? ""), tenantId)
      if (!kb) {
        appError(res, 404, "RESOURCE_NOT_FOUND", "knowledge base not found")
        return 404
      }
      const raw = await readBody(req, 64 * 1024 * 1024)
      if (raw === null) {
        appError(res, 400, "INVALID_PARAMETER", "request body is too large")
        return 400
      }
      const parts = parseMultipart(raw, req.headers["content-type"])
      const file = parts?.get("file")
      if (!parts || !file || file.data.length === 0) {
        appError(res, 400, "INVALID_PARAMETER", "File upload failed")
        return 400
      }
      // 线上 handler 优先取 fileName 表单字段作为展示名，否则用部件自带文件名。
      const custom = parts.get("fileName")?.data.toString("utf8").trim()
      const name = custom && custom.length > 0 ? custom.split("/").pop()! : (file.filename && file.filename.trim().length > 0 ? file.filename : "untitled")
      const hash = createHash("sha256").update(file.data).digest("hex")
      const duplicate = this.listDocs(kb.id).find((doc) => doc.hash === hash && doc.status !== "deleting")
      if (duplicate) {
        sendJson(res, 409, {
          success: false,
          message: "Duplicate file detected",
          data: documentView(duplicate, kb.name),
          code: "duplicate_file",
        })
        return 409
      }
      const doc: StubDocument = { id: randomUUID(), folder: custom?.split("/").slice(0, -1).join("/"), kbId: kb.id, tenantId, name, content: file.data, hash, status: "processing", createdAt: now() }
      this.docs.set(doc.id, doc)
      // 异步解析口径：先 processing，稍后 completed；期间检索与下载按未完成处理。
      // 文件名含「长解析」的演示文档永不完成，用于在界面上稳定观察「解析中」状态。
      if (name.includes("后台整理")) setTimeout(() => {
        if (doc.status !== "processing") return
        doc.status = "finalizing"
        doc.summary = "合成摘要，正文已可检索。"
        setTimeout(() => { if (doc.status === "finalizing") doc.status = "completed" }, 60_000).unref()
      }, PARSE_DONE_MS).unref()
      else if (!name.includes("长解析")) setTimeout(() => { if (doc.status === "processing") doc.status = name.includes("首次失败") ? "failed" : "completed" }, PARSE_DONE_MS).unref()
      sendJson(res, 200, { success: true, data: documentView(doc, kb.name) })
      return 200
    }

    if (method === "POST" && url.pathname === "/api/v1/knowledge-search") {
      const raw = await readBody(req, 1024 * 1024)
      let body: { query?: unknown; knowledge_base_ids?: unknown; knowledge_base_id?: unknown; match_count?: unknown }
      try { body = JSON.parse((raw ?? Buffer.alloc(0)).toString("utf8")) as typeof body } catch { body = {} }
      const query = typeof body.query === "string" ? body.query.trim() : ""
      const requestedHits = typeof body.match_count === "number" && Number.isSafeInteger(body.match_count) && body.match_count > 0
        ? body.match_count
        : SEARCH_HITS_MAX
      const hitLimit = Math.min(requestedHits, SEARCH_HITS_MAX)
      const ids = new Set<string>()
      if (Array.isArray(body.knowledge_base_ids)) {
        for (const id of body.knowledge_base_ids) if (typeof id === "string" && id) ids.add(id)
      }
      if (typeof body.knowledge_base_id === "string" && body.knowledge_base_id) ids.add(body.knowledge_base_id)
      if (!query) {
        appError(res, 400, "INVALID_PARAMETER", "Query content cannot be empty")
        return 400
      }
      if (ids.size === 0) {
        appError(res, 400, "INVALID_PARAMETER", "At least one knowledge_base_id, knowledge_base_ids, knowledge_ids, or scoped tag must be provided")
        return 400
      }
      // 只检索调用方租户名下、且明确点名的知识库：跨租户 ID 按不存在处理（不进入结果）。
      // 命中数按 match_count 封顶（生产适配器超过 12 条即整次失败）。
      const results: Array<Record<string, unknown>> = []
      for (const id of ids) {
        const kb = this.kbOf(id, tenantId)
        if (!kb) continue
        for (const doc of this.listDocs(kb.id)) {
          if (doc.status !== "completed" && doc.status !== "finalizing") continue
          if (results.length >= hitLimit) break
          const content = doc.content.toString("utf8")
          if (!content.toLowerCase().includes(query.toLowerCase())) continue
          results.push({
            id: randomUUID(),
            content: excerptOf(content, query),
            knowledge_id: doc.id,
            knowledge_base_id: kb.id,
            knowledge_title: doc.name,
            chunk_index: 0,
            start_at: 0,
            end_at: content.length,
            seq: 0,
            score: 1,
            match_type: 1,
            sub_chunk_id: [],
            metadata: doc.revision ? { content: doc.content.toString(), version: doc.revision } : {},
            chunk_type: "text",
            parent_chunk_id: "",
            image_info: "",
            matched_images: [],
          })
        }
      }
      sendJson(res, 200, { success: true, data: results, meta: {} })
      return 200
    }

    match = /^\/api\/v1\/knowledge\/([^/]+)\/download$/.exec(url.pathname)
    if (match && method === "GET") {
      const doc = this.docOf(decodeURIComponent(match[1] ?? ""), tenantId)
      if (!doc || doc.status === "deleting") {
        appError(res, 404, "RESOURCE_NOT_FOUND", "knowledge not found")
        return 404
      }
      const encoded = encodeURIComponent(doc.name)
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": doc.content.length,
        "content-disposition": `attachment; filename*=UTF-8''${encoded}`,
        "content-description": "File Transfer",
        "content-transfer-encoding": "binary",
        "cache-control": "private, no-store",
        expires: "0",
      })
      res.end(doc.content)
      return 200
    }

    match = /^\/api\/v1\/knowledge\/([^/]+)$/.exec(url.pathname)
    if (match && method === "DELETE") {
      const doc = this.docOf(decodeURIComponent(match[1] ?? ""), tenantId)
      if (!doc) {
        appError(res, 404, "RESOURCE_NOT_FOUND", "knowledge not found")
        return 404
      }
      doc.status = "deleting"
      setTimeout(() => { this.docs.delete(doc.id) }, DELETE_DONE_MS).unref()
      sendJson(res, 200, { success: true, message: "Delete task submitted", data: { task_id: randomUUID() } })
      return 200
    }

    appError(res, 404, "NOT_FOUND", `no route: ${req.method ?? "GET"} ${url.pathname}`)
    return 404
  }

  private listDocs(kbId: string): StubDocument[] {
    return [...this.docs.values()].filter((doc) => doc.kbId === kbId)
  }
}

// ── 端口选择与数据播种（沿用 acp-preview 的隔离口径） ─────────────────────────────

/** 监听 127.0.0.1:0 拿一个空闲端口后立即释放（现网端口已被占用，不会被分配到）。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as net.AddressInfo
      server.close(() => resolve(address.port))
    })
  })
}

async function pickPort(envName: string, taken: Set<number>): Promise<number> {
  const forbidden = new Set([PRODUCTION_PORTS.ws, PRODUCTION_PORTS.callback, PRODUCTION_PORTS.admin, 3111])
  const fixed = Number(process.env[envName] ?? "")
  if (Number.isInteger(fixed) && fixed > 0) {
    if (forbidden.has(fixed)) throw new Error(`${envName}=${fixed} 属于现网端口（3111/4080/4081/4082），拒绝使用`)
    if (taken.has(fixed)) throw new Error(`${envName}=${fixed} 与其它预览端口重复`)
    taken.add(fixed)
    return fixed
  }
  for (let i = 0; i < 10; i++) {
    const port = await freePort()
    if (!forbidden.has(port) && !taken.has(port)) {
      taken.add(port)
      return port
    }
  }
  throw new Error("无法分配空闲回环端口")
}

/** 全新基目录播种：最小合成配置（含空权限策略，知识治理不依赖聊天角色）与上传样例文件。 */
function seed(baseDir: string): string {
  const configDir = path.join(baseDir, CONFIG_DIR_NAME)
  mkdirSync(configDir, { recursive: true })
  const base = emptyAccessPolicy()
  const policy = { version: 1 as const, people: {}, blocked: [], roles: { guest: base.roles.guest!, admin: base.roles.admin! }, adminBindings: {} }
  const checked = validateAccessPolicy(policy)
  if (!checked.policy) throw new Error(`合成权限策略无效: ${checked.errors.join("；")}`)
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({
    bot_display_name: "服务经理智能团队",
    bot_mention_names: ["服务经理智能团队", "服务经理Bot", "ServiceManagerBot", "服务经理"],
    self_sender: "p_smbot",
    send_chunk_chars: 1200,
    enable_intent_router: false,
    group_ids: [],
    access_policy: policy,
  }, null, 2), "utf8")
  const samplesDir = path.join(baseDir, "upload-samples")
  mkdirSync(samplesDir, { recursive: true })
  for (const sample of UPLOAD_SAMPLES) writeFileSync(path.join(samplesDir, sample.file), sample.body, "utf8")
  return samplesDir
}

/** 成员账号：先建号再改成固定口令，避免 mustChangePassword 把页面挡在首次改密门禁前。返回账号 id 供预置授权使用。 */
function seedMemberAccount(auth: AuthService, username: string, name: string): number {
  const created = auth.createPlatformUser({ username, name, email: `${username}@example.invalid`, role: "user" })
  if (!created.ok) throw new Error(`无法种入成员账号 ${username}（${created.code}）`)
  const changed = auth.changePassword(created.user.id, created.initialPassword, MEMBER_PASSWORD)
  if (changed !== "ok") throw new Error(`无法设置成员账号口令 ${username}（${changed}）`)
  return created.user.id
}

/** 只删本次 mkdtemp 出来的目录（合成配置、样例与知识治理运行数据都在里面）。 */
function cleanupPreviewDir(baseDir: string): void {
  if (KEEP_PREVIEW_DATA) {
    log("知识预览", `已保留本次临时目录（KNOWLEDGE_PREVIEW_KEEP_DATA=1）：${baseDir}`)
    return
  }
  try {
    rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    log("知识预览", `已清理本次临时目录：${baseDir}`)
  } catch (error) {
    log("知识预览", `临时目录清理失败，可手动删除：${baseDir}（${error instanceof Error ? error.message : String(error)}）`)
  }
}

// ── 预置共享演示库：全部经真实平台 HTTP 接口完成（登录 → 管理员建库授权 → 成员上传） ──

/** 走真实登录接口拿会话 Cookie；非浏览器客户端不带 Origin，与登录路由的跨站判定兼容。 */
async function platformLogin(uiPort: number, username: string, password: string): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${uiPort}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  })
  if (!response.ok) throw new Error(`预置登录失败（${username}，HTTP ${response.status}）`)
  const token = /smbot_session=([^;]+)/.exec(response.headers.get("set-cookie") ?? "")?.[1]
  if (!token) throw new Error(`预置登录未返回会话（${username}）`)
  return `smbot_session=${token}`
}

/**
 * 预置一个名字明显区别于手工创建的共享库：管理员建库并把两位成员分别授成「可管理 / 可读」，
 * 随后由「可管理」成员经真实上传接口写入一份已完成文档与一份持续解析中的演示文档。
 * 任何一步失败都直接抛错：这条链路就是本预览要验收的生产链路，坏了应当立刻暴露。
 */
async function seedSharedLibrary(uiPort: number, memberIds: { manage: number; read: number }): Promise<void> {
  const adminCookie = await platformLogin(uiPort, ADMIN_USER, ADMIN_PASSWORD)
  const created = await fetch(`http://127.0.0.1:${uiPort}/api/admin/knowledge/libraries`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: adminCookie },
    body: JSON.stringify({
      name: SEED_SHARED_NAME,
      description: SEED_SHARED_DESCRIPTION,
      grants: [
        { userId: memberIds.manage, access: "manage" },
        { userId: memberIds.read, access: "read" },
      ],
    }),
  })
  if (created.status !== 200) throw new Error(`预置共享库创建失败（HTTP ${created.status}）`)

  const managerCookie = await platformLogin(uiPort, MEMBER_USERS[0].username, MEMBER_PASSWORD)
  const listed = await fetch(`http://127.0.0.1:${uiPort}/api/knowledge/libraries`, { headers: { cookie: managerCookie } })
  if (listed.status !== 200) throw new Error(`预置共享库列表读取失败（HTTP ${listed.status}）`)
  const libraries = await listed.json() as { ok?: boolean; shared?: Array<{ id?: unknown; name?: unknown; canManage?: unknown }> }
  const seeded = libraries.shared?.find((item) => item.name === SEED_SHARED_NAME && typeof item.id === "string" && item.canManage === true)
  if (!seeded || typeof seeded.id !== "string") throw new Error("预置共享库未出现在成员一的共享库列表里（链路未打通）")
  for (const file of [
    { name: SEED_SHARED_DONE_FILE, body: SEED_SHARED_DONE_BODY },
    { name: SEED_SHARED_PROCESSING_FILE, body: SEED_SHARED_PROCESSING_BODY },
  ]) {
    const uploaded = await fetch(`http://127.0.0.1:${uiPort}/api/knowledge/libraries/${seeded.id}/documents`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", "x-knowledge-filename": encodeURIComponent(file.name), cookie: managerCookie },
      body: file.body,
    })
    if (uploaded.status !== 200) throw new Error(`预置文档上传失败（${file.name}，HTTP ${uploaded.status}）`)
  }
}

async function main(): Promise<void> {
  // startServers 还会检查进程级的小鲁班监听开关；预览绝不继承宿主的外部监听与证书设置。
  delete process.env.SMBOT_XIAOLUBAN_MCP_HTTPS
  const taken = new Set<number>()
  const callback = await pickPort("KNOWLEDGE_PREVIEW_CALLBACK_PORT", taken)
  const admin = await pickPort("KNOWLEDGE_PREVIEW_ADMIN_PORT", taken)
  const ui = await pickPort("KNOWLEDGE_PREVIEW_UI_PORT", taken)
  const weknoraPort = await pickPort("KNOWLEDGE_PREVIEW_WEKNORA_PORT", taken)
  const webDir = process.env.KNOWLEDGE_PREVIEW_WEB_DIR?.trim() || path.join(REPO_ROOT, "dist", "web")
  if (!existsSync(path.join(webDir, "index.html"))) throw new Error("未找到候选前端产物，请先 npm run build")
  const baseDir = mkdtempSync(path.join(os.tmpdir(), PREVIEW_PREFIX))
  const configDir = path.join(baseDir, CONFIG_DIR_NAME)
  const samplesDir = seed(baseDir)
  log("知识预览", `已播种合成数据到 ${baseDir}`)

  // 启动失败也要收敛：关掉已起的监听与桩、删掉临时目录，再把错误抛给 main().catch。
  let stub: WeKnoraStub | null = null
  let serversRef: { close(): Promise<void> } | null = null
  let stopping = false
  const shutdown = async (exitCode: number): Promise<void> => {
    if (stopping) return
    stopping = true
    log("知识预览", exitCode === 0 ? "正在退出（仅本预览实例，不影响现网进程）" : "启动失败，正在收敛本预览实例")
    try {
      if (serversRef) await serversRef.close()
    } finally {
      try {
        await stub?.stop()
      } finally {
        cleanupPreviewDir(baseDir)
        process.exit(exitCode)
      }
    }
  }
  process.on("SIGINT", () => void shutdown(0))
  process.on("SIGTERM", () => void shutdown(0))

  try {
    // WeKnora 桩先起：生产适配器随后只需要指向它的合成地址与合成 Key。
    stub = new WeKnoraStub()
    const stubOrigin = await stub.start(weknoraPort)
    log("知识预览", `WeKnora 协议桩监听 ${stubOrigin}（两把合成 Key 各一个内存租户）`)

    const auth = new AuthService({ dir: configDir, env: { SMBOT_ADMIN_PASSWORD: ADMIN_PASSWORD } })
    const memberIds = MEMBER_USERS.map((member) => seedMemberAccount(auth, member.username, member.name))

    const loader = new ConfigLoader(baseDir)
    loader.load()
    const token = loadOrCreateToken(configDir, {})

    const ports: ListenPorts = {
      host: "127.0.0.1",
      callback,
      admin,
      ui,
      connectGateway: false,
      wsUrl: "ws://127.0.0.1:4180", // 仅占位，connectGateway=false 时绝不连接
    }

    // 知识治理走正式装配：startServers 用 createWeKnoraUpstream(env, mode) 构造生产适配器，
    // 这里只提供指向回环桩的合成环境（不继承真实进程的 SMBOT_*，杜绝误连真实上游）。
    const weknoraEnv: NodeJS.Dict<string> = {
      SMBOT_WEKNORA_BASE_URL: stubOrigin,
      SMBOT_WEKNORA_API_KEY: PRIVATE_API_KEY,
      SMBOT_WEKNORA_EMBEDDING_MODEL_ID: PRIVATE_EMBEDDING_MODEL,
      SMBOT_WEKNORA_SUMMARY_MODEL_ID: "preview-generation",
      SMBOT_WEKNORA_SHARED_API_KEY: SHARED_API_KEY,
      SMBOT_WEKNORA_PRIVATE_EMBEDDING_MODEL_ID: PRIVATE_EMBEDDING_MODEL,
      SMBOT_WEKNORA_SHARED_SUMMARY_MODEL_ID: "preview-shared-generation",
      SMBOT_WEKNORA_SHARED_EMBEDDING_MODEL_ID: SHARED_EMBEDDING_MODEL,
    }

    const servers = await startServers({
      ports,
      webDir,
      xiaolubanUpstream: null,
      admin: {
        baseDir,
        loader,
        token,
        ports,
        startedAt: new Date(),
        env: weknoraEnv,
        auth,
        hostDiagnostics: false,
        dataMode: "isolated",
        // 与 index.ts 的正式装配一致：意见反馈存储只构造一次，3111 与 4182 两个管理路由实例共用。
        feedback: createFeedbackStore(baseDir, "isolated"),
        accessPolicy: () => loader.accessPolicy(),
        overviewRuntime: {
          gateway: () => ({ enabled: false, connected: false, authenticated: false }),
          agent: () => ({ backend: "none" }),
        },
      },
      callback: { disabled: true },
    })
    serversRef = servers

    // 预置共享演示库（缺省开启）：全链走真实平台接口与生产 WeKnora 适配器，失败即收敛并退出非零。
    let seededShared = false
    if (SEED_SHARED_ENABLED) {
      try {
        await seedSharedLibrary(ui, { manage: memberIds[0]!, read: memberIds[1]! })
        seededShared = true
        log("知识预览", `已预置共享演示库「${SEED_SHARED_NAME}」：成员一可管理、成员二可读，含 1 份已完成 + 1 份持续解析中演示文档`)
      } catch (error) {
        log("知识预览", `预置共享库失败：${error instanceof Error ? error.message : String(error)}`)
        await shutdown(1)
        return
      }
    }

    console.log("============================================================")
    console.log("  知识治理（WeKnora 接入）候选 · 隔离验收预览（合成数据，绝不触碰 3111/4080/4081/4082）")
    // 用 localhost 访问回环监听，避免与 127.0.0.1 上的正式后台共享登录状态。
    console.log(`  后台 UI：http://localhost:${ui}/`)
    console.log(`  管理员登录：${ADMIN_USER} / ${ADMIN_PASSWORD}（共享库管理：/api/admin/knowledge/libraries）`)
    for (const [index, member] of MEMBER_USERS.entries()) {
      console.log(`  成员登录：${member.username} / ${MEMBER_PASSWORD}（${member.name}；知识治理页 /knowledge${seededShared ? `，预置共享库授权=${index === 0 ? "可管理" : "可读"}` : ""}）`)
    }
    if (seededShared) {
      console.log(`  预置共享库：${SEED_SHARED_NAME}（${SEED_SHARED_DONE_FILE} 已完成；${SEED_SHARED_PROCESSING_FILE} 持续解析中；关闭用 KNOWLEDGE_PREVIEW_SEED_SHARED=0）`)
    }
    console.log("  成员可创建多库、共享并协作编辑文章")
    console.log(`  上传样例目录：${samplesDir}（${UPLOAD_SAMPLES.map((sample) => sample.file).join("、")}）`)
    console.log("  建议检索词：预览排障 / 预览交接 / 预览常见问题（上传样例后按内容命中）")
    console.log(`  WeKnora 桩：${stubOrigin}（平台统一工作区；上传约 ${PARSE_DONE_MS}ms 完成，删除约 ${DELETE_DONE_MS}ms 生效）`)
    console.log(`  基目录：${baseDir}${KEEP_PREVIEW_DATA ? "（KNOWLEDGE_PREVIEW_KEEP_DATA=1，退出后保留）" : "（退出时删除）"}`)
    console.log(`  前端静态目录：${webDir}`)
    console.log("  停止：本终端 Ctrl+C（或向进程发 SIGTERM）")
    console.log("============================================================")
  } catch (error) {
    // 启动链上的其它失败：同样收敛（关监听、关桩、删目录）后把错误抛出去按非零退出。
    stopping = true
    try {
      if (serversRef) await serversRef.close()
    } finally {
      try {
        await stub?.stop()
      } finally {
        cleanupPreviewDir(baseDir)
        throw error
      }
    }
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
