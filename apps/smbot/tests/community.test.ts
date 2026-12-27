/**
 * 优秀实践接口：/api/community/posts（帖子）与 /api/community/media（上传 / 读取）。
 *
 * - 只认 Cookie 会话里的平台用户：未登录 401、仅全局 Bearer 403 session_required、待首次改密 403、
 *   管理员账号 403 platform_user_required、跨站写请求 403 origin_rejected（进审计）。
 * - 归属隔离：保存、发布、下线、删除与读取草稿只作用于本人帖子，他人帖子与不存在同形 404；
 *   读者只拿到对外版本；媒体只有上传者本人或被已发布帖子引用时可读。
 * - 并发：写入带 revision，对不上 409 revision_conflict。
 * - 上传门禁在读取请求体之前判定身份、同源、声明长度、并发名额与配额：被拒的请求不读请求体；
 *   请求体流式写盘，类型只按文件头识别；超限、格式不支持、上传不完整都不留下文件。
 * - 媒体读取支持单区间 Range，带 nosniff 与禁止缓存头。
 * - 存储起不来时全部接口 503，不影响其它功能。
 */
import Fastify, { type FastifyInstance } from "fastify"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { readAdminAudit } from "../src/admin/audit.js"
import { ADMIN_PASSWORD_ENV, AuthService, type PlatformRole } from "../src/admin/auth.js"
import { MEDIA_CACHE_CONTROL, POSTS_PATH, parseRange, type PostDetailView } from "../src/admin/community.js"
import {
  COMMUNITY_DEFAULT_LIMITS,
  COMMUNITY_UPLOADS_PER_HOUR,
  COMMUNITY_UPLOADS_PER_USER,
  CommunityStore,
  SNIFF_LENGTH,
} from "../src/admin/community-store.js"
import { registerAdminRoutes, type AdminDeps } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import { communityMediaDir } from "../src/paths.js"
import type { PostDoc } from "../src/admin/post-doc.js"

const TOKEN = "test-token-value"
const ADMIN_PASS = "admin-pass-123"
const ACCOUNT_PASS = "account-pass-123"
const MEDIA = "/api/community/media"
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const MISSING_ID = "0b7d3e2a-9c4b-4f6a-8d5e-1f2e3d4c5b6a"
const BEARER = { authorization: `Bearer ${TOKEN}` }
const EVIL_ORIGIN = { origin: "https://evil.example" }

type Response = Awaited<ReturnType<FastifyInstance["inject"]>>

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("IHDR", "latin1"), Buffer.alloc(40, 1)])
const MP4 = Buffer.concat([Buffer.from("\u0000\u0000\u0000\u0018ftypisom\u0000\u0000\u0000isomiso2avc1mp41", "latin1"), Buffer.alloc(16, 2)])
const WAV = Buffer.concat([Buffer.from("RIFF\u0010\u0000\u0000\u0000WAVEfmt ", "latin1"), Buffer.alloc(16, 3)])
const HTML = Buffer.from("<!DOCTYPE html><html><script>alert(1)</script></html>")
/** 凑满 100 字节的视频样本：配合 uploadHeld 默认声明的长度。 */
const VIDEO = Buffer.concat([MP4, Buffer.alloc(100 - MP4.length)])

let app: FastifyInstance
let apps: FastifyInstance[]
let dir: string
let auth: AuthService
let store: CommunityStore
let baseDeps: Omit<AdminDeps, "auth" | "community">

async function mk(): Promise<void> {
  dir = mkdtempSync(path.join(tmpdir(), "smbot-community-"))
  const configDir = path.join(dir, "eabot_config")
  mkdirSync(configDir, { recursive: true })
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    group_whitelist: ["1022664912033419453"],
    group_blacklist: [],
  }, null, 2))
  const loader = new ConfigLoader(dir)
  loader.load()
  const env = { [ADMIN_PASSWORD_ENV]: ADMIN_PASS }
  auth = new AuthService({ dir: configDir, env })
  store = new CommunityStore(":memory:", communityMediaDir(dir, "isolated"))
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

/** 再启动一个管理路由实例（模拟 3111 之外的 4182）：与已有实例共用同一个 AuthService 与 CommunityStore。 */
async function startApp(overrides: Partial<AdminDeps> = {}): Promise<FastifyInstance> {
  const instance = Fastify()
  await registerAdminRoutes(instance, { ...baseDeps, auth, community: store, ...overrides })
  apps.push(instance)
  return instance
}

beforeEach(mk)

it("关闭管理路由只释放本实例创建的数据库，不关闭其他端口共用的连接", async () => {
  const close = vi.spyOn(CommunityStore.prototype, "close")
  const local = await startApp({ community: undefined })
  await app.close()
  expect(close).not.toHaveBeenCalled()
  await local.close()
  expect(close).toHaveBeenCalledTimes(1)
  expect(close.mock.contexts[0]).not.toBe(store)
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const instance of apps ?? []) await instance.close()
  if (store) store.close()
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

const cookieOf = (r: { headers: Record<string, unknown> }): string =>
  String(([] as string[]).concat((r.headers["set-cookie"] as string | string[] | undefined) ?? [])[0] ?? "").split(";")[0] ?? ""

async function adminCookie(): Promise<string> {
  const r = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "admin", password: ADMIN_PASS } })
  expect(r.statusCode).toBe(200)
  return cookieOf(r)
}

/** 建一个平台账号并登录；finish=false 时停在「初始密码待修改」的状态。 */
async function account(username: string, role: PlatformRole = "user", finish = true): Promise<{ cookie: string; id: number }> {
  const created = auth.createPlatformUser({ username, name: `成员${username.slice(-2)}`, email: `${username}@example.com`, role })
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

const alice = async () => (await account("wx200001")).cookie
const bob = async () => (await account("wx200002")).cookie

const paragraph = (value: string): PostDoc => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: value }] }] })
const withImage = (value: string, src: string): PostDoc => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: value }] }, { type: "image", attrs: { src } }],
})

const create = (cookie: string, payload: unknown = { title: "标题", doc: paragraph("正文") }) =>
  app.inject({ method: "POST", url: POSTS_PATH, headers: { cookie }, payload: payload as never })
const list = (cookie: string, query = "") => app.inject({ url: `${POSTS_PATH}${query}`, headers: { cookie } })
const detail = (cookie: string, id: string) => app.inject({ url: `${POSTS_PATH}/${id}`, headers: { cookie } })
const save = (cookie: string, id: string, payload: unknown) =>
  app.inject({ method: "PUT", url: `${POSTS_PATH}/${id}`, headers: { cookie }, payload: payload as never })
const publish = (cookie: string, id: string, revision: number) =>
  app.inject({ method: "POST", url: `${POSTS_PATH}/${id}/publish`, headers: { cookie }, payload: { revision } })
const unpublish = (cookie: string, id: string, revision: number) =>
  app.inject({ method: "POST", url: `${POSTS_PATH}/${id}/unpublish`, headers: { cookie }, payload: { revision } })
const remove = (cookie: string, id: string) => app.inject({ method: "DELETE", url: `${POSTS_PATH}/${id}`, headers: { cookie } })

const uploadBytes = (headers: Record<string, unknown>, kind = "image", body: Buffer | string | PassThrough = PNG, target: FastifyInstance = app) =>
  target.inject({ method: "POST", url: `${MEDIA}?kind=${kind}`, headers: { "content-type": "application/octet-stream", ...headers }, payload: body })
const mediaUrl = (r: Response) => String(r.json().media.src)
const mediaRoot = () => communityMediaDir(dir, "isolated")
const filesOf = (): string[] => {
  const root = mediaRoot()
  if (!existsSync(root)) return []
  const out: string[] = []
  for (const shard of readdirSync(root)) {
    for (const name of readdirSync(path.join(root, shard))) out.push(`${shard}/${name}`)
  }
  return out.sort()
}

/** 惰性请求体：在调用 end() 之前不产出任何数据，用来模拟还在上传中的客户端。 */
const heldBody = () => new PassThrough()
const uploadHeld = (headers: Record<string, unknown>, kind = "video", body: PassThrough = heldBody(), target: FastifyInstance = app) =>
  uploadBytes({ "content-length": "100", ...headers }, kind, body, target)

/** 新建并发布一篇帖子（正文默认是 body 那段文字，也可以直接给 doc），返回帖子 ID。 */
async function publishedPost(cookie: string, title = "已发布", body = "对外内容", doc: PostDoc = paragraph(body)): Promise<string> {
  const created = await create(cookie, { title, doc })
  expect(created.statusCode, created.body).toBe(200)
  const id = String(created.json().post.id)
  expect((await publish(cookie, id, 1)).statusCode).toBe(200)
  return id
}

const body = (r: Response) => r.json() as { ok: boolean; code?: string; error?: string; post?: PostDetailView; items?: PostDetailView[]; total?: number; retryAfter?: number; media?: { src: string; id: string } }

describe("身份与门禁", () => {
  it("未登录一律 401；仅全局 Bearer 一律 403 session_required（没有账号身份，不能发帖也不能取媒体）", async () => {
    const anonymous = await list("")
    expect(anonymous.statusCode).toBe(401)
    expect(body(anonymous).code).toBe("login_required")
    expect((await create("", {})).statusCode).toBe(401)
    expect((await uploadBytes({})).statusCode).toBe(401)
    expect((await app.inject({ url: `${MEDIA}/0b/${MISSING_ID}.png` })).statusCode).toBe(401)

    expect(body(await app.inject({ url: POSTS_PATH, headers: BEARER })).code).toBe("session_required")
    expect(body(await app.inject({ method: "POST", url: POSTS_PATH, headers: BEARER, payload: {} as never })).code).toBe("session_required")
    expect(body(await app.inject({ method: "POST", url: `${MEDIA}?kind=image`, headers: { ...BEARER, "content-type": "application/octet-stream" }, payload: PNG })).code).toBe("session_required")
    expect(body(await app.inject({ url: `${MEDIA}/0b/${MISSING_ID}.png`, headers: BEARER })).code).toBe("session_required")
    expect(filesOf()).toEqual([])
  })

  it("待首次改密的会话不能使用；管理员账号不使用优秀实践（管理员工作区没有这个页面）", async () => {
    const pending = (await account("wx200009", "user", false)).cookie
    expect(body(await list(pending)).code).toBe("password_change_required")
    expect(body(await app.inject({ method: "POST", url: `${MEDIA}?kind=image`, headers: { cookie: pending, "content-type": "application/octet-stream" }, payload: PNG })).code).toBe("password_change_required")

    const admin = await adminCookie()
    for (const r of [await list(admin), await create(admin), await uploadBytes({ cookie: admin })]) {
      expect(r.statusCode).toBe(403)
      expect(body(r).code).toBe("platform_user_required")
    }
    expect(filesOf()).toEqual([])
  })

  it("带会话的跨站写请求 403 origin_rejected 并进入审计；读取不受影响", async () => {
    const cookie = await alice()
    const denied = await app.inject({ method: "POST", url: POSTS_PATH, headers: { cookie, ...EVIL_ORIGIN }, payload: { title: "不应进审计的标题", doc: paragraph("不应进审计的正文") } as never })
    expect(denied.statusCode).toBe(403)
    expect(body(denied).code).toBe("origin_rejected")
    const held = await uploadBytes({ cookie, ...EVIL_ORIGIN, "content-length": "100" }, "video", heldBody())
    expect(held.statusCode).toBe(403)
    expect(body(held).code).toBe("origin_rejected")
    expect(store.inFlightUploads).toBe(0)
    expect((await list(cookie)).statusCode).toBe(200)
    const audits = readAdminAudit(dir).filter(record => record.action === "access-denied")
    expect(audits.map(record => record.target)).toEqual([POSTS_PATH, MEDIA])
    expect(audits.every(record => record.allowed === false && record.operator === "wx200001")).toBe(true)
    // 审计里只有固定文案，不出现请求体内容。
    expect(JSON.stringify(audits)).not.toContain("不应进审计")
  })
})

describe("帖子写入", () => {
  it("新建草稿返回完整视图；请求体字段白名单、标题与正文校验", async () => {
    const cookie = await alice()
    const created = await create(cookie, { title: "  月度复盘  ", doc: paragraph("第一段") })
    expect(created.statusCode, created.body).toBe(200)
    const view = body(created).post!
    expect(view).toMatchObject({
      title: "月度复盘", status: "draft", hasUnpublishedChanges: false, author: { displayName: "成员01" }, summary: "",
      mediaCounts: { image: 0, audio: 0, video: 0 }, revision: 1, publishedAt: null, draft: { title: "月度复盘", revision: 1 },
    })
    expect(view.createdAt).toMatch(ISO_RE)
    expect(view.draft!.doc).toEqual(paragraph("第一段"))
    expect(created.headers["cache-control"]).toBe("no-store")

    const extra = await create(cookie, { title: "t", doc: paragraph("x"), html: "<script>" })
    expect(extra.statusCode).toBe(400)
    expect(body(extra).code).toBe("invalid_request")
    expect(body(await create(cookie, { title: "字".repeat(101), doc: paragraph("x") }))).toMatchObject({ ok: false, code: "invalid_title" })
    expect(body(await create(cookie, { title: "t", doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "a".repeat(200_001) }] }] } })))
      .toMatchObject({ ok: false, code: "doc_too_large" })
    expect(body(await create(cookie, [])).code).toBe("invalid_request")
    // 正文被规范化：未知节点与外链图片不进库，文字保留。
    const normalized = await create(cookie, { title: "规范化", doc: { type: "doc", content: [
      { type: "callout", content: [{ type: "paragraph", content: [{ type: "text", text: "保留的文字" }] }] },
      { type: "image", attrs: { src: "https://evil.example/track.png" } },
    ] } })
    expect(body(normalized).post!.draft!.doc).toEqual(paragraph("保留的文字"))
    expect(body(await list(cookie)).total).toBe(0)
    expect(body(await list(cookie, "?scope=mine")).total).toBe(2)
  })

  it("保存必须带读取时的 revision：对不上 409，不静默覆盖；别人的帖子 404", async () => {
    const mine = await alice()
    const theirs = await bob()
    const id = await publishedPost(mine)
    expect(body(await save(theirs, id, { title: "改", doc: paragraph("改"), revision: 2 })).code).toBe("not_found")
    expect(body(await save(mine, id, { title: "改", doc: paragraph("改") })).code).toBe("invalid_request")
    expect(body(await save(mine, id, { title: "改", doc: paragraph("改"), revision: "1" })).code).toBe("invalid_request")
    const stale = await save(mine, id, { title: "旧版本", doc: paragraph("旧"), revision: 1 })
    expect(stale.statusCode).toBe(409)
    expect(body(stale).code).toBe("revision_conflict")
    const fresh = await save(mine, id, { title: "新版本", doc: paragraph("新"), revision: 2 })
    expect(fresh.statusCode).toBe(200)
    expect(body(fresh).post).toMatchObject({ revision: 3, status: "published", hasUnpublishedChanges: true, title: "已发布", draft: { title: "新版本", revision: 3 } })
  })

  it("发布：空标题或空正文、还有未完成的上传都不能发布；发布后读者可见并带摘要与媒体计数", async () => {
    const cookie = await alice()
    const noTitle = await create(cookie, { title: " ", doc: paragraph("正文") })
    expect(body(await publish(cookie, body(noTitle).post!.id, 1))).toMatchObject({ ok: false, code: "empty_draft" })
    const noBody = await create(cookie, { title: "标题", doc: paragraph("  ") })
    expect(body(await publish(cookie, body(noBody).post!.id, 1))).toMatchObject({ ok: false, code: "empty_draft" })
    const pending: PostDoc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "文字" }] }, { type: "uploadPlaceholder", attrs: { kind: "video", name: "录屏.mp4" } }] }
    const uploading = await create(cookie, { title: "上传中", doc: pending })
    expect(body(await publish(cookie, body(uploading).post!.id, 1))).toMatchObject({ ok: false, code: "pending_uploads" })

    const uploaded = await uploadBytes({ cookie })
    const ok = await create(cookie, { title: "图文", doc: withImage("先看图，再看字。这段文字足够长，用来生成摘要。", mediaUrl(uploaded)) })
    const published = await publish(cookie, body(ok).post!.id, 1)
    expect(published.statusCode).toBe(200)
    expect(body(published).post).toMatchObject({
      status: "published", hasUnpublishedChanges: false, revision: 2, summary: "先看图，再看字。这段文字足够长，用来生成摘要。", mediaCounts: { image: 1, audio: 0, video: 0 },
    })
    expect(body(published).post!.publishedAt).toMatch(ISO_RE)
    expect(body(await list(await bob())).items!.map(item => item.id)).toEqual([body(ok).post!.id])
  })

  it("下线后读者看不到、作者可继续编辑与重新发布；没有对外版本时不能下线", async () => {
    const mine = await alice()
    const theirs = await bob()
    const id = await publishedPost(mine)
    expect(body(await unpublish(mine, id, 1)).code).toBe("revision_conflict")
    const down = await unpublish(mine, id, 2)
    expect(down.statusCode).toBe(200)
    expect(body(down).post).toMatchObject({ status: "unpublished", draft: { title: "已发布" }, publishedAt: expect.stringMatching(ISO_RE) })
    expect((await detail(theirs, id)).statusCode).toBe(404)
    expect(body(await list(theirs)).total).toBe(0)
    expect(body(await unpublish(mine, id, 3)).code).toBe("not_published")
    expect((await publish(mine, id, 3)).statusCode).toBe(200)
    expect(body(await list(theirs)).total).toBe(1)
  })

  it("删除只作用于本人帖子；删除后不再可见", async () => {
    const mine = await alice()
    const theirs = await bob()
    const id = await publishedPost(mine)
    expect((await remove(theirs, id)).statusCode).toBe(404)
    expect((await detail(theirs, id)).statusCode).toBe(200)
    expect(body(await remove(mine, id)).ok).toBe(true)
    expect((await detail(mine, id)).statusCode).toBe(404)
    expect(body(await remove(mine, id)).code).toBe("not_found")
    expect((await remove(mine, "not-a-uuid")).statusCode).toBe(404)
  })

  it("正文引用别人的媒体或已经不存在的媒体：整次写入拒绝", async () => {
    const mine = await alice()
    const theirs = await bob()
    const foreign = mediaUrl(await uploadBytes({ cookie: theirs }))
    expect(body(await create(mine, { title: "盗图", doc: withImage("x", foreign) }))).toMatchObject({ ok: false, code: "media_unavailable" })
    expect(body(await create(mine, { title: "不存在", doc: withImage("x", `${MEDIA}/0b/${MISSING_ID}.png`) }))).toMatchObject({ ok: false, code: "media_unavailable" })
    expect(body(await list(mine)).total).toBe(0)
  })

  it("每账号每小时最多新建 20 篇：第 21 篇 429 并带 retryAfter", async () => {
    const cookie = await alice()
    for (let index = 0; index < 20; index += 1) expect((await create(cookie, { title: `帖 ${index}`, doc: paragraph("x") })).statusCode).toBe(200)
    const limited = await create(cookie, { title: "第 21 篇", doc: paragraph("x") })
    expect(limited.statusCode).toBe(429)
    expect(body(limited)).toMatchObject({ ok: false, code: "rate_limited" })
    expect(body(limited).retryAfter).toBeGreaterThan(0)
    expect(limited.headers["retry-after"]).toBe(String(body(limited).retryAfter))
  })
})

describe("读取与可见性", () => {
  it("对外列表只有已发布帖子；「我的帖子」列出本人全部状态", async () => {
    const mine = await alice()
    const theirs = await bob()
    const draft = body(await create(mine, { title: "草稿", doc: paragraph("草稿内容") })).post!.id
    const published = await publishedPost(mine, "公开帖", "公开内容")
    const down = await publishedPost(mine, "下线帖")
    await unpublish(mine, down, 2)
    await publishedPost(theirs, "别人的帖")

    const all = await list(theirs)
    expect(all.statusCode).toBe(200)
    expect(body(all)).toMatchObject({ ok: true, total: 2, page: 1, pageSize: 20 })
    expect(body(all).items!.map(item => item.title)).toEqual(["别人的帖", "公开帖"])
    expect(body(all).items![1]).toMatchObject({ status: "published", hasUnpublishedChanges: false, author: { displayName: "成员01" }, summary: "公开内容" })
    expect(JSON.stringify(body(all).items!)).not.toContain("draft")

    const mineList = body(await list(mine, "?scope=mine"))
    expect(mineList.total).toBe(3)
    expect(Object.fromEntries(mineList.items!.map(item => [item.title, item.status]))).toEqual({ 公开帖: "published", 下线帖: "unpublished", 草稿: "draft" })
    expect(mineList.items!.find(item => item.id === draft)!.title).toBe("草稿")
  })

  it("创作状态与搜索先于分页生效，只统计本人内容；有修改的线上案例仍是已发布", async () => {
    const mine = await alice()
    const theirs = await bob()
    const online = await publishedPost(mine, "交接记录")
    await save(mine, online, { revision: 2, title: "新版记录", doc: paragraph("还在编辑") })
    const offline = await publishedPost(mine, "复查记录")
    await unpublish(mine, offline, 2)
    await create(mine, { title: "复查清单", doc: paragraph("清单") })
    await create(mine, { title: "交班记录", doc: paragraph("交班") })
    await create(theirs, { title: "他人记录", doc: paragraph("保密") })
    const filtered = async (filter: string) => body(await list(mine, "?scope=mine&pageSize=1&status=" + filter))
    expect(await filtered("draft")).toMatchObject({ total: 2, items: [{ title: "交班记录" }] })
    expect(await filtered("draft&page=2")).toMatchObject({ total: 2, items: [{ title: "复查清单" }] })
    expect(await filtered("draft&keyword=复查")).toMatchObject({ total: 1, items: [{ title: "复查清单" }] })
    expect(await filtered("published")).toMatchObject({ total: 1, items: [{ id: online, hasUnpublishedChanges: true }] })
    expect(await filtered("unpublished")).toMatchObject({ total: 1, items: [{ id: offline }] })
    for (const query of ["?scope=mine&status=unknown", "?scope=all&status=draft", "?scope=saved&status=unpublished", "?scope=mine&status=draft&status=published"]) {
      expect((await list(mine, query)).statusCode).toBe(400)
    }
  })

  it("关键字匹配标题与正文；范围、关键字、分页参数不合法时 400", async () => {
    const mine = await alice()
    await publishedPost(mine, "客户拜访复盘", "先听后说")
    await publishedPost(mine, " unrelated", "别的内容")
    expect(body(await list(mine, "?keyword=拜访")).items!.map(item => item.title)).toEqual(["客户拜访复盘"])
    expect(body(await list(mine, "?keyword=先听")).items!.map(item => item.title)).toEqual(["客户拜访复盘"])
    // 纯空白的关键字等于没有关键字。
    expect(body(await list(mine, "?keyword=%20")).total).toBe(2)
    expect(body(await list(mine, "?keyword=" + "字".repeat(51)))).toMatchObject({ ok: false, code: "invalid_keyword" })
    expect(body(await list(mine, "?scope=everyone"))).toMatchObject({ ok: false, code: "invalid_scope" })
    for (const query of ["?page=0", "?page=1.5", "?pageSize=0", "?pageSize=51", "?pageSize=-1", "?page=abc"]) {
      expect(body(await list(mine, query)), query).toMatchObject({ ok: false, code: "invalid_pagination" })
    }
    expect((await list(mine, "?scope=mine&keyword=拜访")).statusCode).toBe(200)
  })

  it("详情：作者拿到工作副本；读者只拿对外版本、看不到没发布的修改；别人的草稿 404", async () => {
    const mine = await alice()
    const theirs = await bob()
    const id = await publishedPost(mine, "对外标题", "对外内容")
    expect(body(await save(mine, id, { title: "改过的标题", doc: paragraph("改过的内容"), revision: 2 })).ok).toBe(true)

    const own = body(await detail(mine, id)).post!
    expect(own).toMatchObject({ title: "对外标题", status: "published", hasUnpublishedChanges: true, revision: 3 })
    expect(own.doc).toEqual(paragraph("对外内容"))
    expect(own.draft).toEqual({ title: "改过的标题", doc: paragraph("改过的内容"), revision: 3 })

    const reader = await detail(theirs, id)
    expect(reader.headers["cache-control"]).toBe("no-store")
    expect(body(reader).post).toMatchObject({ title: "对外标题", status: "published", hasUnpublishedChanges: false, revision: 3, draft: null })
    expect(body(reader).post!.doc).toEqual(paragraph("对外内容"))
    expect(JSON.stringify(body(reader).post)).not.toContain("改过的")

    const draftId = body(await create(mine, { title: "私密草稿", doc: paragraph("私密内容") })).post!.id
    const hidden = await detail(theirs, draftId)
    expect(hidden.statusCode).toBe(404)
    expect(hidden.body).not.toContain("私密")
    expect(body(await detail(theirs, "not-a-uuid")).code).toBe("not_found")
    expect(body(await detail(mine, MISSING_ID)).code).toBe("not_found")
  })
})

describe("媒体上传", () => {
  it("成功：按文件头判型，返回平台内地址；文件落在两位分目录下，不残留半截文件", async () => {
    const cookie = await alice()
    const image = await uploadBytes({ cookie })
    expect(image.statusCode, image.body).toBe(200)
    const media = image.json().media
    expect(media).toMatchObject({ kind: "image", mime: "image/png", size: PNG.length })
    expect(media.src).toBe(`/api/community/media/${media.id.slice(0, 2)}/${media.id}.png`)
    expect(filesOf()).toEqual([`${media.id.slice(0, 2)}/${media.id}.png`])
    expect(existsSync(path.join(mediaRoot(), media.id.slice(0, 2), `${media.id}.png`))).toBe(true)
    expect(image.headers["cache-control"]).toBe("no-store")
    // 上传的图片立刻能被本人读取。
    expect((await app.inject({ url: media.src, headers: { cookie } })).statusCode).toBe(200)

    for (const [kind, bytes, mime, ext] of [["video", MP4, "video/mp4", "mp4"], ["audio", WAV, "audio/wav", "wav"]] as const) {
      const r = await uploadBytes({ cookie }, kind, bytes)
      expect(r.statusCode, r.body).toBe(200)
      expect(r.json().media).toMatchObject({ kind, mime, size: bytes.length })
      expect(r.json().media.src.endsWith(`.${ext}`)).toBe(true)
    }
    expect(body(await list(cookie)).total).toBe(0)
  })

  it("类型不符或识别不出：415，不留下文件；kind 不合法 400", async () => {
    const cookie = await alice()
    expect(body(await uploadBytes({ cookie }, "video", PNG)).code).toBe("unsupported_media_type")
    expect(body(await uploadBytes({ cookie }, "image", HTML)).code).toBe("unsupported_media_type")
    expect(body(await uploadBytes({ cookie }, "image", Buffer.alloc(SNIFF_LENGTH, 0x41)))).toMatchObject({ ok: false, code: "unsupported_media_type" })
    expect(body(await uploadBytes({ cookie }, "document", PNG)).code).toBe("invalid_kind")
    expect(body(await uploadBytes({ cookie }, "", PNG)).code).toBe("invalid_kind")
    expect(filesOf()).toEqual([])
  })

  it("声明长度超过上限：读取请求体之前就 413，不占名额、不占限频额度", async () => {
    const cookie = await alice()
    const oversized = { cookie, "content-length": String(200 * 1024 * 1024 + 1) }
    const limited = await uploadHeld(oversized)
    expect(limited.statusCode).toBe(413)
    expect(body(limited)).toMatchObject({ ok: false, code: "media_too_large" })
    expect(body(limited).error).toContain("200 MB")
    expect((await uploadHeld({ cookie, "content-length": String(11 * 1024 * 1024) }, "image")).statusCode).toBe(413)
    expect(store.inFlightUploads).toBe(0)
    for (let index = 0; index < COMMUNITY_UPLOADS_PER_HOUR; index += 1) {
      expect((await uploadBytes({ cookie })).statusCode).toBe(200)
    }
    expect((await uploadBytes({ cookie })).statusCode).toBe(429)
  })

  it("没有声明长度 411；空文件 400；上传不完整 400；都不留下文件", async () => {
    const cookie = await alice()
    const noLength = await app.inject({ method: "POST", url: `${MEDIA}?kind=video`, headers: { cookie, "content-type": "application/octet-stream" }, payload: heldBody() })
    expect(noLength.statusCode).toBe(411)
    expect(body(noLength).code).toBe("length_required")
    expect(body(await uploadBytes({ cookie, "content-length": "0" }, "image", "")).code).toBe("empty_upload")

    const short = heldBody()
    const pending = uploadBytes({ cookie, "content-length": "50" }, "image", short)
    short.end(PNG.subarray(0, 20))
    const incomplete = await pending
    expect(incomplete.statusCode).toBe(400)
    expect(body(incomplete).code).toBe("upload_incomplete")
    expect(store.inFlightUploads).toBe(0)
    expect(filesOf()).toEqual([])
  })

  it("实际字节数超过声明长度：停止写盘并 413，不留下文件", async () => {
    const cookie = await alice()
    const lying = heldBody()
    const pending = uploadBytes({ cookie, "content-length": "30" }, "image", lying)
    lying.end(PNG)
    const r = await pending
    expect(r.statusCode).toBe(413)
    expect(body(r).code).toBe("media_too_large")
    expect(store.inFlightUploads).toBe(0)
    expect(filesOf()).toEqual([])
  })

  it("并发名额：每个账号同时最多 2 个上传，第 3 个 503；上传结束后名额归还", async () => {
    const cookie = await alice()
    const first = heldBody()
    const second = heldBody()
    const pending = [uploadHeld({ cookie }, "video", first), uploadHeld({ cookie }, "video", second)]
    await vi.waitFor(() => expect(store.inFlightUploads).toBe(COMMUNITY_UPLOADS_PER_USER))
    const busy = await uploadHeld({ cookie })
    expect(busy.statusCode).toBe(503)
    expect(body(busy).code).toBe("community_busy")
    first.end(VIDEO)
    second.end(VIDEO)
    for (const r of pending) { const done = await r; expect(done.statusCode, done.body).toBe(200) }
    await vi.waitFor(() => expect(store.inFlightUploads).toBe(0))
    expect(filesOf()).toHaveLength(2)
    expect((await uploadBytes({ cookie })).statusCode).toBe(200)
  })

  it("客户端中途断开：不留半截文件，名额归还", async () => {
    const cookie = await alice()
    // 真实连接上发了一部分就断开：模拟拔网线、关页面。
    await app.listen({ host: "127.0.0.1", port: 0 })
    const { port } = app.server.address() as AddressInfo
    const request = http.request({
      host: "127.0.0.1", port, method: "POST", path: `${MEDIA}?kind=image`,
      headers: { cookie, "content-type": "application/octet-stream", "content-length": String(PNG.length) },
    })
    request.on("error", () => undefined)
    request.write(PNG.subarray(0, 10))
    await vi.waitFor(() => expect(store.inFlightUploads).toBe(1))
    await vi.waitFor(() => expect(filesOf().some(name => name.endsWith(".part"))).toBe(true))
    request.destroy()
    await vi.waitFor(() => expect(store.inFlightUploads).toBe(0))
    await vi.waitFor(() => expect(filesOf()).toEqual([]))
    // 断开的上传没有占着限频与配额：随后照常上传。
    expect((await uploadBytes({ cookie })).statusCode).toBe(200)
  })

  it("配额：每人总量与平台总量超出时 413，并说明原因", async () => {
    const tiny = new CommunityStore(":memory:", path.join(dir, "quota-media"), { limits: { ...COMMUNITY_DEFAULT_LIMITS, userQuotaBytes: PNG.length * 2, totalQuotaBytes: PNG.length * 3 } })
    const quotaApp = await startApp({ community: tiny })
    const mine = await alice()
    const theirs = await bob()
    expect((await uploadBytes({ cookie: mine }, "image", PNG, quotaApp)).statusCode).toBe(200)
    expect((await uploadBytes({ cookie: mine }, "image", PNG, quotaApp)).statusCode).toBe(200)
    expect(body(await uploadBytes({ cookie: mine }, "image", PNG, quotaApp))).toMatchObject({ ok: false, code: "quota_exceeded" })
    expect((await uploadBytes({ cookie: theirs }, "image", PNG, quotaApp)).statusCode).toBe(200)
    expect(body(await uploadBytes({ cookie: theirs }, "image", PNG, quotaApp))).toMatchObject({ ok: false, code: "storage_full" })
    tiny.close()
  })

  it("限频窗口与并发名额挂在存储实例上：两个路由实例（模拟 3111 与 4182）合计计算", async () => {
    const other = await startApp()
    const cookie = await alice()
    const firstBody = heldBody()
    const secondBody = heldBody()
    const first = uploadHeld({ cookie }, "video", firstBody, app)
    const second = uploadHeld({ cookie }, "video", secondBody, other)
    await vi.waitFor(() => expect(store.inFlightUploads).toBe(COMMUNITY_UPLOADS_PER_USER))
    // 名额在另一个实例上也已占满。
    expect((await uploadHeld({ cookie }, "video", heldBody(), other)).statusCode).toBe(503)
    firstBody.end(VIDEO)
    secondBody.end(VIDEO)
    expect((await first).statusCode).toBe(200)
    expect((await second).statusCode).toBe(200)
    await vi.waitFor(() => expect(store.inFlightUploads).toBe(0))

    // 在一个实例上建满 20 篇，另一个实例也会拒绝第 21 篇。
    for (let index = 0; index < 20; index += 1) await create(cookie, { title: `帖 ${index}`, doc: paragraph("x") })
    const limited = await other.inject({ method: "POST", url: POSTS_PATH, headers: { cookie }, payload: { title: "第 21 篇", doc: paragraph("x") } as never })
    expect(limited.statusCode).toBe(429)
    // 在这个实例上建的帖子在另一个实例上也读得到。
    expect(body(await list(cookie, "?scope=mine")).total).toBe(20)
    expect(body(await other.inject({ url: `${POSTS_PATH}?scope=mine`, headers: { cookie } })).total).toBe(20)
  })
})

describe("媒体读取", () => {
  /** 甲上传一张图；返回两人的会话与图片地址。是否发布由各用例自己决定。 */
  async function seeded() {
    const mine = await alice()
    const theirs = await bob()
    const uploaded = await uploadBytes({ cookie: mine }, "image", PNG)
    const src = mediaUrl(uploaded)
    const publishWith = () => publishedPost(mine, "带图", "图注").then(() => undefined)
    return { mine, theirs, src, publishWith }
  }

  it("响应头：类型取自文件头判定结果，禁止嗅探和缓存，支持 Range", async () => {
    const { mine, theirs, src, publishWith } = await seeded()
    // 没发布之前别人看不到。
    const denied = await app.inject({ url: src, headers: { cookie: theirs } })
    expect(denied.statusCode).toBe(404)
    expect(body(denied).code).toBe("not_found")

    const id = await publishedPost(mine, "带图", "", withImage("", src))
    const r = await app.inject({ url: src, headers: { cookie: theirs } })
    expect(r.statusCode).toBe(200)
    expect(r.rawPayload).toEqual(PNG)
    expect(r.headers).toMatchObject({
      "content-type": "image/png", "content-length": String(PNG.length), "content-disposition": "inline",
      "x-content-type-options": "nosniff", "accept-ranges": "bytes", "cache-control": MEDIA_CACHE_CONTROL,
    })
    const head = await app.inject({ method: "HEAD", url: src, headers: { cookie: mine } })
    expect(head.statusCode).toBe(200)
    expect(head.rawPayload).toHaveLength(0)
    expect(head.headers["content-length"]).toBe(String(PNG.length))
    expect(publishWith).toBeInstanceOf(Function)
    expect(id).toBeTruthy()
  })

  it("Range：前缀、后缀与中间区间 206；落在文件外 416；格式不对或多区间按整文件 200", async () => {
    const { mine, src } = await seeded()
    const range = async (value: string) => app.inject({ url: src, headers: { cookie: mine, range: value } })
    const first = await range("bytes=0-9")
    expect(first.statusCode).toBe(206)
    expect(first.rawPayload).toEqual(PNG.subarray(0, 10))
    expect(first.headers["content-range"]).toBe(`bytes 0-9/${PNG.length}`)
    expect(first.headers["content-length"]).toBe("10")
    const middle = await range("bytes=10-19")
    expect(middle.statusCode).toBe(206)
    expect(middle.rawPayload).toEqual(PNG.subarray(10, 20))
    expect(middle.headers["content-range"]).toBe(`bytes 10-19/${PNG.length}`)
    const suffix = await range(`bytes=-${PNG.length - 30}`)
    expect(suffix.statusCode).toBe(206)
    expect(suffix.rawPayload).toEqual(PNG.subarray(30))
    expect(suffix.headers["content-range"]).toBe(`bytes 30-${PNG.length - 1}/${PNG.length}`)
    const open = await range("bytes=40-")
    expect(open.statusCode).toBe(206)
    expect(open.headers["content-range"]).toBe(`bytes 40-${PNG.length - 1}/${PNG.length}`)

    const outside = await range(`bytes=${PNG.length}-`)
    expect(outside.statusCode).toBe(416)
    expect(outside.headers["content-range"]).toBe(`bytes */${PNG.length}`)
    for (const value of ["bytes=5-2", "bytes=0-1,3-4", "bytes=", "items=0-1"]) {
      const full = await range(value)
      expect(full.statusCode, value).toBe(200)
      expect(full.rawPayload, value).toEqual(PNG)
    }
    // 起点超出文件大小（哪怕大得离谱）按无法满足应答。
    expect((await range("bytes=99999999999999999999-")).statusCode).toBe(416)
  })

  it("帖子下线或删除后媒体对别人不可读；不存在的、格式不对的、半截文件的地址一律 404", async () => {
    const { mine, theirs, src } = await seeded()
    const id = await publishedPost(mine, "带图", "", withImage("", src))
    expect((await app.inject({ url: src, headers: { cookie: theirs } })).statusCode).toBe(200)
    await unpublish(mine, id, 2)
    expect((await app.inject({ url: src, headers: { cookie: theirs } })).statusCode).toBe(404)
    expect((await app.inject({ url: src, headers: { cookie: mine } })).statusCode).toBe(200)
    await remove(mine, id)
    expect((await app.inject({ url: `${MEDIA}/0b/${MISSING_ID}.png`, headers: { cookie: mine } })).statusCode).toBe(404)
    expect((await app.inject({ url: `${MEDIA}/0b/notauuid.png`, headers: { cookie: mine } })).statusCode).toBe(404)
    expect((await app.inject({ url: src.replace(".png", ".part"), headers: { cookie: mine } })).statusCode).toBe(404)
    expect((await app.inject({ url: `${MEDIA}/0b/..%2F..%2Fconfig.json`, headers: { cookie: mine } })).statusCode).toBe(404)
    expect((await app.inject({ url: `${MEDIA}/0b/${MISSING_ID}.html`, headers: { cookie: mine } })).statusCode).toBe(404)
  })
})

describe("存储不可用时的降级", () => {
  it("存储起不来：全部接口 503 community_store_unavailable，不影响其它接口", async () => {
    const degraded = await startApp({ community: null })
    const cookie = await alice()
    for (const r of [
      await degraded.inject({ url: POSTS_PATH, headers: { cookie } }),
      await degraded.inject({ method: "POST", url: POSTS_PATH, headers: { cookie }, payload: { title: "t", doc: paragraph("x") } as never }),
      await degraded.inject({ method: "DELETE", url: `${POSTS_PATH}/${MISSING_ID}`, headers: { cookie } }),
      await degraded.inject({ url: `${MEDIA}/0b/${MISSING_ID}.png`, headers: { cookie } }),
      await degraded.inject({ method: "POST", url: `${MEDIA}?kind=image`, headers: { cookie, "content-type": "application/octet-stream", "content-length": String(PNG.length) }, payload: PNG }),
    ]) {
      expect(r.statusCode).toBe(503)
      expect(body(r).code).toBe("community_store_unavailable")
    }
    expect((await degraded.inject({ url: "/api/admin/health" })).statusCode).toBe(200)
    expect(body(await list(cookie)).total).toBe(0)
  })

  it("库在运行中失效：读取 503、写入 500，都是固定文案与稳定 code，不回显底层错误", async () => {
    const cookie = await alice()
    store.close()
    const read = await list(cookie)
    expect(read.statusCode).toBe(503)
    expect(body(read).code).toBe("community_store_unavailable")
    const write = await create(cookie)
    expect(write.statusCode).toBe(500)
    expect(body(write).code).toBe("community_store_write_failed")
    expect(write.body).not.toContain("database")
    expect(body(await app.inject({ url: `${MEDIA}/0b/${MISSING_ID}.png`, headers: { cookie } })).code).toBe("community_store_unavailable")
  })
})

describe("Range 头解析", () => {
  it("单区间、后缀区间、开放区间；越界 416；格式不对或多区间忽略", () => {
    expect(parseRange(undefined, 100)).toBeNull()
    expect(parseRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 })
    expect(parseRange("bytes=95-", 100)).toEqual({ start: 95, end: 99 })
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 })
    expect(parseRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 })
    expect(parseRange("bytes=0-999", 100)).toEqual({ start: 0, end: 99 })
    expect(parseRange("bytes=0-0", 100)).toEqual({ start: 0, end: 0 })
    expect(parseRange("bytes=100-", 100)).toBe("unsatisfiable")
    expect(parseRange("bytes=100-200", 100)).toBe("unsatisfiable")
    expect(parseRange("bytes=-0", 100)).toBe("unsatisfiable")
    expect(parseRange("bytes=0-", 0)).toBe("unsatisfiable")
    expect(parseRange("bytes=-5", 0)).toBe("unsatisfiable")
    for (const header of ["bytes=9-2", "bytes=0-1,5-6", "bytes=", "bytes=-", "items=0-1", "bytes=a-b", "bytes=0-1x", ""]) {
      expect(parseRange(header, 100), header).toBeNull()
    }
  })
})

it("二次编辑时，读者不能通过媒体地址提前读取新草稿里的图片", async () => {
  const author = await alice(),
    reader = await bob()
  const id = (await create(author)).json().post.id
  await publish(author, id, 1)
  const url = mediaUrl(await uploadBytes({ cookie: author }))
  expect((await save(author, id, { title: "更新", doc: withImage("内容", url), revision: 2 })).statusCode).toBe(200)
  const get = () => app.inject({ url, headers: { cookie: reader } })
  expect((await get()).statusCode).toBe(404)
  await publish(author, id, 3)
  expect((await get()).statusCode).toBe(200)
})

describe("优秀实践资料与互动", () => {
  const file = (cookie: string, name = "交接记录.csv", bytes = "岗位,进展") =>
    uploadBytes({ cookie, "x-file-name": encodeURIComponent(name) }, "attachment", bytes)
  const fields = { topic: "项目协作", weekly: true, summary: "交接不遗漏", cover: 0, attachments: [] }
  const get = (cookie: string, url: string) => app.inject({ url, headers: { cookie } })
  const react = (cookie: string, id: string, kind: string, active = true) =>
    app.inject({ method: "PUT", url: POSTS_PATH + "/" + id + "/reaction", headers: { cookie }, payload: { kind, active } })
  const comment = (cookie: string, id: string, body: string, requestId = MISSING_ID) =>
    app.inject({ method: "POST", url: POSTS_PATH + "/" + id + "/comments", headers: { cookie }, payload: { body, requestId } })

  it("同名作者按账号同步历史帖子、作者榜、评论和项目成员的头像，不传内部标识", async () => {
    const { cookie: a, id: authorId } = await account("wx200001")
    const b = await bob()
    const saveAvatar = async (cookie: string, value: string | null, revision: string | null = null) => {
      const result = await app.inject({ method: "PUT", url: "/api/auth/profile", headers: { cookie },
        payload: { displayName: "同名成员", avatar: { value, revision } } })
      expect(result.statusCode, result.body).toBe(200)
      return result.json().user.avatar.revision
    }
    const first = await saveAvatar(a, "panda")
    await saveAvatar(b, "fox")
    const id = await publishedPost(a)
    await comment(a, id, "作者")
    await comment(b, id, "读者")
    const comments = () => get(b, POSTS_PATH + "/" + id + "/comments")
    expect((await comments()).json().items).toMatchObject([
      { name: "同名成员", avatarRef: "self" }, { name: "同名成员", avatarRef: "panda" },
    ])
    expect((await get(a, POSTS_PATH + "/" + id + "/comments")).json().items[0].avatarRef).toBe("fox")
    const members = () => get(b, "/api/admin/projects/members?q=wx200001")
    expect((await members()).json().members[0].avatarRef).toBe("panda")

    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    const revision = await saveAvatar(a, png, first)
    const avatarRef = "photo:" + revision
    const feed = await list(b, "?highlights=1")
    expect(feed.json().items[0].author).toEqual({ displayName: "同名成员", avatarRef })
    expect(feed.json().highlights.authors).toEqual([{ name: "同名成员", count: 1, avatarRef }])
    expect((await detail(b, id)).json().post.author.avatarRef).toBe(avatarRef)
    expect((await comments()).json().items[1].avatarRef).toBe(avatarRef)
    expect((await members()).json().members[0].avatarRef).toBe(avatarRef)
    expect(feed.body + (await comments()).body).not.toMatch(/userId|ownerId|wx20000|base64/)
    const url = "/api/member-avatars/" + revision
    const photo = await get(b, url)
    expect(photo.headers["content-type"]).toMatch(/image\/png/)
    expect(photo.headers["cache-control"]).toBe("no-store")
    expect(photo.rawPayload.toString("base64")).toBe(png.split(",")[1])
    expect((await app.inject({ url })).statusCode).toBe(401)
    expect((await app.inject({ url, headers: { authorization: "Bearer " + TOKEN } })).statusCode).toBe(403)
    expect((await app.inject({ url, headers: { cookie: b, origin: "https://example.org" } })).statusCode).toBe(403)
    expect((await get((await account("wx200003", "user", false)).cookie, url)).statusCode).toBe(403)
    const cleared = await saveAvatar(a, null, revision)
    expect((await get(b, url)).statusCode).toBe(404)
    expect((await detail(b, id)).json().post.author).toEqual({ displayName: "同名成员" })
    expect((await comments()).json().items[1]).not.toHaveProperty("avatarRef")
    expect((await members()).json().members[0]).not.toHaveProperty("avatarRef")
    const latest = await saveAvatar(a, png, cleared)
    expect(auth.setPlatformUserEnabled(authorId, false, 1).ok).toBe(true)
    expect((await get(b, "/api/member-avatars/" + latest)).statusCode).toBe(404)
    expect((await detail(b, id)).json().post.author).not.toHaveProperty("avatarRef")
    expect((await members()).json().members).toEqual([])
  })

  it("按文件统计、按资料独立收藏推荐，分页和首页同序，只有管理员能调整公开资料", async () => {
    const a = await alice(),
      b = await bob(),
      admin = await adminCookie()
    const url = "/api/community/materials",
      manage = "/api/admin/community/materials"
    const add = async (name: string) => ({
      ...((await file(a, name)).json().media as { id: string; size: number; src: string }),
      name,
    })
    const x = await add("值班.csv"),
      y = await add("复盘.csv"),
      z = await add("清单.csv")
    const post = async (title: string, entries: (typeof x)[]) => {
      const attachments = entries.map(({ id, size, name }) => ({ id, size, name }))
      const result = await create(a, { title, doc: paragraph("说明"), extras: { ...fields, cover: 15, attachments } })
      expect(result.statusCode, result.body).toBe(200)
      return result.json().post.id
    }
    const one = await post("交接", [x, y]),
      two = await post("服务", [z])
    const put = (cookie: string, revision = 0, featured = true, pinned = false, mediaId = x.id) =>
      app.inject({ method: "PUT", url: manage, headers: { cookie }, payload: { postId: one, mediaId, revision, featured, pinned } })
    const read = async (query = "") => (await get(b, url + query)).json()
    expect((await get(a, manage)).statusCode).toBe(403)
    expect((await get(admin, url)).statusCode).toBe(403)
    expect((await put(b)).statusCode).toBe(403)
    expect((await app.inject({ url: manage, headers: BEARER })).statusCode).toBe(403)
    expect(
      (await app.inject({ method: "PUT", url: manage, headers: { cookie: admin, ...EVIL_ORIGIN }, payload: {} })).statusCode,
    ).toBe(403)
    expect((await put(admin, -1)).statusCode).toBe(400)
    expect((await put(admin)).statusCode).toBe(404)
    expect((await read()).total).toBe(0)
    await publish(a, one, 1)
    await publish(a, two, 1)
    expect((await put(admin, 0, true, true, z.id)).statusCode).toBe(404)
    await get(b, y.src + "?post=" + one)
    await get(b, y.src + "?post=" + two)
    expect((await read()).items[0]).toMatchObject({ postId: one, file: { id: y.id }, downloads: 1, saves: 0 })
    await react(b, two, "save")
    expect((await read()).items[0]).toMatchObject({ file: { id: y.id }, saves: 0 })
    const savedUrl = "/api/community/material-saves"
    const bookmark = (postId: string, mediaId: string, active = true, cookie = b) =>
      app.inject({ method: "PUT", url: savedUrl, headers: { cookie }, payload: { postId, mediaId, active } })
    expect((await app.inject({ url: savedUrl })).statusCode).not.toBe(200)
    expect((await get(admin, savedUrl)).statusCode).toBe(403)
    expect((await app.inject({ method: "PUT", url: savedUrl, headers: { cookie: b, ...EVIL_ORIGIN }, payload: {} })).statusCode).toBe(403)
    expect((await bookmark(two, "bad")).statusCode).toBe(400)
    expect((await bookmark(two, x.id)).statusCode).toBe(404)
    for (let i = 0; i < 2; i++) expect((await bookmark(two, z.id)).statusCode).toBe(200)
    expect((await read()).items[0]).toMatchObject({ postId: two, saves: 1, downloads: 0, saved: true })
    expect((await get(a, savedUrl)).json().total).toBe(0)
    expect((await get(a, url)).json().items[0]).toMatchObject({ saved: false, saves: 1 })
    expect((await get(b, POSTS_PATH + "/" + two)).json().post.savedMediaIds).toEqual([z.id])
    expect((await list(b, "?scope=saved")).json().items[0].savedMediaIds).toEqual([z.id])
    expect((await detail(a, two)).json().post.savedMediaIds).toEqual([])
    expect((await read("?sort=downloads")).items[0].file.id).toBe(y.id)
    expect((await read("?keyword=交接&pageSize=1&page=2")).items[0].file.id).toBe(x.id)
    expect((await read("?keyword=复盘")).total).toBe(1)
    expect((await put(admin)).statusCode).toBe(200)
    expect((await put(admin, 0, false, true)).statusCode).toBe(409)
    expect((await read("?filter=featured")).total).toBe(1)
    expect((await put(admin, 0, false, true, y.id)).statusCode).toBe(200)
    const top = (await list(b, "?highlights=1")).json().highlights.files
    expect(top.map((r: { file: { id: string } }) => r.file.id)).toEqual([y.id, x.id, z.id])
    expect(top[0]).toMatchObject({ pinned: true, downloads: 1, title: "交接" })
    expect(top[1]).toMatchObject({ featured: true, downloads: 0 })
    expect((await read()).items).toEqual(top)
    expect((await get(admin, manage)).json().items[0].revision).toBe(1)
    expect((await put(admin, 1, false, false, y.id)).statusCode).toBe(200)
    expect((await read()).items[0].file.id).toBe(x.id)
    expect((await get(b, url + "?sort=no")).statusCode).toBe(400)
    expect((await get(b, url + "?filter=no")).statusCode).toBe(400)
    await bookmark(one, x.id)
    expect((await get(b, savedUrl + "?pageSize=1")).json()).toMatchObject({
      total: 2, savedCounts: { cases: 1, files: 2 }, items: [{ file: { id: x.id }, saved: true }],
    })
    expect((await get(b, savedUrl + "?keyword=交接")).json().total).toBe(1)
    expect((await get(b, savedUrl + "?keyword=%25")).json().total).toBe(0)
    expect((await read("?keyword=复盘")).items[0].saves).toBe(0)
    await unpublish(a, one, 2)
    expect((await bookmark(one, x.id)).statusCode).toBe(404)
    expect((await get(b, savedUrl)).json().items[0]).toMatchObject({ unavailable: true, title: "", author: "" })
    expect((await read()).total).toBe(1)
    expect((await put(admin, 1)).statusCode).toBe(404)
    await publish(a, one, 3)
    expect((await read("?filter=featured")).total).toBe(1)
    expect((await get(b, savedUrl)).json().items[0]).toMatchObject({ title: "交接", saves: 1 })
    await bookmark(one, x.id, false)
    await bookmark(two, z.id, false)
    expect((await get(b, savedUrl)).json().savedCounts).toEqual({ cases: 1, files: 0 })
    expect((await put(admin, 1, false)).statusCode).toBe(200)
    expect((await read("?filter=featured")).total).toBe(0)
  })

  it("只接受 16 张预设封面的整数下标", async () => {
    const a = await alice()
    for (const cover of [-1, 0.2, 16, 99])
      expect((await create(a, { title: "封面", doc: paragraph("内容"), extras: { ...fields, cover } })).statusCode).toBe(400)
  })

  it("附件按发布版授权，保留中文文件名，旧客户端保存和仅改资料都不破坏双版本", async () => {
    const a = await alice(),
      b = await bob()
    const uploaded = (await file(a)).json().media
    const entry = { name: "交接记录.csv", id: uploaded.id, size: uploaded.size }
    const cover = mediaUrl(await uploadBytes({ cookie: a }))
    const extras = { ...fields, attachments: [entry], cover }
    const input = { title: "交班", doc: paragraph("明确责任人"), extras }
    expect((await create(b, input)).json().code).toBe("media_unavailable")
    expect((await create(b, { ...input, extras: { ...extras, cover: null } })).json().code).toBe("media_unavailable")
    const id = (await create(a, input)).json().post.id
    expect((await get(b, uploaded.src)).statusCode).toBe(404)
    expect((await get(a, uploaded.src)).statusCode).toBe(200)
    await save(a, id, { title: input.title, doc: input.doc, revision: 1 })
    await publish(a, id, 2)
    const download = await get(b, uploaded.src+"?post="+id)
    await app.inject({method:"HEAD",url:uploaded.src+"?post="+id,headers:{cookie:b}})
    expect((await list(a,"?scope=mine")).json().items[0].downloads).toBe(1)
    expect((await list(b)).json().items[0].downloads).toBeUndefined()
    expect(download.body).toBe("岗位,进展")
    expect(download.headers["content-disposition"]).toBe("attachment; filename*=UTF-8''" + encodeURIComponent(entry.name))
    expect(download.headers["cache-control"]).toBe("no-store")
    expect((await get(b, cover)).statusCode).toBe(200)
    const newFile = (await file(a, "新模板.txt")).json().media
    const next = { ...fields, attachments: [{ name: "新模板.txt", id: newFile.id, size: newFile.size }] }
    expect((await save(a, id, { ...input, revision: 3, extras: next })).json().post.hasUnpublishedChanges).toBe(true)
    const saves = "/api/community/material-saves"
    const bookmark = (mediaId: string) => app.inject({
      method: "PUT", url: saves, headers: { cookie: b }, payload: { postId: id, mediaId, active: true },
    })
    expect((await bookmark(newFile.id)).statusCode).toBe(404)
    expect((await bookmark(entry.id)).statusCode).toBe(200)
    expect((await get(b, newFile.src)).statusCode).toBe(404)
    expect((await get(b,"/api/community/materials")).json().items.map((v:{file:unknown})=>v.file)).toEqual([entry])
    expect((await detail(b, id)).json().post.extras).toEqual(extras)
    const page = (await list(b, "?weekly=1&sort=recommended&highlights=1&keyword=交接记录")).json()
    expect(page.highlights.files[0].file).toEqual(entry)
    expect(page.total).toBe(1)
    expect(JSON.stringify(page)).not.toContain("新模板")
    expect((await get(b, uploaded.src)).statusCode).toBe(200)
    await publish(a, id, 4)
    expect((await get(b, saves)).json().items).toMatchObject([{ unavailable: true, file: { name: entry.name } }])
    expect((await detail(b, id)).json().post.savedMediaIds).toEqual([])
    expect((await get(b,"/api/community/materials")).json().items).toMatchObject([{file:{id:newFile.id},downloads:0}])
    expect((await get(b, uploaded.src)).statusCode).toBe(404)
    expect((await get(b, cover)).statusCode).toBe(404)
    expect((await get(b, newFile.src)).statusCode).toBe(200)
    await unpublish(a, id, 5)
    expect((await bookmark(newFile.id)).statusCode).toBe(404)
    expect((await bookmark(entry.id)).statusCode).toBe(404)
    expect((await get(b, newFile.src)).statusCode).toBe(404)
    expect((await get(b,"/api/community/materials")).json().items).toEqual([])
    expect((await list(b, "?highlights=1")).json().highlights.files).toEqual([])
    expect((await detail(a, id)).json().post.draft.extras).toEqual(next)
  })

  it("拒绝路径、伪装类型、伪造附件属性和超限输入", async () => {
    const cookie = await alice()
    for (const name of ["../test.csv", "test.exe", "bad\r\n.pdf", "a:b.csv"]) expect((await file(cookie, name)).statusCode).toBe(400)
    for (const name of ["x.pdf", "x.zip", "x.docx", "x.png"]) expect((await file(cookie, name)).statusCode).toBe(415)
    const { id, size } = (await file(cookie, "x.pdf", "%PDF-1.7")).json().media
    const entry = { id, size, name: "x.pdf" }
    const submit = (update: object) => create(cookie, { title: "校验", doc: paragraph("正文"), extras: { ...fields, ...update } })
    for (const invalid of [
      { cover: "https://example.com/a.png" },
      { topic: "x" },
      { attachments: Array(6).fill(entry) },
      { attachments: [entry, entry] },
      { summary: "字".repeat(141) },
    ])
      expect((await submit(invalid)).statusCode).toBe(400)
    expect((await submit({ attachments: [{ ...entry, name: "y.pdf" }] })).json().code).toBe("media_unavailable")
    expect(store.admitUpload(1, "attachment", 20 * 1024 * 1024 + 1)).toMatchObject({ ok: false, reason: "too_large" })
  })

  it("列表与编辑器均不能发布仅有提纲的案例", async () => {
    const cookie = await alice()
    const doc = { type: "doc", content: ["遇到了什么问题", "具体做法", "实际效果与注意事项"].flatMap(text => [
      { type: "heading", attrs: {level: 2}, content: [{type:"text",text}] }, {type:"paragraph"},
    ]) }
    const post = (await create(cookie, { title:"提纲", doc })).json().post
    expect((await publish(cookie, post.id, 1)).json().code).toBe("outline_only")
    expect((await list(cookie)).json().total).toBe(0)
  })

  it("按收藏先后排序；仅本人可删除评论，回复不能跨案例且不泄露已删除内容", async () => {
    const a = await alice(), b = await bob()
    const first = await publishedPost(a,"先发"), last = await publishedPost(a,"后发")
    await react(b,last,"save"); await react(b,first,"save")
    expect((await list(b,"?scope=saved")).json().items.map((x:{id:string})=>x.id)).toEqual([first,last])
    const path = POSTS_PATH + "/" + first + "/comments"
    const parent = (await comment(b,first,"原评论")).json().items[0]
    expect(parent.mine).toBe(true)
    const reply = (id:string) => app.inject({method:"POST",url:POSTS_PATH+"/"+id+"/comments",headers:{cookie:a},payload:{body:"答复",requestId:MISSING_ID,replyTo:parent.id}})
    expect((await reply(last)).statusCode).toBe(404)
    expect((await reply(first)).json().items[0].reply).toMatchObject({name:parent.name,body:"原评论"})
    const del=(cookie:string)=>app.inject({method:"DELETE",url:path+"/"+parent.id,headers:{cookie}})
    expect((await del(a)).statusCode).toBe(404)
    expect((await del(b)).statusCode).toBe(200)
    const page=(await get(a,path)).json()
    expect(page).toMatchObject({total:1,items:[{body:"答复",reply:{deleted:true}}]})
    expect(JSON.stringify(page)).not.toContain("原评论")
    expect((await comment(b,first,"重放")).json().total).toBe(1)
    expect((await detail(a,first)).json().post.social.comments).toBe(1)
  })

  it("周话题仅管理员可改，版本冲突不覆盖，普通成员只能读取当前题目",async()=>{
    const user=await alice(),admin=await adminCookie(),url="/api/admin/community/weekly"
    const put=(cookie:string,questions:string[],revision=0)=>app.inject({method:"PUT",url,headers:{cookie},payload:{questions,revision}})
    expect((await put(user,["越权"])).statusCode).toBe(403)
    expect((await get(user,url)).statusCode).toBe(403)
    expect((await put(admin,[" "])).statusCode).toBe(400)
    expect((await put(admin,["本周测试","下一周测试"])).json()).toMatchObject({revision:1,question:"本周测试"})
    expect((await put(admin,["旧版本"])).statusCode).toBe(409)
    const home=(await list(user,"?highlights=1")).json()
    expect(home.highlights.question).toBe("本周测试")
    expect(JSON.stringify(home)).not.toContain("下一周测试")
  })

  it("点赞和收藏按用户幂等，评论去重、游标分页，不占用草稿版本或泄露私人收藏", async () => {
    const a = await alice(),
      b = await bob()
    const id = (await create(a)).json().post.id
    const path = POSTS_PATH + "/" + id + "/comments"
    expect((await react(b, id, "like")).statusCode).toBe(404)
    expect((await comment(b, id, "不可见")).statusCode).toBe(404)
    await publish(a, id, 1)
    expect((await comment(await adminCookie(), id, "管理员")).statusCode).toBe(403)
    expect((await react(b, id, "unknown")).statusCode).toBe(400)
    expect(
      (await app.inject({ method: "POST", url: path, headers: BEARER, payload: { body: "重放", requestId: MISSING_ID } })).statusCode,
    ).toBe(403)
    expect(
      (
        await app.inject({
          method: "PUT",
          url: POSTS_PATH + "/" + id + "/reaction",
          headers: { cookie: b, origin: "https://other.example" },
          payload: { kind: "like", active: true },
        })
      ).statusCode,
    ).toBe(403)
    for (const invalid of ["  ", "字".repeat(801)]) expect((await comment(b, id, invalid)).statusCode).toBe(400)
    for (let i = 0; i < 2; i++) {
      expect((await react(b, id, "like")).json().social.likes).toBe(1)
      expect((await react(b, id, "save")).json().social.saved).toBe(true)
      expect((await comment(b, id, "  复用成功  ")).json().total).toBe(1)
    }
    expect((await list(a, "?scope=saved")).json().total).toBe(0)
    expect((await list(b, "?scope=saved&sort=hot")).json().items[0].social).toEqual({ liked: true, saved: true, comments: 1, likes: 1 })
    expect((await detail(a, id)).json().post).toMatchObject({ revision: 2, social: { saved: false, liked: false, likes: 1, comments: 1 } })
    for (let i = 0; i < 20; i++) await comment(a, id, "回复 " + i, "12345678-abcd-4321-8abc-" + String(i).padStart(12, "0"))
    const page = (await get(b, path)).json()
    expect(page.more).toBe(true)
    expect((await get(b, path + "?before=" + page.items[19].id)).json().items).toMatchObject([{ body: "复用成功" }])
    expect((await react(b, id, "like", false)).json().social.likes).toBe(0)
    expect((await react(b, id, "save", false)).json().social.saved).toBe(false)
    expect((await unpublish(a, id, 2)).statusCode).toBe(200)
    expect((await get(b, path)).statusCode).toBe(404)
    expect((await react(b, id, "save")).statusCode).toBe(404)
    await publish(a, id, 3)
    expect((await get(b, path)).json().total).toBe(21)
    await remove(a, id)
    expect((await get(b, path)).statusCode).toBe(404)
  })
})
