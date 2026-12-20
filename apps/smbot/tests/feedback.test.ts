/**
 * 意见反馈接口：/api/feedback（用户侧提交 / 查询 / 删除 / 取图）与 /api/admin/feedback（管理侧）。
 *
 * - 用户侧只认 Cookie 会话：未登录 401、仅全局 Bearer 403 session_required、待首次改密 403、跨站写 403；
 *   查询、删除、取图只作用于本人反馈，他人 ID 与不存在同形 404；管理员可读取任意反馈的图片。
 * - 管理侧只对管理员会话开放：普通成员与仅 Bearer 一律 403 admin_required。
 * - 提交校验：category 枚举、描述必填且不超过 2000 个码点、不含控制字符（换行除外）、图片 0-6 张、
 *   单张不超过 5 MiB、只按文件头放行 PNG / JPEG / WebP / GIF；每账号每小时最多提交 10 次，全进程最多 2 个提交并发。
 * - 提交门禁在读取请求体之前完成身份、长度、并发名额与限频判定：被拒的请求不读请求体；
 *   限频窗口与并发名额挂在存储实例上，多个路由实例（3111 / 4182）共用。
 * - 存储：JSON 记录 + 按反馈 ID 分目录的图片；文件损坏时读写一律 503 且不覆盖原文件；
 *   写入失败时清理本次已写的图片。状态变更写审计，不含反馈正文与请求体。
 */
import Fastify, { type FastifyInstance } from "fastify"
import { randomUUID } from "node:crypto"
import fs, { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import type { IncomingMessage, ServerResponse } from "node:http"
import { afterEach, describe, expect, it, vi } from "vitest"
import { readAdminAudit, type AdminAuditRecord } from "../src/admin/audit.js"
import { ADMIN_PASSWORD_ENV, AuthService } from "../src/admin/auth.js"
import { feedbackStoreFailure } from "../src/admin/feedback.js"
import {
  FEEDBACK_IMAGE_MAX_BYTES,
  FEEDBACK_STORE_MAX_BYTES,
  FEEDBACK_SUBMIT_CONCURRENCY,
  FEEDBACK_SUBMIT_LEASE_MS,
  FeedbackStoreUnavailableError,
  FeedbackStoreWriteError,
  createFeedbackStore,
  detectImageMime,
  type FeedbackStore,
} from "../src/admin/feedback-store.js"
import { registerAdminRoutes, type AdminDeps } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import { feedbackImagesDir, runtimeDataPath } from "../src/paths.js"
import { appendLegacyAdmin } from "./fixtures/legacy-admin.js"

const TOKEN = "test-token-value"
const ADMIN_PASS = "admin-pass-123"
const ACCOUNT_PASS = "account-pass-123"
const SUBMIT = "/api/feedback"
const MINE = `${SUBMIT}/mine`
const ADMIN_LIST = "/api/admin/feedback"
const ADMIN_PENDING = `${ADMIN_LIST}/pending-count`
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const VIEW_KEYS = ["id", "category", "description", "status", "createdAt", "updatedAt", "resolvedAt", "images"]
/** 格式正确但不可能存在的 ID。 */
const MISSING_ID = "0b7d3e2a-9c4b-4f6a-8d5e-1f2e3d4c5b6a"
const BEARER = { authorization: `Bearer ${TOKEN}` }

type Response = Awaited<ReturnType<FastifyInstance["inject"]>>

let app: FastifyInstance
/** 本次用例里启动的全部路由实例（含 app），结束时逐一关闭。 */
let apps: FastifyInstance[]
let dir: string
let auth: AuthService
/** 所有路由实例共用的存储：限频窗口与并发名额都挂在它上面。 */
let store: FeedbackStore
let baseDeps: Omit<AdminDeps, "auth" | "feedback">

async function mk(): Promise<void> {
  dir = mkdtempSync(path.join(tmpdir(), "smbot-feedback-"))
  mkdirSync(path.join(dir, "eabot_config"), { recursive: true })
  writeFileSync(path.join(dir, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    group_whitelist: ["1022664912033419453"],
    group_blacklist: [],
  }, null, 2))
  const loader = new ConfigLoader(dir)
  loader.load()
  const env = { [ADMIN_PASSWORD_ENV]: ADMIN_PASS }
  auth = new AuthService({ dir: path.join(dir, "eabot_config"), env })
  store = createFeedbackStore(dir, "isolated")
  baseDeps = {
    baseDir: dir,
    loader,
    token: TOKEN,
    hostDiagnostics: false,
    failDelayMs: 0,
    env,
    // 显式隔离：落盘位置不依赖运行测试的进程环境里的 SMBOT_DATA_MODE。
    dataMode: "isolated",
    ports: {
      host: "127.0.0.1",
      callback: DEV_DEFAULT_PORTS.callback,
      admin: DEV_DEFAULT_PORTS.admin,
      ui: DEV_DEFAULT_PORTS.ui,
      connectGateway: false,
      wsUrl: "ws://127.0.0.1:4180",
    },
  }
  apps = []
  app = await startApp()
}

/** 再启动一个管理路由实例（模拟 3111 之外的 4182）：与已有实例共用同一个 AuthService 与 FeedbackStore。 */
async function startApp(setup?: (instance: FastifyInstance) => void): Promise<FastifyInstance> {
  const instance = Fastify()
  if (setup) setup(instance)
  await registerAdminRoutes(instance, { ...baseDeps, auth, feedback: store })
  apps.push(instance)
  return instance
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const instance of apps ?? []) await instance.close()
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

const cookieOf = (r: { headers: Record<string, unknown> }): string =>
  String(([] as string[]).concat((r.headers["set-cookie"] as string | string[] | undefined) ?? [])[0] ?? "").split(";")[0] ?? ""

/** 内置 admin 的会话（部署时显式配置了初始口令，不强制改密）。 */
async function adminCookie(): Promise<string> {
  const r = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "admin", password: ADMIN_PASS } })
  expect(r.statusCode).toBe(200)
  return cookieOf(r)
}

/**
 * 建一个平台成员账号并登录（创建接口只出普通成员）。finish=false 时停在「初始密码待修改」的状态
 * （登录得到的就是待首次改密的会话）；finish=true 时完成首次改密，返回可直接使用的会话。
 */
async function account(username: string, finish = true): Promise<{ cookie: string; id: number }> {
  const created = auth.createPlatformUser({ username, name: `成员${username.slice(-2)}`, email: `${username}@example.com` })
  if (!created.ok) throw new Error(created.code)
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: created.initialPassword } })
  expect(login.statusCode).toBe(200)
  const cookie = cookieOf(login)
  if (!finish) return { cookie, id: created.user.id }
  const changed = await app.inject({
    method: "POST", url: "/api/auth/change-password", headers: { cookie },
    payload: { currentPassword: created.initialPassword, newPassword: ACCOUNT_PASS },
  })
  expect(changed.statusCode, changed.body).toBe(200)
  return { cookie, id: created.user.id }
}

/**
 * 旧数据里停在「初始密码待修改」的管理员账号：创建接口已不再出管理员，所以直接写进账号文件。
 * 登录得到的就是待首次改密的管理员会话，用来验证首次改密门禁对管理员同样生效。
 */
async function pendingLegacyAdmin(username: string): Promise<{ cookie: string; id: number }> {
  const id = appendLegacyAdmin(auth, path.join(dir, "eabot_config"), username, { password: ACCOUNT_PASS, mustChangePassword: true })
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: ACCOUNT_PASS } })
  expect(login.statusCode).toBe(200)
  return { cookie: cookieOf(login), id }
}

const memberCookie = async (username = "wx200001") => (await account(username)).cookie

/** 只有文件头与少量字节的图片样本：类型判定只看文件头，样本无需是完整可解码的图片。 */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("IHDR", "latin1")])
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const GIF = Buffer.from("GIF89a\u0000\u0000", "latin1")
/** RIFF 头：4 字节标识 + 4 字节长度，之后才是 WEBP / WAVE 等子格式标识。 */
const WEBP = Buffer.from("RIFF\u0010\u0000\u0000\u0000WEBPVP8 ", "latin1")

const image = (data: Buffer, mime: unknown = "application/octet-stream") => ({ data: data.toString("base64"), mime })
const submission = (extra: Record<string, unknown> = {}) => ({ category: "issue", description: "登录后页面空白", images: [], ...extra })
const submit = (cookie: string, payload: unknown = submission()) =>
  app.inject({ method: "POST", url: SUBMIT, headers: { cookie }, payload: payload as never })
const mine = (cookie: string, query = "") => app.inject({ url: `${MINE}${query}`, headers: { cookie } })
const item = (id: string) => `${SUBMIT}/${id}`
const imageOf = (id: string, index: string) => `${item(id)}/images/${index}`
const statusOf = (id: string) => `${ADMIN_LIST}/${id}/status`
const patchStatus = (cookie: string, id: string, payload: unknown = { status: "resolved" }) =>
  app.inject({ method: "PATCH", url: statusOf(id), headers: { cookie }, payload: payload as never })
const descriptions = (r: Response) => (r.json().items as Array<{ description: string }>).map((x) => x.description)

const storeFile = () => runtimeDataPath(dir, "feedback", "isolated")
const imagesRoot = () => feedbackImagesDir(dir, "isolated")
const storedItems = () => (JSON.parse(readFileSync(storeFile(), "utf8")) as { version: number; items: Array<Record<string, any>> }).items
const statusAudits = () => readAdminAudit(dir).filter((x): x is AdminAuditRecord => x.action === "feedback-status-update")
const tempFiles = () => listFiles(path.join(dir, "data")).filter((file) => file.endsWith(".tmp"))

function listFiles(root: string): string[] {
  if (!existsSync(root)) return []
  const out: string[] = []
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else out.push(full)
    }
  }
  walk(root)
  return out
}

/** 目录内全部文件的大小之和。 */
const dirSize = (target: string) => readdirSync(target).reduce((sum, name) => sum + statSync(path.join(target, name)).size, 0)

/** 统一的错误响应断言：状态码、稳定 code、非空文案与 no-store。 */
function expectRejected(r: Response, status: number, code: string, label = ""): void {
  expect(r.statusCode, label).toBe(status)
  expect(r.json(), label).toMatchObject({ ok: false, code })
  expect(typeof r.json().error, label).toBe("string")
  expect(r.headers["cache-control"], label).toBe("no-store")
}

/**
 * 让「替换到指定目标」的原子写入失败（不可重试的错误码），其余写入照常；
 * 返回解除注入的函数，须在请求完成之后调用。
 */
function failRenameTo(match: (to: string) => boolean): () => void {
  const rename = fs.renameSync
  const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (match(String(to))) throw Object.assign(new Error("synthetic EROFS"), { code: "EROFS" })
    return rename(from, to)
  })
  return () => spy.mockRestore()
}

const toStoreFile = (to: string) => path.resolve(to) === path.resolve(storeFile())
const inImagesRoot = (to: string) => path.resolve(to).startsWith(path.resolve(imagesRoot()) + path.sep)

describe("提交：校验与落盘", () => {
  it("提交成功：无图、单图与 6 张图都返回契约视图；图片按文件头识别类型，落在以反馈 ID 命名的目录", async () => {
    await mk()
    const cookie = await memberCookie()

    const plain = await submit(cookie)
    expect(plain.statusCode).toBe(200)
    expect(plain.headers["cache-control"]).toBe("no-store")
    expect(Object.keys(plain.json())).toEqual(["ok", "feedback"])
    const view = plain.json().feedback
    expect(Object.keys(view)).toEqual(VIEW_KEYS)
    expect(view).toMatchObject({ category: "issue", description: "登录后页面空白", status: "pending", resolvedAt: null, images: [] })
    expect(view.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(view.createdAt).toMatch(ISO_RE)
    expect(view.updatedAt).toBe(view.createdAt)
    // 用户侧视图不带提交账号身份，也不暴露落盘文件名。
    for (const secret of ["userId", "username", "displayName", "file"]) expect(plain.body).not.toContain(secret)

    const one = await submit(cookie, submission({ images: [image(PNG, "image/png")] }))
    expect(one.statusCode).toBe(200)
    expect(one.json().feedback.images).toEqual([{ index: 0, mime: "image/png", size: PNG.length }])
    const oneDir = path.join(imagesRoot(), one.json().feedback.id)
    const oneFiles = readdirSync(oneDir)
    expect(oneFiles).toHaveLength(1)
    expect(oneFiles[0]).toMatch(/^[0-9a-f-]{36}\.png$/)
    expect(readFileSync(path.join(oneDir, oneFiles[0]!))).toEqual(PNG)

    // 客户端声明的 mime 不参与判定：全部声明为 text/plain，仍按文件头落成各自的类型与扩展名。
    const samples = [PNG, JPEG, GIF, WEBP, PNG, JPEG]
    const six = await submit(cookie, submission({ category: "other", images: samples.map((data) => image(data, "text/plain")) }))
    expect(six.statusCode).toBe(200)
    expect(six.json().feedback.images.map((x: { index: number; mime: string; size: number }) => [x.index, x.mime, x.size])).toEqual([
      [0, "image/png", PNG.length], [1, "image/jpeg", JPEG.length], [2, "image/gif", GIF.length],
      [3, "image/webp", WEBP.length], [4, "image/png", PNG.length], [5, "image/jpeg", JPEG.length],
    ])
    expect(readdirSync(path.join(imagesRoot(), six.json().feedback.id)).map((name) => name.split(".")[1]).sort())
      .toEqual(["gif", "jpg", "jpg", "png", "png", "webp"])

    // 落盘结构：{ version, items }，记录含提交账号身份快照与图片元数据。
    expect(storeFile()).toBe(path.join(dir, "data", "smbot-dev", "smbot_feedback.json"))
    expect(imagesRoot()).toBe(path.join(dir, "data", "smbot-dev", "feedback-images"))
    const stored = JSON.parse(readFileSync(storeFile(), "utf8"))
    expect(stored.version).toBe(1)
    expect(stored.items).toHaveLength(3)
    const last = stored.items[2]
    expect(last).toMatchObject({
      id: six.json().feedback.id, userId: 2, username: "wx200001", displayName: "成员01",
      category: "other", description: "登录后页面空白", status: "pending", resolvedAt: null,
    })
    expect(Object.keys(last).sort()).toEqual(["category", "createdAt", "description", "displayName", "id", "images", "resolvedAt", "status", "updatedAt", "userId", "username"])
    const storedImage = last.images[0]
    expect(storedImage).toEqual({ file: `${last.id}/${path.basename(storedImage.file)}`, mime: "image/png", size: PNG.length })
    expect(path.basename(storedImage.file)).toMatch(/^[0-9a-f-]{36}\.png$/)
  })

  it("图片校验：第 7 张 too_many_images；类型、base64 或条目结构不合规 invalid_image；都不落任何文件", async () => {
    await mk()
    const cookies = [await memberCookie("wx200001"), await memberCookie("wx200002"), await memberCookie("wx200003")]
    const seven = await submit(cookies[0]!, submission({ images: Array.from({ length: 7 }, () => image(PNG)) }))
    expectRejected(seven, 400, "too_many_images")

    const png64 = PNG.toString("base64")
    const cases: Array<[string, unknown]> = [
      ["SVG", image(Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"><script/></svg>"), "image/svg+xml")],
      ["HTML", image(Buffer.from("<html><body>hi</body></html>"), "text/html")],
      ["纯文本", image(Buffer.from("hello world"), "image/png")],
      ["文件头被截断的 PNG", image(PNG.subarray(0, 4))],
      ["JPEG 缺第三个字节", image(Buffer.from([0xff, 0xd8, 0xe0]))],
      ["RIFF 但不是 WEBP", image(Buffer.from("RIFF\u0010\u0000\u0000\u0000WAVEfmt ", "latin1"), "image/webp")],
      ["空数据", { data: "", mime: "image/png" }],
      ["data URL 前缀", { data: `data:image/png;base64,${png64}`, mime: "image/png" }],
      // 末尾追加 0xFF 字节让标准 base64 里出现 + /，再换成 base64url 字符：应在 base64 校验处被拒（不是文件头处）。
      ["base64url 变体", { data: Buffer.concat([PNG, Buffer.from([0xfb, 0xef, 0xbe])]).toString("base64").replaceAll("+", "-").replaceAll("/", "_"), mime: "image/png" }],
      ["含换行", { data: `${png64}\n`, mime: "image/png" }],
      ["长度不是 4 的倍数", { data: "abcde", mime: "image/png" }],
      ["填充位置错误", { data: "AB=C", mime: "image/png" }],
      ["data 不是字符串", { data: 123, mime: "image/png" }],
      ["缺少 data", { mime: "image/png" }],
      ["缺少 mime", { data: png64 }],
      ["mime 不是字符串", { data: png64, mime: 1 }],
      ["条目带多余字段", { data: png64, mime: "image/png", name: "a.png" }],
      ["条目是字符串", png64],
    ]
    // 每个账号每小时 10 次：校验未通过的请求同样计数，这里用三个账号分摊这些用例。
    for (const [i, [label, bad]] of cases.entries()) {
      const r = await submit(cookies[i % cookies.length]!, submission({ images: [bad] }))
      expectRejected(r, 400, "invalid_image", label)
      if (label === "base64url 变体") expect(r.json().error, label).toContain("base64")
    }
    // 所有被拒的提交都没有留下记录、图片或临时文件。
    expect(existsSync(storeFile())).toBe(false)
    expect(listFiles(imagesRoot())).toEqual([])
    expect(tempFiles()).toEqual([])
  })

  it("图片大小：解码后超过 5 MiB 报 image_too_large，恰好 5 MiB 放行；明显超长的数据不解码直接拒绝", async () => {
    await mk()
    const a = await memberCookie("wx200001")
    const b = await memberCookie("wx200002")
    const padded = (size: number) => Buffer.concat([PNG, Buffer.alloc(size - PNG.length, 1)])

    expectRejected(await submit(a, submission({ images: [image(padded(FEEDBACK_IMAGE_MAX_BYTES + 1))] })), 400, "image_too_large")

    const exact = await submit(b, submission({ images: [image(padded(FEEDBACK_IMAGE_MAX_BYTES))] }))
    expect(exact.statusCode, exact.body.slice(0, 200)).toBe(200)
    expect(exact.json().feedback.images).toEqual([{ index: 0, mime: "image/png", size: FEEDBACK_IMAGE_MAX_BYTES }])
    expect(dirSize(path.join(imagesRoot(), exact.json().feedback.id))).toBe(FEEDBACK_IMAGE_MAX_BYTES)

    // 编码长度已超过 5 MiB 所需的最大 base64 长度：不经过解码与文件头识别，直接按超限拒绝。
    expectRejected(await submit(a, submission({ images: [{ data: "A".repeat(7_000_000), mime: "image/png" }] })), 400, "image_too_large")
    expect(storedItems()).toHaveLength(1)
  })

  it("描述校验：空、超长或含控制字符一律 400 invalid_description；2000 个码点、换行与表情放行并原样保存", async () => {
    await mk()
    const a = await memberCookie("wx200001")
    const b = await memberCookie("wx200002")
    const invalid: Array<[string, unknown]> = [
      ["空字符串", ""],
      ["纯空白", " \n\t "],
      ["不是字符串", 123],
      ["缺失", undefined],
      ["2001 个码点（表情按 1 个计）", "😀".repeat(2001)],
      ["控制字符 U+0001", "一\u0001二"],
      ["制表符", "一\t二"],
      ["回车换行", "一\r\n二"],
      ["行分隔符 U+2028", "一\u2028二"],
      ["段分隔符 U+2029", "一\u2029二"],
      ["DEL U+007F", "一\u007f二"],
      ["C1 控制 U+0085", "一\u0085二"],
      ["NUL", "一\u0000二"],
    ]
    // 每个账号每小时 10 次：分两个账号提交这些非法描述。
    for (const [i, [label, description]] of invalid.entries()) {
      expectRejected(await submit(i < 7 ? a : b, { category: "issue", description }), 400, "invalid_description", label)
    }
    expect(existsSync(storeFile())).toBe(false)

    const edge = await submit(b, submission({ description: "😀".repeat(2000) }))
    expect(edge.statusCode, edge.body.slice(0, 120)).toBe(200)
    expect(edge.json().feedback.description).toBe("😀".repeat(2000))

    const multiline = await submit(b, submission({ description: "  第一行\n\n第三行  " }))
    expect(multiline.statusCode).toBe(200)
    // 去首尾空白，保留换行（含空行）。
    expect(multiline.json().feedback.description).toBe("第一行\n\n第三行")
    expect(storedItems().map((x) => Array.from(x.description as string).length)).toEqual([2000, 8])
  })

  it("请求体白名单与 category：未知字段、非对象请求体、images 不是数组一律 400 invalid_request；category 只认枚举", async () => {
    await mk()
    const a = await memberCookie("wx200001")
    const b = await memberCookie("wx200002")
    const categories: Array<[string, unknown]> = [
      ["不在枚举内", "bug"], ["大小写变体", "Issue"], ["缺失", undefined], ["不是字符串", 1], ["空串", ""],
    ]
    for (const [label, category] of categories) {
      expectRejected(await submit(a, { category, description: "问题" }), 400, "invalid_category", label)
    }
    expectRejected(await submit(a, submission({ status: "resolved" })), 400, "invalid_request", "顶层多余字段 status")
    expectRejected(await submit(a, { category: "issue", description: "问题", userId: 1 }), 400, "invalid_request", "顶层多余字段 userId")
    expectRejected(await submit(a, submission({ images: null })), 400, "invalid_request", "images 为 null")
    expectRejected(await submit(a, submission({ images: "a" })), 400, "invalid_request", "images 不是数组")

    // 请求体不是对象（数组 / JSON 标量 / 文本）：不进入任何字段校验。
    const nonObjects: Array<[string, Record<string, string>]> = [
      ["[]", { "content-type": "application/json" }],
      ["null", { "content-type": "application/json" }],
      ["1", { "content-type": "application/json" }],
      ["str", { "content-type": "text/plain" }],
    ]
    for (const [payload, headers] of nonObjects) {
      expectRejected(
        await app.inject({ method: "POST", url: SUBMIT, headers: { cookie: b, ...headers }, payload: payload as never }),
        400, "invalid_request", JSON.stringify(payload),
      )
    }
    expect(existsSync(storeFile())).toBe(false)
  })

  it("提交请求体上限 48 MiB（路由级 bodyLimit）：超过时 413，不进入处理器，也不占用限频额度", async () => {
    await mk()
    const cookie = await memberCookie()
    const oversized = await submit(cookie, { category: "issue", description: "x".repeat(48 * 1024 * 1024 + 1), images: [] })
    expect(oversized.statusCode).toBe(413)
    // 错误体与 Fastify 默认的请求体超限错误一致（没有 ok / 业务 code）；前端按状态码 413 提示。
    expect(oversized.json()).toMatchObject({ statusCode: 413, code: "FST_ERR_CTP_BODY_TOO_LARGE", error: "Payload Too Large" })
    expect(oversized.headers["cache-control"]).toBe("no-store")
    expect(existsSync(storeFile())).toBe(false)
    expect(store.inFlightSubmissions).toBe(0)
    // 请求体在解析阶段就被拒，没有进入处理器：不计数、不落盘。
    expect((await submit(cookie)).statusCode).toBe(200)
  })
})

/** 等待条件成立：inject 下的请求体读取与钩子都异步推进；超时抛错。 */
async function until(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

/** 轮询直到名额全部归还。 */
const untilIdle = () => until(() => store.inFlightSubmissions === 0, "提交名额归还")

/** 让已排队的异步收尾（响应结束后的钩子等）跑完。 */
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

/**
 * 惰性请求体：在调用 end() 之前不产出任何数据，用来模拟还在上传中的客户端。
 * 门禁若在读取请求体之前拒绝，inject 会立即返回而不等请求体；若流程继续，inject 会一直挂起。
 */
const heldBody = () => new PassThrough()

const JSON_HEADERS = { "content-type": "application/json" }

/**
 * 发起一个「请求体尚未开始上传」的提交。
 * 必须带 content-type：Fastify 会把既无内容类型、又无内容长度的请求当作没有请求体，直接进处理器而不经过解析流程，
 * 那样门禁根本不会执行（真实客户端提交 JSON 一定带 content-type）。
 */
const heldSubmit = (target: FastifyInstance, headers: Record<string, string>, body: PassThrough = heldBody()) =>
  target.inject({ method: "POST", url: SUBMIT, headers: { ...JSON_HEADERS, ...headers }, payload: body })

/** 以原始文本作为 JSON 请求体提交（用于构造非法 JSON）。 */
const submitRawJson = (cookie: string, text: string) =>
  app.inject({ method: "POST", url: SUBMIT, headers: { cookie, ...JSON_HEADERS }, payload: text })

/** Fastify 在请求体解析阶段产生的错误体没有 ok / 业务 code：按状态码与 Fastify 的错误码断言。 */
function expectParserError(r: Response, status: number, code: string, label = ""): void {
  expect(r.statusCode, label).toBe(status)
  expect(r.json(), label).toMatchObject({ statusCode: status, code })
}

describe("提交门禁：读取请求体之前拒绝", () => {
  it("未登录 401、仅 Bearer 403 session_required、待首次改密 403、跨站 403：请求体还没开始上传就应答，也不占名额", async () => {
    await mk()
    const forced = (await account("wx200002", false)).cookie
    const member = await memberCookie()
    const cases: Array<[string, Record<string, string>, number, string]> = [
      ["未登录", {}, 401, "login_required"],
      ["仅全局 Bearer", BEARER, 403, "session_required"],
      ["待首次改密的会话", { cookie: forced }, 403, "password_change_required"],
      ["伪造的会话", { cookie: "smbot_session=forged-token-value" }, 401, "login_required"],
      ["跨站写请求", { cookie: member, origin: "https://evil.example" }, 403, "origin_rejected"],
    ]
    for (const [label, headers, status, code] of cases) {
      // 请求体是一个尚未产出任何数据的流：如果流程没有被门禁截住，请求会一直等待上传而超时。
      const r = await heldSubmit(app, headers)
      expect(r.statusCode, label).toBe(status)
      expect(r.json(), label).toEqual({ ok: false, code, error: expect.any(String) })
      expect(r.headers["cache-control"], label).toBe("no-store")
    }
    expect(store.inFlightSubmissions).toBe(0)
    expect(existsSync(storeFile())).toBe(false)
  })

  it("非法 JSON 请求体不会被解析：未登录得到 401（而不是 400），仅 Bearer 得到 403 session_required", async () => {
    await mk()
    const invalid = "{ this is not json"
    const anonymous = await app.inject({ method: "POST", url: SUBMIT, headers: { "content-type": "application/json" }, payload: invalid })
    expect(anonymous.statusCode).toBe(401)
    expect(anonymous.json()).toEqual({ ok: false, error: "请先登录", code: "login_required" })
    const bearer = await app.inject({ method: "POST", url: SUBMIT, headers: { ...BEARER, "content-type": "application/json" }, payload: invalid })
    expect(bearer.statusCode).toBe(403)
    expect(bearer.json()).toEqual({ ok: false, error: "意见反馈需要登录会话（令牌方式不能使用）", code: "session_required" })
    // 对照：已登录会话的同一个请求体会进入解析并得到 400，说明上面两个响应确实发生在解析之前。
    const member = await memberCookie()
    expectParserError(await submitRawJson(member, invalid), 400, "FST_ERR_CTP_INVALID_JSON_BODY", "已登录时的非法 JSON")
    await untilIdle()
  })

  it("门禁拒绝的写请求沿用全局钩子的审计：带身份的拒绝落 access-denied，匿名与仅 Bearer 不落", async () => {
    await mk()
    const forced = (await account("wx200002", false)).cookie
    const member = await memberCookie()
    const send = (headers: Record<string, string>) => heldSubmit(app, headers)
    await send({})
    await send(BEARER)
    await send({ cookie: forced })
    await send({ cookie: member, origin: "https://evil.example" })
    expect(readAdminAudit(dir).filter((x) => x.action === "access-denied").map((x) => [x.operator, x.target, x.scope, x.allowed])).toEqual([
      ["wx200002", "/api/feedback", "尚未完成首次改密，拒绝访问", false],
      ["wx200001", "/api/feedback", "跨站请求，拒绝", false],
    ])
  })

  it("声明的 content-length 超过 48 MiB 时提前 413：不读请求体、不占名额、不占限频额度；身份判定先于长度判定", async () => {
    await mk()
    const cookie = await memberCookie()
    const oversized = { "content-length": String(48 * 1024 * 1024 + 1) }
    const anonymous = await heldSubmit(app, oversized)
    expect(anonymous.statusCode).toBe(401)
    const limited = await heldSubmit(app, { cookie, ...oversized })
    expect(limited.statusCode).toBe(413)
    // 与 Fastify 默认的请求体超限错误体一致。
    expect(limited.json()).toEqual({ statusCode: 413, code: "FST_ERR_CTP_BODY_TOO_LARGE", error: "Payload Too Large", message: "Request body is too large" })
    expect(limited.headers["cache-control"]).toBe("no-store")
    expect(store.inFlightSubmissions).toBe(0)
    // 10 次超限请求不占额度：随后仍能提交 10 次，第 11 次才被限频。
    for (let i = 0; i < 10; i++) {
      expect((await heldSubmit(app, { cookie, ...oversized })).statusCode).toBe(413)
    }
    for (let i = 0; i < 10; i++) expect((await submit(cookie)).statusCode).toBe(200)
    expectRejected(await submit(cookie), 429, "rate_limited")
  })
})

describe("限频与并发名额：多路由实例共用", () => {
  it("限频窗口挂在存储实例上：两个路由实例（模拟 3111 与 4182）合计每账号每小时 10 次", async () => {
    await mk()
    const other = await startApp()
    const cookie = await memberCookie()
    for (let i = 0; i < 10; i++) expect((await submit(cookie)).statusCode).toBe(200)
    expectRejected(await submit(cookie), 429, "rate_limited", "第一个实例上的第 11 次")
    const viaOther = await other.inject({ method: "POST", url: SUBMIT, headers: { cookie }, payload: submission() })
    expectRejected(viaOther, 429, "rate_limited", "第二个实例上的第 11 次")
    expect(viaOther.json().retryAfter).toBeGreaterThanOrEqual(1)
    expect(storedItems()).toHaveLength(10)
    // 其它账号在两个实例上各有自己的额度。
    const second = await memberCookie("wx200002")
    expect((await submit(second)).statusCode).toBe(200)
    expect((await other.inject({ method: "POST", url: SUBMIT, headers: { cookie: second }, payload: submission() })).statusCode).toBe(200)
  })

  it("并发名额最多 2 个且跨实例共用：第 3 个提交在读取请求体之前得到 503 feedback_busy；前面的提交完成后名额归还", async () => {
    await mk()
    const other = await startApp()
    const a = await memberCookie("wx200001")
    const b = await memberCookie("wx200002")
    // 两个请求已通过门禁，但请求体还没有开始上传：它们占住全部名额。
    const bodies = Array.from({ length: FEEDBACK_SUBMIT_CONCURRENCY }, heldBody)
    const pending = bodies.map((body) => heldSubmit(app, { cookie: a }, body))
    await until(() => store.inFlightSubmissions === FEEDBACK_SUBMIT_CONCURRENCY, "提交占用全部名额")

    const busy = await heldSubmit(app, { cookie: b })
    expectRejected(busy, 503, "feedback_busy", "第 3 个提交")
    expect(busy.json()).toEqual({ ok: false, code: "feedback_busy", error: "反馈提交繁忙，请稍后再试" })
    // 名额是全进程的：换到另一个路由实例上同样被拒。
    expectRejected(await heldSubmit(other, { cookie: b }), 503, "feedback_busy", "另一个路由实例上的第 3 个提交")
    // 被忙拒绝的请求没有读取请求体，也不占名额。
    expect(store.inFlightSubmissions).toBe(FEEDBACK_SUBMIT_CONCURRENCY)
    expect(existsSync(storeFile())).toBe(false)

    for (const body of bodies) body.end(JSON.stringify(submission()))
    const finished = await Promise.all(pending)
    for (const [i, done] of finished.entries()) expect(done.statusCode, `第 ${i + 1} 个提交`).toBe(200)
    await untilIdle()
    expect(storedItems()).toHaveLength(FEEDBACK_SUBMIT_CONCURRENCY)
    // 名额归还后，被忙拒绝的账号可以正常提交。
    expect((await submit(b)).statusCode).toBe(200)
    await untilIdle()
  })

  it("名额归零：提交成功、校验失败、请求体解析失败之后名额都归还；解析失败的请求同样占用限频额度", async () => {
    await mk()
    const cookie = await memberCookie()
    expect((await submit(cookie)).statusCode).toBe(200)
    await untilIdle()
    expectRejected(await submit(cookie, submission({ category: "bad" })), 400, "invalid_category")
    await untilIdle()
    const invalid = "{ this is not json"
    // 通过门禁的请求到此共 10 次（1 次成功、1 次校验失败、8 次解析失败），额度用完；
    // 之后的请求在门禁处得到 429，请求体不再被读取。
    for (let i = 0; i < 8; i++) {
      expectParserError(await submitRawJson(cookie, invalid), 400, "FST_ERR_CTP_INVALID_JSON_BODY", `非法 JSON 第 ${i + 1} 次`)
      await untilIdle()
    }
    expectRejected(await submitRawJson(cookie, invalid), 429, "rate_limited", "额度用完之后")
    expect(store.inFlightSubmissions).toBe(0)
    expect(storedItems()).toHaveLength(1)
  })

  it("客户端在上传中途断开：名额由 onRequestAbort 归还；请求体随后到齐、响应结束时不会重复扣减", async () => {
    await mk()
    let raw: IncomingMessage | undefined
    const instance = await startApp((target) => {
      target.addHook("onRequest", (req, _reply, done) => {
        raw = req.raw
        done()
      })
    })
    const cookie = await memberCookie()
    const body = heldBody()
    const pending = heldSubmit(instance, { cookie }, body)
    await until(() => store.inFlightSubmissions === 1 && raw !== undefined, "提交占用名额")

    // 真实连接上，客户端在请求体接收完之前断开时 Node 会把 aborted 置为 true 并发出 close。
    // light-my-request 只发 close、不改 aborted，这里按 Node 的行为补上，才能走到 onRequestAbort。
    raw!.aborted = true
    raw!.emit("close")
    await untilIdle()

    body.end(JSON.stringify(submission()))
    const late = await pending
    expect(late.statusCode).toBe(200)
    await untilIdle()
    expect(store.inFlightSubmissions).toBe(0)
  })

  it("连接在响应结束前关闭：res 的 close 兜底归还名额，之后 onResponse 触发也不会重复扣减", async () => {
    await mk()
    let rawReply: ServerResponse | undefined
    const instance = await startApp((target) => {
      target.addHook("onRequest", (_req, reply, done) => {
        rawReply = reply.raw
        done()
      })
    })
    const cookie = await memberCookie()
    const body = heldBody()
    const pending = heldSubmit(instance, { cookie }, body)
    // 模拟的响应被关闭后，inject 会以「连接重置」结束；真实连接上客户端早已离开，结果同样无人接收。
    const aborted = pending.catch((error: unknown) => error)
    await until(() => store.inFlightSubmissions === 1 && rawReply !== undefined, "提交占用名额")
    // 请求体尚未收完、响应尚未开始，连接关闭：ServerResponse 发出 close。
    rawReply!.emit("close")
    await untilIdle()
    expect(await aborted).toMatchObject({ code: "LIGHT_ECONNRESET" })

    // 请求体随后到齐，处理器照常跑完并触发 onResponse：凭证已经用过，计数不会变成负数。
    body.end(JSON.stringify(submission()))
    await until(() => existsSync(storeFile()), "处理器完成")
    await settle()
    expect(storedItems()).toHaveLength(1)
    expect(store.inFlightSubmissions).toBe(0)
  })

  it("存储层准入：名额上限 2、归还凭证幂等、名额已满时不占限频额度、租约 120 秒到期自动归还", async () => {
    await mk()
    // 并发上限 2：审查实测单个满额提交的 RSS 增量约 191 MiB；租约 120 秒：40 MB 在 1 MB/s 的慢网上约需 40 秒。
    expect(FEEDBACK_SUBMIT_CONCURRENCY).toBe(2)
    expect(FEEDBACK_SUBMIT_LEASE_MS).toBe(120_000)

    const held = [store.admitSubmission(1), store.admitSubmission(1)]
    expect(held.every((x) => x.ok)).toBe(true)
    expect(store.inFlightSubmissions).toBe(2)
    expect(store.admitSubmission(3)).toEqual({ ok: false, reason: "busy" })

    // 归还凭证重复调用只扣减一次；之后的准入恢复正常。
    for (const admission of held) if (admission.ok) admission.release()
    for (const admission of held) if (admission.ok) admission.release()
    expect(store.inFlightSubmissions).toBe(0)
    const again = store.admitSubmission(3)
    expect(again.ok).toBe(true)
    if (again.ok) again.release()

    // 名额已满时被拒的请求不占限频额度：账号 4 被忙拒绝一次之后仍有完整的 10 次。
    const blockers = Array.from({ length: FEEDBACK_SUBMIT_CONCURRENCY }, () => store.admitSubmission(9))
    expect(store.admitSubmission(4)).toEqual({ ok: false, reason: "busy" })
    for (const admission of blockers) if (admission.ok) admission.release()
    const passed: boolean[] = []
    for (let i = 0; i < 10; i++) {
      const admission = store.admitSubmission(4)
      passed.push(admission.ok)
      if (admission.ok) admission.release()
    }
    expect(passed).toEqual(Array.from({ length: 10 }, () => true))
    const limited = store.admitSubmission(4)
    expect(limited.ok).toBe(false)
    if (!limited.ok) {
      expect(limited.reason).toBe("rate_limited")
      expect(limited.retryAfter).toBeGreaterThanOrEqual(1)
    }

    // 租约：归还触发点都没有出现时，到期后名额自动归还。
    vi.useFakeTimers()
    const leased: Array<{ release: () => void }> = []
    for (let i = 0; i < FEEDBACK_SUBMIT_CONCURRENCY; i++) {
      const admission = store.admitSubmission(100 + i)
      if (admission.ok) leased.push(admission)
    }
    expect(store.inFlightSubmissions).toBe(FEEDBACK_SUBMIT_CONCURRENCY)
    vi.advanceTimersByTime(FEEDBACK_SUBMIT_LEASE_MS - 1)
    expect(store.inFlightSubmissions).toBe(FEEDBACK_SUBMIT_CONCURRENCY)
    vi.advanceTimersByTime(1)
    expect(store.inFlightSubmissions).toBe(0)
    // 租约归还之后再调用凭证不会把计数扣成负数。
    for (const admission of leased) admission.release()
    expect(store.inFlightSubmissions).toBe(0)
  })
})

describe("限频、查询与删除（用户侧）", () => {
  it("提交限频：同一账号每小时 10 次，超限 429 并给出 retryAfter；校验未通过的请求同样计数，其它账号与查询接口不受影响", async () => {
    await mk()
    const a = await memberCookie("wx200001")
    const b = await memberCookie("wx200002")
    for (let i = 0; i < 10; i++) expect((await submit(a)).statusCode).toBe(200)
    const limited = await submit(a)
    expect(limited.statusCode).toBe(429)
    expect(limited.headers["cache-control"]).toBe("no-store")
    const body = limited.json()
    expect(body).toEqual({ ok: false, code: "rate_limited", error: expect.stringContaining("秒后再试"), retryAfter: expect.any(Number) })
    expect(body.retryAfter).toBeGreaterThanOrEqual(1)
    expect(body.retryAfter).toBeLessThanOrEqual(3600)
    expect(String(limited.headers["retry-after"])).toBe(String(body.retryAfter))

    for (let i = 0; i < 10; i++) expect((await submit(b, submission({ category: "bad" }))).statusCode).toBe(400)
    expectRejected(await submit(b), 429, "rate_limited", "非法请求体用完额度之后")

    // 其它账号有自己的额度；查询接口不限频。
    expect((await submit(await memberCookie("wx200003"))).statusCode).toBe(200)
    expect((await mine(a)).statusCode).toBe(200)
    expect(storedItems()).toHaveLength(11)
  })

  it("我的反馈：只返回本人的，新的在前；分页缺省每页 20 条、最大 100，非法 400 invalid_pagination", async () => {
    await mk()
    const a = await memberCookie("wx200001")
    const b = await memberCookie("wx200002")
    for (const description of ["第一条", "第二条", "第三条"]) expect((await submit(a, submission({ description }))).statusCode).toBe(200)
    expect((await submit(b, submission({ description: "别人的" }))).statusCode).toBe(200)

    const all = await mine(a)
    expect(all.statusCode).toBe(200)
    expect(all.headers["cache-control"]).toBe("no-store")
    expect(Object.keys(all.json())).toEqual(["ok", "total", "page", "pageSize", "items"])
    expect(all.json()).toMatchObject({ ok: true, total: 3, page: 1, pageSize: 20 })
    expect(descriptions(all)).toEqual(["第三条", "第二条", "第一条"])
    expect(Object.keys(all.json().items[0])).toEqual(VIEW_KEYS)
    expect(all.body).not.toContain("别人的")
    expect(descriptions(await mine(b))).toEqual(["别人的"])

    expect((await mine(a, "?pageSize=2")).json()).toMatchObject({ ok: true, total: 3, page: 1, pageSize: 2 })
    expect(descriptions(await mine(a, "?pageSize=2"))).toEqual(["第三条", "第二条"])
    expect((await mine(a, "?page=2&pageSize=2")).json()).toMatchObject({ ok: true, total: 3, page: 2, pageSize: 2 })
    expect(descriptions(await mine(a, "?page=2&pageSize=2"))).toEqual(["第一条"])
    expect((await mine(a, "?page=3&pageSize=2")).json().items).toEqual([])
    expect((await mine(a, "?page=999999999999")).json()).toMatchObject({ total: 3, items: [] })
    expect((await mine(a, "?pageSize=100")).json().pageSize).toBe(100)
    expect((await mine(a, "?pageSize=1")).json().pageSize).toBe(1)

    for (const query of [
      "?page=0", "?page=-1", "?page=1.5", "?page=abc", "?page=", "?page=1&page=2", "?page=1e2", "?page=%201",
      "?pageSize=101", "?pageSize=0", "?pageSize=", "?pageSize=2.5", "?pageSize=abc",
    ]) {
      expectRejected(await mine(a, query), 400, "invalid_pagination", query)
    }
  })

  it("删除：只能删本人的，他人 ID 与不存在同形 404；删除后记录与图片目录一并清除", async () => {
    await mk()
    const a = await memberCookie("wx200001")
    const b = await memberCookie("wx200002")
    const id = (await submit(a, submission({ images: [image(PNG)] }))).json().feedback.id
    const remove = (cookie: string, target: string) => app.inject({ method: "DELETE", url: item(target), headers: { cookie } })

    const foreign = await remove(b, id)
    const missing = await remove(b, MISSING_ID)
    expectRejected(foreign, 404, "not_found", "删除他人的反馈")
    expect(foreign.body).toBe(missing.body)
    expect((await mine(a)).json().total).toBe(1)
    expect((await app.inject({ url: imageOf(id, "0"), headers: { cookie: a } })).statusCode).toBe(200)
    expectRejected(await remove(a, MISSING_ID), 404, "not_found", "不存在的 ID")
    expectRejected(await remove(a, "not-a-uuid"), 404, "not_found", "ID 格式非法")

    const removed = await remove(a, id)
    expect(removed.statusCode).toBe(200)
    expect(removed.headers["cache-control"]).toBe("no-store")
    expect(removed.json()).toEqual({ ok: true })
    expect((await mine(a)).json()).toMatchObject({ ok: true, total: 0, items: [] })
    expect(storedItems()).toEqual([])
    expect(existsSync(path.join(imagesRoot(), id))).toBe(false)
    expect((await app.inject({ url: imageOf(id, "0"), headers: { cookie: a } })).statusCode).toBe(404)
    expectRejected(await remove(a, id), 404, "not_found", "重复删除")
  })

  it("取图：本人与管理员可取，他人 404；返回落盘时判定的类型、inline、no-store；下标越界或格式非法 404", async () => {
    await mk()
    const a = await memberCookie("wx200001")
    const b = await memberCookie("wx200002")
    const admin = await adminCookie()
    const id = (await submit(a, submission({ images: [image(PNG), image(JPEG, "image/jpeg")] }))).json().feedback.id
    const fetchImage = (cookie: string, target: string, index: string) => app.inject({ url: imageOf(target, index), headers: { cookie } })

    const own = await fetchImage(a, id, "0")
    expect(own.statusCode).toBe(200)
    expect(own.headers["content-type"]).toBe("image/png")
    expect(own.headers["content-disposition"]).toBe("inline")
    expect(own.headers["x-content-type-options"]).toBe("nosniff")
    expect(own.headers["cache-control"]).toBe("no-store")
    expect(own.rawPayload.equals(PNG)).toBe(true)
    const asAdmin = await fetchImage(admin, id, "1")
    expect(asAdmin.statusCode).toBe(200)
    expect(asAdmin.headers["content-type"]).toBe("image/jpeg")
    expect(asAdmin.rawPayload.equals(JPEG)).toBe(true)

    const foreign = await fetchImage(b, id, "0")
    const missing = await fetchImage(b, MISSING_ID, "0")
    expectRejected(foreign, 404, "not_found", "取他人的图片")
    expect(foreign.body).toBe(missing.body)
    for (const index of ["2", "-1", "abc", "1.0", "01", "1x"]) {
      expectRejected(await fetchImage(a, id, index), 404, "not_found", `下标 ${index}`)
    }
    expectRejected(await fetchImage(admin, "not-a-uuid", "0"), 404, "not_found", "ID 格式非法")
    // 缺少下标的路径不匹配任何路由：按未匹配的 /api/* 处理，同样是 404。
    expect((await app.inject({ url: `${item(id)}/images`, headers: { cookie: a } })).statusCode).toBe(404)
  })
})

describe("身份与来源门禁", () => {
  it("用户侧只认 Cookie 会话：未登录 401 login_required，仅全局 Bearer 403 session_required，待首次改密 403；全部 no-store 且不落数据", async () => {
    await mk()
    const forced = (await account("wx200003", false)).cookie
    const targets: Array<[string, (headers: Record<string, string>) => Promise<Response>]> = [
      ["提交", (headers) => app.inject({ method: "POST", url: SUBMIT, headers, payload: submission() })],
      ["查询", (headers) => app.inject({ url: MINE, headers })],
      ["删除", (headers) => app.inject({ method: "DELETE", url: item(MISSING_ID), headers })],
      ["取图", (headers) => app.inject({ url: imageOf(MISSING_ID, "0"), headers })],
    ]
    for (const [label, send] of targets) {
      const anonymous = await send({})
      expect(anonymous.statusCode, label).toBe(401)
      expect(anonymous.json(), label).toEqual({ ok: false, error: "请先登录", code: "login_required" })
      expect(anonymous.headers["cache-control"], label).toBe("no-store")
      expectRejected(await send(BEARER), 403, "session_required", `${label}（仅 Bearer）`)
      expectRejected(await send({ cookie: forced }), 403, "password_change_required", `${label}（待首次改密）`)
    }
    expect(existsSync(storeFile())).toBe(false)

    // Bearer 与会话同时携带时全局钩子会提前放行：处理器仍只认会话账号——成员按本人身份提交，待首次改密的会话照样被拒。
    const member = await memberCookie()
    const hybrid = await app.inject({ method: "POST", url: SUBMIT, headers: { ...BEARER, cookie: member }, payload: submission() })
    expect(hybrid.statusCode).toBe(200)
    expectRejected(
      await app.inject({ method: "POST", url: SUBMIT, headers: { ...BEARER, cookie: forced }, payload: submission() }),
      403, "password_change_required", "Bearer + 待首次改密会话",
    )
    expect(storedItems().map((x) => x.username)).toEqual(["wx200001"])
  })

  it("跨站写请求 403 origin_rejected：提交、删除与状态修改都拒绝，且不消耗限频额度、不改动数据", async () => {
    await mk()
    const member = await memberCookie()
    const admin = await adminCookie()
    const foreign = { cookie: member, origin: "https://evil.example" }
    const post = await app.inject({ method: "POST", url: SUBMIT, headers: foreign, payload: submission() })
    expect(post.statusCode).toBe(403)
    expect(post.json()).toEqual({ ok: false, error: "不允许跨站请求", code: "origin_rejected" })
    expectRejected(await app.inject({ method: "DELETE", url: item(MISSING_ID), headers: foreign }), 403, "origin_rejected", "跨站删除")
    expectRejected(
      await app.inject({ method: "PATCH", url: statusOf(MISSING_ID), headers: { cookie: admin, origin: "https://evil.example" }, payload: { status: "resolved" } }),
      403, "origin_rejected", "跨站修改状态",
    )
    expect(existsSync(storeFile())).toBe(false)
    // 显式同源的 Origin 与不带 Origin 都放行；跨站请求在读取请求体之前就被提交门禁拒绝，不占用限频额度。
    const sameOrigin = await app.inject({ method: "POST", url: SUBMIT, headers: { cookie: member, origin: "http://localhost" }, payload: submission() })
    expect(sameOrigin.statusCode).toBe(200)
    expect((await submit(member)).statusCode).toBe(200)
  })

  it("管理侧只对管理员会话开放：匿名 401，仅 Bearer 与普通成员 403 admin_required，待首次改密 403（带不带 Bearer 都一样）；被拒的写请求进入审计", async () => {
    await mk()
    const member = await memberCookie()
    const forced = (await pendingLegacyAdmin("wx200002")).cookie
    const admin = await adminCookie()
    const targets: Array<[string, (headers: Record<string, string>) => Promise<Response>]> = [
      ["列表", (headers) => app.inject({ url: ADMIN_LIST, headers })],
      ["待处理数", (headers) => app.inject({ url: ADMIN_PENDING, headers })],
      ["修改状态", (headers) => app.inject({ method: "PATCH", url: statusOf(MISSING_ID), headers, payload: { status: "resolved" } })],
    ]
    for (const [label, send] of targets) {
      const anonymous = await send({})
      expect(anonymous.statusCode, label).toBe(401)
      expect(anonymous.json(), label).toEqual({ ok: false, error: "请先登录", code: "login_required" })
      const bearer = await send(BEARER)
      expect(bearer.statusCode, label).toBe(403)
      expect(bearer.json(), label).toEqual({ ok: false, error: "仅管理员可执行此操作", code: "admin_required" })
      expectRejected(await send({ cookie: member }), 403, "admin_required", `${label}（成员）`)
      // Bearer 与成员 Cookie 同时带：全局 Bearer 不能把成员会话抬成管理员。
      expectRejected(await send({ ...BEARER, cookie: member }), 403, "admin_required", `${label}（Bearer + 成员）`)
      expectRejected(await send({ cookie: forced }), 403, "password_change_required", `${label}（待首次改密）`)
      // Bearer 与待首次改密的管理员会话同时带：全局钩子因 Bearer 提前放行，处理器仍按首次改密门禁拒绝。
      expectRejected(await send({ ...BEARER, cookie: forced }), 403, "password_change_required", `${label}（Bearer + 待首次改密的管理员）`)
      // 对照：Bearer 与已完成首次改密的管理员会话同时带则照常放行（修改状态的目标不存在，所以是 404）。
      const allowed = await send({ ...BEARER, cookie: admin })
      expect(allowed.statusCode, `${label}（Bearer + 管理员）`).toBe(label === "修改状态" ? 404 : 200)
    }
    // 只有带身份的写请求被拒才进入审计；读取被拒不落审计。
    // 仅 Cookie 的待首次改密会话在全局钩子就被拒绝（不到处理器），由全局钩子记为 access-denied；
    // 最后一条是上面「Bearer + 管理员」的对照请求进入处理器后，因目标反馈不存在而留下的记录。
    expect(statusAudits().map((x) => [x.operator, x.target, x.scope, x.allowed])).toEqual([
      ["bearer-token", "-", "非管理员，拒绝修改意见反馈状态", false],
      ["wx200001", "-", "非管理员，拒绝修改意见反馈状态", false],
      ["wx200001", "-", "非管理员，拒绝修改意见反馈状态", false],
      ["wx200002", "-", "尚未完成首次改密，拒绝修改意见反馈状态", false],
      ["admin", MISSING_ID, "意见反馈不存在，未修改处理状态", false],
    ])
    expect(readAdminAudit(dir).filter((x) => x.action === "access-denied").map((x) => [x.operator, x.scope, x.allowed])).toEqual([
      ["wx200002", "尚未完成首次改密，拒绝访问", false],
    ])
    expect(JSON.stringify(readAdminAudit(dir))).not.toContain(TOKEN)
  })
})

describe("管理侧：列表、状态与审计", () => {
  it("管理列表：全量新的在前并带提交人；可按 status / category 筛选与分页；非法筛选与分页 400", async () => {
    await mk()
    const admin = await adminCookie()
    const a = await memberCookie("wx200001")
    const b = await memberCookie("wx200002")
    const first = (await submit(a, submission({ category: "issue", description: "问题一" }))).json().feedback
    expect((await submit(a, submission({ category: "suggestion", description: "建议一" }))).statusCode).toBe(200)
    expect((await submit(b, submission({ category: "issue", description: "问题二" }))).statusCode).toBe(200)
    expect((await patchStatus(admin, first.id)).statusCode).toBe(200)

    const all = await app.inject({ url: ADMIN_LIST, headers: { cookie: admin } })
    expect(all.statusCode).toBe(200)
    expect(all.headers["cache-control"]).toBe("no-store")
    expect(Object.keys(all.json())).toEqual(["ok", "total", "page", "pageSize", "items"])
    expect(all.json()).toMatchObject({ ok: true, total: 3, page: 1, pageSize: 20 })
    const items = all.json().items
    expect(descriptions(all)).toEqual(["问题二", "建议一", "问题一"])
    expect(Object.keys(items[0])).toEqual([...VIEW_KEYS, "user"])
    expect(items.map((x: { user: unknown }) => x.user)).toEqual([
      { username: "wx200002", displayName: "成员02" }, { username: "wx200001", displayName: "成员01" }, { username: "wx200001", displayName: "成员01" },
    ])
    expect(items[2]).toMatchObject({ status: "resolved" })
    expect(items[2].resolvedAt).toMatch(ISO_RE)
    expect(all.body).not.toContain("userId")
    expect(all.body).not.toContain("\"file\"")

    const list = async (query: string) => app.inject({ url: `${ADMIN_LIST}${query}`, headers: { cookie: admin } })
    expect((await list("?status=pending")).json()).toMatchObject({ ok: true, total: 2 })
    expect(descriptions(await list("?status=pending"))).toEqual(["问题二", "建议一"])
    expect(descriptions(await list("?status=resolved"))).toEqual(["问题一"])
    expect(descriptions(await list("?category=issue"))).toEqual(["问题二", "问题一"])
    expect((await list("?status=resolved&category=issue")).json()).toMatchObject({ total: 1 })
    expect((await list("?status=resolved&category=suggestion")).json()).toMatchObject({ total: 0, items: [] })
    // 空筛选值视为不筛选。
    expect((await list("?status=&category=")).json()).toMatchObject({ total: 3 })
    expect((await list("?pageSize=1&page=2")).json()).toMatchObject({ ok: true, total: 3, page: 2, pageSize: 1 })
    expect(descriptions(await list("?pageSize=1&page=2"))).toEqual(["建议一"])

    const rejected: Array<[string, string]> = [
      ["?status=done", "invalid_status"], ["?status=Pending", "invalid_status"], ["?category=bug", "invalid_category"],
      ["?page=0", "invalid_pagination"], ["?pageSize=1000", "invalid_pagination"],
    ]
    for (const [query, code] of rejected) {
      expectRejected(await app.inject({ url: `${ADMIN_LIST}${query}`, headers: { cookie: admin } }), 400, code, query)
    }
  })

  it("状态标记往返：resolved 记录 resolvedAt，改回 pending 清空；重复标记不写入；用户侧立刻看到最新状态", async () => {
    await mk()
    const admin = await adminCookie()
    const member = await memberCookie()
    const created = (await submit(member, submission({ images: [image(PNG)] }))).json().feedback
    const before = readFileSync(storeFile(), "utf8")

    expectRejected(await patchStatus(admin, MISSING_ID), 404, "not_found", "不存在的反馈")
    expectRejected(await patchStatus(admin, "not-a-uuid"), 404, "not_found", "ID 格式非法")
    expect(readFileSync(storeFile(), "utf8")).toBe(before)

    const resolved = await patchStatus(admin, created.id)
    expect(resolved.statusCode).toBe(200)
    expect(resolved.headers["cache-control"]).toBe("no-store")
    expect(Object.keys(resolved.json())).toEqual(["ok", "feedback"])
    const resolvedView = resolved.json().feedback
    expect(Object.keys(resolvedView)).toEqual([...VIEW_KEYS, "user"])
    expect(resolvedView).toMatchObject({ id: created.id, status: "resolved" })
    expect(resolvedView.resolvedAt).toMatch(ISO_RE)
    expect(resolvedView.updatedAt).toBe(resolvedView.resolvedAt)
    expect(Date.parse(resolvedView.resolvedAt)).toBeGreaterThanOrEqual(Date.parse(created.createdAt))
    expect(resolvedView.user).toEqual({ username: "wx200001", displayName: "成员01" })
    // 用户侧立刻看到最新状态；图片不受影响。
    expect((await mine(member)).json().items[0]).toMatchObject({ status: "resolved", resolvedAt: resolvedView.resolvedAt })
    expect((await app.inject({ url: imageOf(created.id, "0"), headers: { cookie: member } })).statusCode).toBe(200)

    // 重复标记同一状态是幂等的：不改 resolvedAt，也不写文件。
    const written = readFileSync(storeFile(), "utf8")
    const again = await patchStatus(admin, created.id)
    expect(again.statusCode).toBe(200)
    expect(again.json().feedback.resolvedAt).toBe(resolvedView.resolvedAt)
    expect(readFileSync(storeFile(), "utf8")).toBe(written)

    const reopened = await patchStatus(admin, created.id, { status: "pending" })
    expect(reopened.statusCode).toBe(200)
    expect(reopened.json().feedback).toMatchObject({ id: created.id, status: "pending", resolvedAt: null })
    expect(reopened.json().feedback.updatedAt).toMatch(ISO_RE)
    expect((await mine(member)).json().items[0]).toMatchObject({ status: "pending", resolvedAt: null })
    expect(storedItems()[0]).toMatchObject({ status: "pending", resolvedAt: null })
  })

  it("状态修改的入参：请求体必须是 { status }，其余字段与未知取值一律 400，且不改状态", async () => {
    await mk()
    const admin = await adminCookie()
    const member = await memberCookie()
    const created = (await submit(member)).json().feedback
    const invalid: Array<[string, unknown, string]> = [
      ["空对象", {}, "invalid_request"], ["多余字段", { status: "resolved", id: 1 }, "invalid_request"], ["缺少 status", { state: "resolved" }, "invalid_request"],
      ["不在枚举内", { status: "done" }, "invalid_status"], ["大小写变体", { status: "Resolved" }, "invalid_status"],
      ["不是字符串", { status: 1 }, "invalid_status"], ["null", { status: null }, "invalid_status"],
    ]
    for (const [label, payload, code] of invalid) {
      expectRejected(await patchStatus(admin, created.id, payload), 400, code, label)
    }
    const nonObjects: Array<[string, Record<string, string>]> = [
      ["[]", { "content-type": "application/json" }], ["null", { "content-type": "application/json" }], ["str", { "content-type": "text/plain" }],
    ]
    for (const [payload, headers] of nonObjects) {
      expectRejected(
        await app.inject({ method: "PATCH", url: statusOf(created.id), headers: { cookie: admin, ...headers }, payload: payload as never }),
        400, "invalid_request", JSON.stringify(payload),
      )
    }
    expect((await mine(member)).json().items[0]).toMatchObject({ status: "pending", resolvedAt: null })
  })

  it("审计只记操作人 / 动作 / 目标 / 固定文案：不含反馈正文、图片文件名、路径与请求体", async () => {
    await mk()
    const admin = await adminCookie()
    const SECRET = "我的工号密码是 123456"
    const created = (await submit(await memberCookie(), submission({ description: SECRET, images: [image(PNG)] }))).json().feedback
    expect((await patchStatus(admin, created.id)).statusCode).toBe(200)
    expect((await patchStatus(admin, created.id, { status: "pending" })).statusCode).toBe(200)
    expect((await patchStatus(admin, MISSING_ID)).statusCode).toBe(404)
    expect((await patchStatus(admin, "not-a-uuid")).statusCode).toBe(404)
    expect((await patchStatus(admin, created.id, { status: "done" })).statusCode).toBe(400)
    expect((await patchStatus(admin, created.id, { status: "resolved", note: SECRET })).statusCode).toBe(400)

    const records = statusAudits()
    expect(records.map((x) => [x.operator, x.category, x.action, x.target, x.scope, x.allowed])).toEqual([
      ["admin", "名单与策略", "feedback-status-update", created.id, "标记意见反馈处理状态：resolved", true],
      ["admin", "名单与策略", "feedback-status-update", created.id, "标记意见反馈处理状态：pending", true],
      ["admin", "名单与策略", "feedback-status-update", MISSING_ID, "意见反馈不存在，未修改处理状态", false],
      ["admin", "名单与策略", "feedback-status-update", "-", "反馈 ID 无效，拒绝修改处理状态", false],
      ["admin", "名单与策略", "feedback-status-update", created.id, "处理状态取值无效，拒绝修改", false],
      ["admin", "名单与策略", "feedback-status-update", created.id, "请求体格式不正确，拒绝修改处理状态", false],
    ])
    const text = JSON.stringify(records)
    for (const forbidden of [SECRET, "123456", ".png", "feedback-images", dir, "done", "note"]) {
      expect(text, forbidden).not.toContain(forbidden)
    }
    expect(readFileSync(path.join(dir, "logs", "admin-audit.jsonl"), "utf8")).not.toContain(SECRET)
  })

  it("待处理数：统计全部提交人的 pending 反馈，随状态标记增减", async () => {
    await mk()
    const admin = await adminCookie()
    const a = await memberCookie("wx200001")
    const b = await memberCookie("wx200002")
    const count = () => app.inject({ url: ADMIN_PENDING, headers: { cookie: admin } })
    expect((await count()).json()).toEqual({ ok: true, count: 0 })
    const first = (await submit(a)).json().feedback
    expect((await submit(a)).statusCode).toBe(200)
    expect((await submit(b)).statusCode).toBe(200)
    const three = await count()
    expect(three.statusCode).toBe(200)
    expect(three.headers["cache-control"]).toBe("no-store")
    expect(three.json()).toEqual({ ok: true, count: 3 })
    expect((await patchStatus(admin, first.id)).statusCode).toBe(200)
    expect((await count()).json()).toEqual({ ok: true, count: 2 })
    expect((await patchStatus(admin, first.id, { status: "pending" })).statusCode).toBe(200)
    expect((await count()).json()).toEqual({ ok: true, count: 3 })
  })
})

describe("存储故障", () => {
  it("存储文件损坏时 fail closed：读写一律 503 feedback_store_unavailable，不覆盖文件，也不写图片；恢复后继续可用", async () => {
    await mk()
    const admin = await adminCookie()
    const member = await memberCookie()
    const created = (await submit(member, submission({ images: [image(PNG)] }))).json().feedback
    const before = readFileSync(storeFile(), "utf8")
    const corrupt = "{ this is not json"
    writeFileSync(storeFile(), corrupt)

    const attempts: Array<[string, () => Promise<Response>]> = [
      ["提交", () => submit(member, submission({ images: [image(JPEG)] }))],
      ["查询", () => mine(member)],
      ["删除", () => app.inject({ method: "DELETE", url: item(created.id), headers: { cookie: member } })],
      ["取图", () => app.inject({ url: imageOf(created.id, "0"), headers: { cookie: member } })],
      ["管理列表", () => app.inject({ url: ADMIN_LIST, headers: { cookie: admin } })],
      ["待处理数", () => app.inject({ url: ADMIN_PENDING, headers: { cookie: admin } })],
      ["修改状态", () => patchStatus(admin, created.id)],
    ]
    for (const [label, run] of attempts) {
      const r = await run()
      expect(r.statusCode, label).toBe(503)
      expect(r.json(), label).toEqual({ ok: false, error: "意见反馈存储暂时不可用，请稍后重试", code: "feedback_store_unavailable" })
      expect(r.headers["cache-control"], label).toBe("no-store")
      expect(r.body, label).not.toContain("this is not json")
      expect(r.body, label).not.toContain("smbot-feedback-")
    }
    expect(readFileSync(storeFile(), "utf8")).toBe(corrupt)
    // 提交在写任何图片之前就发现存储不可用：没有新增图片目录，也没有临时文件。
    expect(readdirSync(imagesRoot())).toEqual([created.id])
    expect(tempFiles()).toEqual([])
    expect(statusAudits().at(-1)).toMatchObject({ operator: "admin", target: created.id, scope: "意见反馈存储不可用，未修改处理状态", allowed: false })

    writeFileSync(storeFile(), before)
    expect((await mine(member)).json().total).toBe(1)
    expect((await submit(member)).statusCode).toBe(200)
  })

  it("写入失败：记录写不进时 500 feedback_store_write_failed，本次已写的图片被清理，不留临时文件", async () => {
    await mk()
    const member = await memberCookie()
    expect((await submit(member)).statusCode).toBe(200)
    const snapshot = readFileSync(storeFile(), "utf8")

    const restore = failRenameTo(toStoreFile)
    let r: Response | undefined
    try {
      r = await submit(member, submission({ images: [image(PNG), image(JPEG)] }))
    } finally {
      restore()
    }
    expect(r!.statusCode).toBe(500)
    expect(r!.json()).toEqual({ ok: false, error: "意见反馈保存失败，请稍后重试", code: "feedback_store_write_failed" })
    expect(r!.headers["cache-control"]).toBe("no-store")
    expect(r!.body).not.toContain("smbot-feedback-")
    expect(r!.body).not.toContain("EROFS")
    // 记录保持原样；本次已落盘的两张图片连同目录一起被清理。
    expect(readFileSync(storeFile(), "utf8")).toBe(snapshot)
    expect(readdirSync(imagesRoot())).toEqual([])
    expect(tempFiles()).toEqual([])
    expect((await submit(member)).statusCode).toBe(200)
  })

  it("图片写到一半失败：同样 500 feedback_store_write_failed，先写好的图片被清理，记录不变", async () => {
    await mk()
    const member = await memberCookie()
    expect((await submit(member)).statusCode).toBe(200)
    const snapshot = readFileSync(storeFile(), "utf8")

    const restore = failRenameTo((to) => inImagesRoot(to) && to.endsWith(".jpg"))
    let r: Response | undefined
    try {
      r = await submit(member, submission({ images: [image(PNG), image(JPEG), image(GIF)] }))
    } finally {
      restore()
    }
    expect(r!.statusCode).toBe(500)
    expect(r!.json()).toMatchObject({ ok: false, code: "feedback_store_write_failed" })
    expect(readFileSync(storeFile(), "utf8")).toBe(snapshot)
    expect(listFiles(imagesRoot())).toEqual([])
    expect(tempFiles()).toEqual([])
  })

  it("修改状态时记录写不进：500 feedback_store_write_failed，状态保持原样，审计记「存储写入失败」", async () => {
    await mk()
    const admin = await adminCookie()
    const member = await memberCookie()
    const created = (await submit(member)).json().feedback
    const restore = failRenameTo(toStoreFile)
    let r: Response | undefined
    try {
      r = await patchStatus(admin, created.id)
    } finally {
      restore()
    }
    expect(r!.statusCode).toBe(500)
    expect(r!.json()).toEqual({ ok: false, error: "意见反馈保存失败，请稍后重试", code: "feedback_store_write_failed" })
    expect((await mine(member)).json().items[0]).toMatchObject({ status: "pending", resolvedAt: null })
    expect(statusAudits().at(-1)).toMatchObject({ operator: "admin", target: created.id, scope: "意见反馈存储写入失败，未修改处理状态", allowed: false })
  })
})

describe("落盘文件与存储上限", () => {
  const fetchImage = (cookie: string, id: string, index: string) => app.inject({ url: imageOf(id, index), headers: { cookie } })

  it("落盘图片被截断、删除或换成不同大小的文件时取图 404，其它图片不受影响；同尺寸的改动不在检测范围内（只比对大小）", async () => {
    await mk()
    const member = await memberCookie()
    const id = (await submit(member, submission({ images: [image(PNG), image(JPEG)] }))).json().feedback.id
    const files = (storedItems()[0]!.images as Array<{ file: string }>).map((x) => path.join(imagesRoot(), x.file))
    expect(files).toHaveLength(2)

    writeFileSync(files[0]!, PNG.subarray(0, 4))
    expectRejected(await fetchImage(member, id, "0"), 404, "not_found", "被截断的图片")
    expect((await fetchImage(member, id, "1")).statusCode).toBe(200)

    rmSync(files[0]!)
    expectRejected(await fetchImage(member, id, "0"), 404, "not_found", "被删除的图片")

    // 同尺寸改动：完整性检查只比对文件大小、不做内容哈希，这类改动发现不了，文件按原样返回。
    const tampered = Buffer.concat([JPEG.subarray(0, JPEG.length - 1), Buffer.from([0x00])])
    expect(tampered.length).toBe(JPEG.length)
    writeFileSync(files[1]!, tampered)
    const sameSize = await fetchImage(member, id, "1")
    expect(sameSize.statusCode).toBe(200)
    expect(sameSize.rawPayload.equals(tampered)).toBe(true)
  })

  it("图片文件与记录文件的权限都收紧到 0600（Windows 上 chmod 只影响只读位，不断言权限位）", async () => {
    await mk()
    const member = await memberCookie()
    const id = (await submit(member, submission({ images: [image(PNG)] }))).json().feedback.id
    const files = listFiles(path.join(imagesRoot(), id))
    expect(files).toHaveLength(1)
    if (process.platform === "win32") return
    expect(statSync(files[0]!).mode & 0o777).toBe(0o600)
    expect(statSync(storeFile()).mode & 0o777).toBe(0o600)
  })

  it("写侧到达 8 MiB 上限：提交返回 500 feedback_store_write_failed，原文件保持不变，本次已写的图片被清理", async () => {
    await mk()
    // 构造一个接近上限的存储文件：用最小的合法记录填满，使剩余空间小于任何一条真实提交的记录
    // （真实提交至少带账号名与展示名，比这里的填充记录大），再多一条就超限。
    const ts = "2026-12-17T00:00:00.000Z"
    const record = () => ({
      id: randomUUID(), userId: 1, username: "a", displayName: null, category: "issue",
      description: "x", status: "pending", createdAt: ts, updatedAt: ts, resolvedAt: null, images: [],
    })
    const serialize = (items: unknown[]) => JSON.stringify({ version: 1, items }, null, 2) + "\n"
    const bytes = (items: unknown[]) => Buffer.byteLength(serialize(items), "utf8")
    const perRecord = bytes([record(), record()]) - bytes([record()])
    const count = Math.floor((FEEDBACK_STORE_MAX_BYTES - bytes([])) / perRecord)
    const items = Array.from({ length: count }, record)
    expect(count).toBeGreaterThan(10_000)
    expect(FEEDBACK_STORE_MAX_BYTES - bytes(items)).toBeLessThan(perRecord)
    expect(bytes(items)).toBeLessThanOrEqual(FEEDBACK_STORE_MAX_BYTES)
    expect(bytes([...items, record()])).toBeGreaterThan(FEEDBACK_STORE_MAX_BYTES)
    const seeded = serialize(items)
    mkdirSync(path.dirname(storeFile()), { recursive: true })
    writeFileSync(storeFile(), seeded)

    const admin = await adminCookie()
    const member = await memberCookie()
    // 接近上限的文件仍可正常读取。
    const listing = await app.inject({ url: ADMIN_LIST, headers: { cookie: admin } })
    expect(listing.statusCode).toBe(200)
    expect(listing.json().total).toBe(count)

    const full = await submit(member, submission({ images: [image(PNG)] }))
    expect(full.statusCode).toBe(500)
    expect(full.json()).toEqual({ ok: false, error: "意见反馈保存失败，请稍后重试", code: "feedback_store_write_failed" })
    expect(full.body).not.toContain("smbot-feedback-")
    expect(readFileSync(storeFile(), "utf8")).toBe(seeded)
    expect(listFiles(imagesRoot())).toEqual([])
    expect(tempFiles()).toEqual([])
    await untilIdle()
  })

  it("契约满额载荷：6 张各 5 MiB 的 PNG 一次提交成功，并可以原样取回", async () => {
    await mk()
    const member = await memberCookie()
    // 合法的 PNG 文件头 + 填充字节，解码后恰好 5 MiB；末字节用来区分六张图片。
    const padded = (last: number) => Buffer.concat([PNG, Buffer.alloc(FEEDBACK_IMAGE_MAX_BYTES - PNG.length - 1, 1), Buffer.from([last])])
    const images = Array.from({ length: 6 }, (_, i) => padded(i))
    const r = await submit(member, submission({ images: images.map((data) => image(data)) }))
    expect(r.statusCode, r.body.slice(0, 200)).toBe(200)
    const id = r.json().feedback.id
    expect(r.json().feedback.images.map((x: { index: number; mime: string; size: number }) => [x.index, x.mime, x.size]))
      .toEqual(Array.from({ length: 6 }, (_value, i) => [i, "image/png", FEEDBACK_IMAGE_MAX_BYTES]))
    for (const [i, data] of images.entries()) {
      const fetched = await fetchImage(member, id, String(i))
      expect(fetched.statusCode, `第 ${i + 1} 张`).toBe(200)
      expect(fetched.headers["content-type"]).toBe("image/png")
      expect(fetched.rawPayload.equals(data), `第 ${i + 1} 张`).toBe(true)
    }
    expect(dirSize(path.join(imagesRoot(), id))).toBe(6 * FEEDBACK_IMAGE_MAX_BYTES)
    await untilIdle()
  })
})

describe("存储与路径（不经 HTTP）", () => {
  it("路径按数据模式隔离：isolated 落 data/smbot-dev/，shared 落 data/", () => {
    const base = path.join(tmpdir(), "smbot-feedback-paths")
    expect(runtimeDataPath(base, "feedback", "isolated")).toBe(path.join(base, "data", "smbot-dev", "smbot_feedback.json"))
    expect(feedbackImagesDir(base, "isolated")).toBe(path.join(base, "data", "smbot-dev", "feedback-images"))
    expect(runtimeDataPath(base, "feedback", "shared")).toBe(path.join(base, "data", "smbot_feedback.json"))
    expect(feedbackImagesDir(base, "shared")).toBe(path.join(base, "data", "feedback-images"))
    // 其它运行期文件的路径不受影响。
    expect(runtimeDataPath(base, "state", "shared")).toBe(path.join(base, "data", "smbot_state.json"))
    expect(runtimeDataPath(base, "state", "isolated")).toBe(path.join(base, "data", "smbot-dev", "smbot_state.json"))
  })

  it("存储：文件缺失视为空库；记录可被新实例读到；归属隔离、状态往返与图片路径校验", async () => {
    await mk()
    const store = createFeedbackStore(dir, "isolated")
    expect(store.list()).toEqual([])
    expect(store.countPending()).toBe(0)
    expect(store.findById(MISSING_ID)).toBeNull()
    const input = { userId: 7, username: "wx200001", displayName: "成员01", category: "suggestion" as const, description: "建议增加导出" }
    const record = store.create(input, [{ mime: "image/gif", data: GIF }])
    expect(record).toMatchObject({ ...input, id: expect.stringMatching(/^[0-9a-f-]{36}$/), status: "pending", resolvedAt: null })
    expect(record.images[0]).toMatchObject({ file: `${record.id}/${path.basename(record.images[0]!.file)}`, mime: "image/gif", size: GIF.length })
    expect(readFileSync(store.imagePath(record.images[0]!))).toEqual(GIF)
    expect(() => store.imagePath({ file: "../smbot_feedback.json", mime: "image/png", size: 1 })).toThrow("路径越界")

    // 新实例按同一份文件读取：提交人快照与图片元数据都在。
    const reopened = createFeedbackStore(dir, "isolated")
    expect(reopened.list()).toEqual([record])
    expect(reopened.list({ userId: 8 })).toEqual([])
    expect(reopened.findById(record.id, 7)).toEqual(record)
    expect(reopened.findById(record.id, 8)).toBeNull()
    expect(reopened.findById("not-a-uuid")).toBeNull()
    expect(reopened.countPending()).toBe(1)

    expect(reopened.setStatus(MISSING_ID, "resolved")).toBeNull()
    const resolved = reopened.setStatus(record.id, "resolved")
    expect(resolved).toMatchObject({ changed: true, record: { status: "resolved" } })
    expect(resolved!.record.resolvedAt).toBe(resolved!.record.updatedAt)
    expect(reopened.setStatus(record.id, "resolved")).toMatchObject({ changed: false, record: { resolvedAt: resolved!.record.resolvedAt } })
    expect(reopened.setStatus(record.id, "pending")).toMatchObject({ changed: true, record: { status: "pending", resolvedAt: null } })
    expect(reopened.countPending()).toBe(1)

    // 删除只作用于本人；删除后图片目录一并清除。
    expect(reopened.remove(record.id, 8)).toBe(false)
    expect(reopened.remove(record.id, 7)).toBe(true)
    expect(reopened.list()).toEqual([])
    expect(existsSync(path.join(imagesRoot(), record.id))).toBe(false)
  })

  it("损坏的存储文件逐项识别（非 JSON、版本、结构、记录约束、重复 ID、超限）：读写都拒绝且不覆盖原文件", async () => {
    await mk()
    const store = createFeedbackStore(dir, "isolated")
    const input = { userId: 1, username: "admin", displayName: null, category: "issue" as const, description: "问题" }
    const record = store.create(input, [])
    const good = readFileSync(storeFile(), "utf8")
    const other = "0b7d3e2a-9c4b-4f6a-8d5e-1f2e3d4c5b6a"
    const variants: Array<[string, string]> = [
      ["非 JSON", "{ this is not json"],
      ["空文件", ""],
      ["顶层是数组", "[]"],
      ["版本号不符", JSON.stringify({ version: 2, items: [] })],
      ["items 不是数组", JSON.stringify({ version: 1, items: {} })],
      ["userId 不是正整数", JSON.stringify({ version: 1, items: [{ ...record, userId: "1" }] })],
      ["category 不在枚举内", JSON.stringify({ version: 1, items: [{ ...record, category: "bug" }] })],
      ["描述超过 2000 个码点", JSON.stringify({ version: 1, items: [{ ...record, description: "长".repeat(2001) }] })],
      ["resolved 却没有 resolvedAt", JSON.stringify({ version: 1, items: [{ ...record, status: "resolved", resolvedAt: null }] })],
      ["pending 却带 resolvedAt", JSON.stringify({ version: 1, items: [{ ...record, resolvedAt: record.createdAt }] })],
      ["图片落在别的反馈目录", JSON.stringify({ version: 1, items: [{ ...record, images: [{ file: `${other}/x.png`, mime: "image/png", size: 3 }] }] })],
      ["图片扩展名与 mime 不符", JSON.stringify({ version: 1, items: [{ ...record, images: [{ file: `${record.id}/x.jpg`, mime: "image/png", size: 3 }] }] })],
      ["图片类型不在白名单", JSON.stringify({ version: 1, items: [{ ...record, images: [{ file: `${record.id}/x.svg`, mime: "image/svg+xml", size: 3 }] }] })],
      ["ID 重复", JSON.stringify({ version: 1, items: [record, record] })],
      ["超过读取上限", " ".repeat(8 * 1024 * 1024 + 1)],
    ]
    for (const [label, bad] of variants) {
      writeFileSync(storeFile(), bad)
      expect(() => store.list(), label).toThrow(FeedbackStoreUnavailableError)
      expect(() => store.countPending(), label).toThrow(FeedbackStoreUnavailableError)
      expect(() => store.findById(record.id), label).toThrow(FeedbackStoreUnavailableError)
      expect(() => store.create(input, []), label).toThrow(FeedbackStoreUnavailableError)
      expect(() => store.setStatus(record.id, "resolved"), label).toThrow(FeedbackStoreUnavailableError)
      expect(() => store.remove(record.id, 1), label).toThrow(FeedbackStoreUnavailableError)
      expect(readFileSync(storeFile(), "utf8"), label).toBe(bad)
    }
    writeFileSync(storeFile(), good)
    expect(store.list()).toEqual([record])
  })

  it("存储故障映射为固定口径：写入失败 500，其余（读不到或损坏）503，不带出底层异常", () => {
    expect(feedbackStoreFailure(new FeedbackStoreWriteError(new Error("EPERM: rename C:\\private\\smbot_feedback.json.tmp")))).toEqual({
      status: 500, code: "feedback_store_write_failed", message: "意见反馈保存失败，请稍后重试", scope: "意见反馈存储写入失败",
    })
    expect(feedbackStoreFailure(new FeedbackStoreUnavailableError())).toEqual({
      status: 503, code: "feedback_store_unavailable", message: "意见反馈存储暂时不可用，请稍后重试", scope: "意见反馈存储不可用",
    })
    expect(feedbackStoreFailure(new Error("EACCES")).status).toBe(503)
    expect(JSON.stringify(feedbackStoreFailure(new FeedbackStoreWriteError(new Error("C:\\private"))))).not.toContain("private")
  })

  it("图片类型只认文件头：PNG / JPEG / GIF / WebP 放行，其余（含 SVG、文本、截断的文件头）一律不识别", () => {
    expect(detectImageMime(PNG)).toBe("image/png")
    expect(detectImageMime(JPEG)).toBe("image/jpeg")
    expect(detectImageMime(GIF)).toBe("image/gif")
    expect(detectImageMime(Buffer.from("GIF87a\u0000\u0000", "latin1"))).toBe("image/gif")
    expect(detectImageMime(WEBP)).toBe("image/webp")
    for (const bad of [
      Buffer.alloc(0), Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"/>"), Buffer.from("hello"), PNG.subarray(0, 7),
      Buffer.from([0xff, 0xd8, 0x00]), Buffer.from("RIFF\u0010\u0000\u0000\u0000WAVEfmt ", "latin1"),
      Buffer.from("RIFF\u0010\u0000\u0000WEBPVP8 ", "latin1"),
    ]) {
      expect(detectImageMime(bad)).toBeNull()
    }
  })
})
