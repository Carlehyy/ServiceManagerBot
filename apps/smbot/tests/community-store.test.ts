/**
 * 优秀实践存储：帖子生命周期（草稿 → 发布 → 修改 → 下线 → 删除）、乐观并发、媒体引用与可见性、
 * 配额与准入、清理、落盘持久化，以及库损坏时 fail closed。
 */
import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  COMMUNITY_CREATES_PER_HOUR,
  COMMUNITY_DEFAULT_LIMITS,
  COMMUNITY_ORPHAN_AFTER_DELETE_MS,
  COMMUNITY_ORPHAN_MEDIA_MS,
  COMMUNITY_UPLOADS_PER_HOUR,
  COMMUNITY_UPLOADS_PER_USER,
  COMMUNITY_UPLOADS_TOTAL,
  CommunityStore,
  CommunityStoreUnavailableError,
  CommunityStoreWriteError,
  communityLimitsFromEnv,
  detectMedia,
  maxBytesFor,
  mediaSrcOf,
  postStatusOf,
  type MediaMime,
} from "../src/admin/community-store.js"
import type { MediaKind, PostDoc } from "../src/admin/post-doc.js"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const MiB = 1024 * 1024

const ALICE = { id: 1, username: "wx200001", displayName: "张三" }
const BOB = { id: 2, username: "wx200002", displayName: "李四" }

let dir: string
let mediaDir: string
let now: number
const clock = () => now
const clockAhead = (ms: number) => { now += ms }

/** 模拟一次已经写好半截文件的上传收尾；返回媒体记录。 */
function seedMedia(store: CommunityStore, ownerId: number, kind: MediaKind, mime: MediaMime, content = Buffer.from("media-bytes-0123456789")) {
  const id = randomUUID()
  mkdirSync(path.dirname(store.tempPath(id)), { recursive: true })
  writeFileSync(store.tempPath(id), content)
  return store.finishUpload({ id, ownerId, kind, mime, size: content.length })
}

const paragraph = (value: string): PostDoc => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: value }] }] })
const withMedia = (value: string, media: { kind: MediaKind; file: string }): PostDoc => ({
  type: "doc",
  content: [
    { type: "paragraph", content: [{ type: "text", text: value }] },
    { type: media.kind, attrs: { src: mediaSrcOf(media) } },
  ] as PostDoc["content"],
})

function filesUnder(root: string): string[] {
  if (!existsSync(root)) return []
  return readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name))
}

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

function setup(limits: Partial<typeof COMMUNITY_DEFAULT_LIMITS> = {}) {
  dir = mkdtempSync(path.join(tmpdir(), "smbot-community-store-"))
  mediaDir = path.join(dir, "community-media")
  now = 1_700_000_000_000
  const store = new CommunityStore(":memory:", mediaDir, { limits: { ...COMMUNITY_DEFAULT_LIMITS, ...limits }, now: clock })
  return store
}

describe("媒体类型按文件头识别", () => {
  const samples: Array<[string, Buffer, { kind: MediaKind; mime: MediaMime } | null]> = [
    ["PNG", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("IHDR", "latin1")]), { kind: "image", mime: "image/png" }],
    ["JPEG", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x00]), { kind: "image", mime: "image/jpeg" }],
    ["GIF89a", Buffer.from("GIF89a\u0000\u0000\u0000\u0000\u0000\u0000", "latin1"), { kind: "image", mime: "image/gif" }],
    ["GIF87a", Buffer.from("GIF87a\u0000\u0000\u0000\u0000\u0000\u0000", "latin1"), { kind: "image", mime: "image/gif" }],
    ["WebP", Buffer.from("RIFF\u0010\u0000\u0000\u0000WEBPVP8 ", "latin1"), { kind: "image", mime: "image/webp" }],
    ["WAV", Buffer.from("RIFF\u0010\u0000\u0000\u0000WAVEfmt ", "latin1"), { kind: "audio", mime: "audio/wav" }],
    ["OGG", Buffer.from("OggS\u0000\u0002\u0000\u0000\u0000\u0000\u0000\u0000", "latin1"), { kind: "audio", mime: "audio/ogg" }],
    ["MP3（ID3）", Buffer.from("ID3\u0003\u0000\u0000\u0000\u0000\u0000\u0000\u0000\u0000", "latin1"), { kind: "audio", mime: "audio/mpeg" }],
    ["MP3（帧头）", Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), { kind: "audio", mime: "audio/mpeg" }],
    ["M4A", Buffer.from("\u0000\u0000\u0000\u0018ftypM4A \u0000\u0000\u0000\u0000M4A mp42isom", "latin1"), { kind: "audio", mime: "audio/mp4" }],
    ["MP4", Buffer.from("\u0000\u0000\u0000\u0018ftypisom\u0000\u0000\u0000isomiso2avc1mp41", "latin1"), { kind: "video", mime: "video/mp4" }],
    ["WebM", Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("\u009fB\u0082\u0084webm", "latin1"), Buffer.alloc(40)]), { kind: "video", mime: "video/webm" }],
    ["HTML", Buffer.from("<!DOCTYPE html><html><script>alert(1)</script></html>"), null],
    ["SVG", Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"><script/>"), null],
    ["ZIP / Office 文档", Buffer.from("PK\u0003\u0004\u0014\u0000\u0000\u0000\u0000\u0000", "latin1"), null],
    ["EXE", Buffer.from("MZ\u0090\u0000\u0003\u0000\u0000\u0004\u0000", "latin1"), null],
    ["QuickTime", Buffer.from("\u0000\u0000\u0000\u0014ftypqt  \u0000\u0000\u0000qt  ", "latin1"), null],
    ["HEIF 图片", Buffer.from("\u0000\u0000\u0000\u0018ftypheic\u0000\u0000\u0000heicmif1", "latin1"), null],
    ["Matroska（非 WebM）", Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("\u009fB\u0082\u0084matroska", "latin1"), Buffer.alloc(40)]), null],
    ["RIFF 未知子格式", Buffer.from("RIFF\u0010\u0000\u0000\u0000AVI LIST", "latin1"), null],
    ["过短", Buffer.from([0x89, 0x50]), null],
  ]
  it.each(samples)("%s → %j", (_name, head, expected) => {
    expect(detectMedia(head)).toEqual(expected)
  })

  it("只按文件头判定，文件后半段的内容不参与", () => {
    const pngThenHtml = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("<html><script>alert(1)</script>")])
    expect(detectMedia(pngThenHtml)).toEqual({ kind: "image", mime: "image/png" })
    const htmlThenPng = Buffer.concat([Buffer.from("<html>"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])])
    expect(detectMedia(htmlThenPng)).toBeNull()
  })
})

describe("上限与环境变量覆盖", () => {
  it("默认上限：图片 10 MB、音频 50 MB、视频 200 MB、每人 2 GB、平台 20 GB", () => {
    expect(maxBytesFor("image")).toBe(10 * MiB)
    expect(maxBytesFor("audio")).toBe(50 * MiB)
    expect(maxBytesFor("video")).toBe(200 * MiB)
    expect(COMMUNITY_DEFAULT_LIMITS.userQuotaBytes).toBe(2048 * MiB)
    expect(COMMUNITY_DEFAULT_LIMITS.totalQuotaBytes).toBe(20 * 1024 * MiB)
  })

  it("环境变量按 MB 覆盖各项上限；写错的变量被忽略并报告变量名", () => {
    const parsed = communityLimitsFromEnv({
      SMBOT_COMMUNITY_MAX_VIDEO_MB: "500",
      SMBOT_COMMUNITY_USER_QUOTA_MB: " 3 ",
      SMBOT_COMMUNITY_MAX_IMAGE_MB: "0",
      SMBOT_COMMUNITY_MAX_AUDIO_MB: "-5",
      SMBOT_COMMUNITY_TOTAL_QUOTA_MB: "abc",
    })
    expect(parsed.limits.videoMaxBytes).toBe(500 * MiB)
    expect(parsed.limits.userQuotaBytes).toBe(3 * MiB)
    expect(parsed.limits.imageMaxBytes).toBe(10 * MiB)
    expect(parsed.ignored.sort()).toEqual(["SMBOT_COMMUNITY_MAX_AUDIO_MB", "SMBOT_COMMUNITY_MAX_IMAGE_MB", "SMBOT_COMMUNITY_TOTAL_QUOTA_MB"])
    expect(communityLimitsFromEnv({}).limits).toEqual(COMMUNITY_DEFAULT_LIMITS)
    expect(communityLimitsFromEnv({ SMBOT_COMMUNITY_MAX_VIDEO_MB: "" }).ignored).toEqual([])
  })
})

describe("帖子生命周期", () => {
  it("新建是草稿：版本号 1，没有对外版本；空标题的草稿可以保存", () => {
    const store = setup()
    const { ok, ...rest } = store.createPost(ALICE, { title: "", doc: paragraph("想到什么写什么") })
    expect(ok).toBe(true)
    const post = "post" in rest ? rest.post : undefined
    expect(post).toMatchObject({ ownerId: 1, ownerDisplayName: "张三", draftTitle: "", revision: 1, publishedTitle: null, publishedDoc: null, publishedAt: null })
    expect(postStatusOf(post!)).toBe("draft")
  })

  it("发布：标题或正文为空不能发布；发布后生成摘要、媒体计数与发布时间", () => {
    const store = setup()
    const noTitle = store.createPost(ALICE, { title: "  ", doc: paragraph("有正文") })
    const image = seedMedia(store, ALICE.id, "image", "image/png")
    const noBody = store.createPost(ALICE, { title: "只有标题", doc: paragraph("   ") })
    clockAhead(1000)
    const emptyDoc: PostDoc = { type: "doc", content: [{ type: "paragraph" }] }
    const emptyBody = store.createPost(ALICE, { title: "空正文", doc: emptyDoc })
    expect(store.publishPost("post" in noTitle ? noTitle.post.id : "", ALICE.id, 1)).toEqual({ ok: false, reason: "empty_draft" })
    expect(store.publishPost("post" in noBody ? noBody.post.id : "", ALICE.id, 1)).toEqual({ ok: false, reason: "empty_draft" })
    expect(store.publishPost("post" in emptyBody ? emptyBody.post.id : "", ALICE.id, 1)).toEqual({ ok: false, reason: "empty_draft" })

    const mediaOnly = store.createPost(ALICE, { title: "一张图也是内容", doc: withMedia("", image) })
    const published = store.publishPost(mediaOnly.ok ? mediaOnly.post.id : "", ALICE.id, 1)
    expect(published.ok).toBe(true)
    if (!published.ok) return
    expect(postStatusOf(published.post)).toBe("published")
    expect(published.post.publishedAt).toBe(now)
    expect(published.post.summary).toBe("")   // 正文只有媒体、没有文字时摘要是空串
    expect(published.post.imageCount).toBe(1)
    expect(published.post.revision).toBe(2)
  })

  it("读者看到的是对外版本：作者改稿后对外版本不变，直到再次发布", () => {
    const store = setup()
    const created = store.createPost(ALICE, { title: "第一版", doc: paragraph("初稿内容") })
    if (!created.ok) throw new Error("create failed")
    const id = created.post.id
    expect(store.publishPost(id, ALICE.id, 1).ok).toBe(true)
    clockAhead(60_000)
    const saved = store.updatePost(id, ALICE.id, { title: "第二版", doc: paragraph("改过的内容"), revision: 2 })
    expect(saved.ok).toBe(true)
    const reader = store.publishedPostById(id)!
    expect(reader.draftTitle).toBe("第一版")
    expect(reader.draftDoc).toEqual(paragraph("初稿内容"))
    expect(reader.revision).toBe(3)
    const own = store.postById(id, ALICE.id)!
    expect(own.draftTitle).toBe("第二版")
    expect(own.publishedTitle).toBe("第一版")
    clockAhead(60_000)
    const republished = store.publishPost(id, ALICE.id, 3)
    expect(republished.ok && republished.post.publishedTitle).toBe("第二版")
    expect(store.publishedPostById(id)!.publishedAt).toBe(now)
  })

  it("下线撤掉对外版本但保留工作副本与最近发布时间；未发布的帖子不能下线", () => {
    const store = setup()
    const draft = store.createPost(ALICE, { title: "草稿", doc: paragraph("内容") })
    if (!draft.ok) throw new Error("create failed")
    expect(store.unpublishPost(draft.post.id, ALICE.id, 1)).toEqual({ ok: false, reason: "not_published" })
    expect(store.publishPost(draft.post.id, ALICE.id, 1).ok).toBe(true)
    const down = store.unpublishPost(draft.post.id, ALICE.id, 2)
    expect(down.ok && postStatusOf(down.post)).toBe("unpublished")
    expect(down.ok && down.post.draftTitle).toBe("草稿")
    expect(down.ok && down.post.publishedAt).not.toBeNull()
    expect(store.publishedPostById(draft.post.id)).toBeNull()
    expect(store.listMine(ALICE.id, { page: 1, pageSize: 20 }).items[0]).toMatchObject({ status: "unpublished", hasUnpublishedChanges: false, title: "草稿" })
  })

  it("乐观并发：带着旧版本号写入被拒绝，不静默覆盖", () => {
    const store = setup()
    const created = store.createPost(ALICE, { title: "t", doc: paragraph("a") })
    if (!created.ok) throw new Error("create failed")
    const id = created.post.id
    expect(store.updatePost(id, ALICE.id, { title: "标签页甲", doc: paragraph("甲"), revision: 1 })).toMatchObject({ ok: true, post: { revision: 2 } })
    expect(store.updatePost(id, ALICE.id, { title: "标签页乙", doc: paragraph("乙"), revision: 1 })).toEqual({ ok: false, reason: "revision_conflict" })
    expect(store.postById(id, ALICE.id)!.draftTitle).toBe("标签页甲")
    expect(store.publishPost(id, ALICE.id, 1)).toEqual({ ok: false, reason: "revision_conflict" })
    expect(store.unpublishPost(id, ALICE.id, 1)).toEqual({ ok: false, reason: "revision_conflict" })
  })

  it("归属隔离：别人读写你的帖子与不存在同形", () => {
    const store = setup()
    const created = store.createPost(ALICE, { title: "甲的帖子", doc: paragraph("内容") })
    if (!created.ok) throw new Error("create failed")
    const id = created.post.id
    expect(store.postById(id, BOB.id)).toBeNull()
    expect(store.updatePost(id, BOB.id, { title: "改", doc: paragraph("改"), revision: 1 })).toEqual({ ok: false, reason: "not_found" })
    expect(store.publishPost(id, BOB.id, 1)).toEqual({ ok: false, reason: "not_found" })
    expect(store.unpublishPost(id, BOB.id, 1)).toEqual({ ok: false, reason: "not_found" })
    expect(store.deletePost(id, BOB.id)).toEqual({ ok: false, reason: "not_found" })
    expect(store.postById(id, ALICE.id)).not.toBeNull()
    // 乱写的 ID 与格式不对的 ID 都是「不存在」。
    expect(store.postById("0b7d3e2a-9c4b-4f6a-8d5e-1f2e3d4c5b6a", ALICE.id)).toBeNull()
    expect(store.postById("../../etc/passwd", ALICE.id)).toBeNull()
  })
})

describe("媒体引用与可见性", () => {
  it("正文引用的媒体必须存在、归本人所有、类型相符，否则整次写入拒绝", () => {
    const store = setup()
    const mine = seedMedia(store, ALICE.id, "image", "image/png")
    const theirs = seedMedia(store, BOB.id, "image", "image/png")
    expect(store.createPost(ALICE, { title: "a", doc: withMedia("x", mine) }).ok).toBe(true)
    expect(store.createPost(ALICE, { title: "b", doc: withMedia("x", theirs) })).toEqual({ ok: false, reason: "media_unavailable" })
    const missing = `/api/community/media/0b/0b7d3e2a-9c4b-4f6a-8d5e-1f2e3d4c5b6a.png`
    expect(store.createPost(ALICE, { title: "c", doc: { type: "doc", content: [{ type: "image", attrs: { src: missing } }] } })).toEqual({ ok: false, reason: "media_unavailable" })
    // 把图片地址放进音频节点：类型不符。
    const wrongKind: PostDoc = { type: "doc", content: [{ type: "audio", attrs: { src: mediaSrcOf(mine).replace(".png", ".mp3") } }] }
    expect(store.createPost(ALICE, { title: "d", doc: wrongKind })).toEqual({ ok: false, reason: "media_unavailable" })
  })

  it("媒体只有上传者本人能看；被已发布帖子引用后其他人才能看，帖子下线后再次只有本人", () => {
    const store = setup()
    const image = seedMedia(store, ALICE.id, "image", "image/png")
    expect(store.canViewMedia(image, ALICE.id)).toBe(true)
    expect(store.canViewMedia(image, BOB.id)).toBe(false)
    const created = store.createPost(ALICE, { title: "带图", doc: withMedia("看图", image) })
    if (!created.ok) throw new Error("create failed")
    expect(store.canViewMedia(image, BOB.id)).toBe(false)
    expect(store.publishPost(created.post.id, ALICE.id, 1).ok).toBe(true)
    expect(store.canViewMedia(image, BOB.id)).toBe(true)
    expect(store.unpublishPost(created.post.id, ALICE.id, 2).ok).toBe(true)
    expect(store.canViewMedia(image, BOB.id)).toBe(false)
  })

  it("删除帖子后释放只有它引用过的媒体：刚上传的留着，上传超过 1 小时的连同文件删除", () => {
    const store = setup()
    const old = seedMedia(store, ALICE.id, "image", "image/png")
    clockAhead(COMMUNITY_ORPHAN_AFTER_DELETE_MS + 1)
    const fresh = seedMedia(store, ALICE.id, "video", "video/mp4")
    const created = store.createPost(ALICE, { title: "两段媒体", doc: { type: "doc", content: [
      { type: "image", attrs: { src: mediaSrcOf(old) } },
      { type: "video", attrs: { src: mediaSrcOf(fresh) } },
    ] } })
    if (!created.ok) throw new Error("create failed")
    expect(filesUnder(mediaDir)).toHaveLength(2)
    expect(store.deletePost(created.post.id, ALICE.id)).toEqual({ ok: true })
    expect(existsSync(store.mediaPath(old))).toBe(false)
    expect(store.mediaById(old.id)).toBeNull()
    expect(existsSync(store.mediaPath(fresh))).toBe(true)
    expect(store.mediaById(fresh.id)).not.toBeNull()
    expect(store.deletePost(created.post.id, ALICE.id)).toEqual({ ok: false, reason: "not_found" })
  })

  it("同一媒体被两篇帖子引用时，删掉其中一篇不释放它", () => {
    const store = setup()
    const image = seedMedia(store, ALICE.id, "image", "image/png")
    clockAhead(HOUR + 1)
    const first = store.createPost(ALICE, { title: "一", doc: withMedia("一", image) })
    const second = store.createPost(ALICE, { title: "二", doc: withMedia("二", image) })
    if (!first.ok || !second.ok) throw new Error("create failed")
    store.deletePost(first.post.id, ALICE.id)
    expect(store.mediaById(image.id)).not.toBeNull()
  })

  it("改稿去掉媒体后不再被这篇帖子引用；读者随之看不到", () => {
    const store = setup()
    const image = seedMedia(store, ALICE.id, "image", "image/png")
    const created = store.createPost(ALICE, { title: "t", doc: withMedia("有图", image) })
    if (!created.ok) throw new Error("create failed")
    expect(store.publishPost(created.post.id, ALICE.id, 1).ok).toBe(true)
    expect(store.canViewMedia(image, BOB.id)).toBe(true)
    // 发布版本里仍有这张图：作者只是改了工作副本，读者照旧能看。
    store.updatePost(created.post.id, ALICE.id, { title: "t", doc: paragraph("没图了"), revision: 2 })
    expect(store.canViewMedia(image, BOB.id)).toBe(true)
    store.publishPost(created.post.id, ALICE.id, 3)
    expect(store.canViewMedia(image, BOB.id)).toBe(false)
    expect(store.canViewMedia(image, ALICE.id)).toBe(true)
  })
})

describe("列表", () => {
  function seedPosts(store: CommunityStore) {
    const make = (owner: typeof ALICE, title: string, body: string, publish = true) => {
      const created = store.createPost(owner, { title, doc: paragraph(body) })
      if (!created.ok) throw new Error("create failed")
      if (publish) store.publishPost(created.post.id, owner.id, 1)
      clockAhead(1000)
      return created.post.id
    }
    const a = make(ALICE, "月度复盘", "客户拜访复盘 100% 完成")
    const b = make(BOB, "客户拜访技巧", "先听后说")
    const c = make(ALICE, "未发布的草稿", "草稿内容", false)
    const d = make(ALICE, "100%_完成率", "下划线与百分号")
    const e = make(ALICE, "下线帖", "曾经发布", true)
    store.unpublishPost(e, ALICE.id, 2)
    clockAhead(1000)
    return { a, b, c, d, e }
  }

  it("对外列表只有已发布帖子、最新发布在前，带分页总数", () => {
    const store = setup()
    const ids = seedPosts(store)
    const all = store.listPublished({ page: 1, pageSize: 20 })
    expect(all.total).toBe(3)
    expect(all.items.map(item => item.id)).toEqual([ids.d, ids.b, ids.a])
    expect(all.items[0]).toMatchObject({ title: "100%_完成率", status: "published", hasUnpublishedChanges: false, authorName: "张三", summary: "下划线与百分号" })
    expect(all.items[1]).toMatchObject({ authorName: "李四", summary: "先听后说" })
    const page = store.listPublished({ page: 2, pageSize: 2 })
    expect(page.total).toBe(3)
    expect(page.items.map(item => item.id)).toEqual([ids.a])
    expect(store.listPublished({ page: 9, pageSize: 2 }).items).toEqual([])
  })

  it("关键字同时匹配标题与正文；百分号与下划线按字面匹配", () => {
    const store = setup()
    seedPosts(store)
    expect(store.listPublished({ page: 1, pageSize: 20 }, "拜访").items.map(item => item.title)).toEqual(["客户拜访技巧", "月度复盘"])
    expect(store.listPublished({ page: 1, pageSize: 20 }, "先听").items.map(item => item.title)).toEqual(["客户拜访技巧"])
    expect(store.listPublished({ page: 1, pageSize: 20 }, "%_").items.map(item => item.title)).toEqual(["100%_完成率"])
    expect(store.listPublished({ page: 1, pageSize: 20 }, "' OR 1=1 --").total).toBe(0)
    expect(store.listPublished({ page: 1, pageSize: 20 }, "不存在的内容").total).toBe(0)
  })

  it("我的帖子列出全部状态与「有修改未发布」", () => {
    const store = setup()
    const ids = seedPosts(store)
    store.updatePost(ids.a, ALICE.id, { title: "月度复盘（改）", doc: paragraph("改了"), revision: 2 })
    const mine = store.listMine(ALICE.id, { page: 1, pageSize: 20 })
    expect(mine.total).toBe(4)
    const byId = Object.fromEntries(mine.items.map(item => [item.id, item]))
    expect(byId[ids.a]).toMatchObject({ status: "published", hasUnpublishedChanges: true, title: "月度复盘" })
    expect(byId[ids.c]).toMatchObject({ status: "draft", hasUnpublishedChanges: false, title: "未发布的草稿" })
    expect(byId[ids.e]).toMatchObject({ status: "unpublished", hasUnpublishedChanges: false })
    expect(byId[ids.d]).toMatchObject({ status: "published", hasUnpublishedChanges: false })
    expect(store.listMine(BOB.id, { page: 1, pageSize: 20 }).items.map(item => item.id)).toEqual([ids.b])
  })
})

describe("上传准入、配额与限频", () => {
  it("声明长度超过该类上限直接拒绝；上限取环境变量覆盖后的值", () => {
    const store = setup({ videoMaxBytes: 5 * MiB })
    expect(store.admitUpload(ALICE.id, "image", 10 * MiB)).toMatchObject({ ok: true })
    expect(store.admitUpload(ALICE.id, "image", 10 * MiB + 1)).toEqual({ ok: false, reason: "too_large" })
    expect(store.admitUpload(ALICE.id, "video", 5 * MiB + 1)).toEqual({ ok: false, reason: "too_large" })
    expect(store.admitUpload(ALICE.id, "audio", 0)).toEqual({ ok: false, reason: "too_large" })
    expect(store.admitUpload(ALICE.id, "audio", Number.NaN)).toEqual({ ok: false, reason: "too_large" })
  })

  it(`并发名额：每个账号最多 ${COMMUNITY_UPLOADS_PER_USER} 个、全进程最多 ${COMMUNITY_UPLOADS_TOTAL} 个；归还是幂等的`, () => {
    const store = setup()
    const first = store.admitUpload(ALICE.id, "image", 1000)
    const second = store.admitUpload(ALICE.id, "image", 1000)
    expect(first.ok && second.ok).toBe(true)
    expect(store.admitUpload(ALICE.id, "video", 1000)).toEqual({ ok: false, reason: "busy" })
    const others = [3, 4, 5, 4].map(owner => store.admitUpload(owner, "image", 1000))
    expect(others.every(item => item.ok)).toBe(true)
    expect(store.admitUpload(9, "image", 1000)).toEqual({ ok: false, reason: "busy" })
    if (first.ok) { first.release(); first.release() }
    const again = store.admitUpload(ALICE.id, "image", 1000)
    expect(again.ok).toBe(true)
    if (again.ok) again.release()
    if (second.ok) second.release()
    for (const item of others) if (item.ok) item.release()
    const many = Array.from({ length: COMMUNITY_UPLOADS_TOTAL }, (_, index) => store.admitUpload(20 + index, "image", 10))
    expect(many.every(item => item.ok)).toBe(true)
  })

  it("过期名额自动作废：过了租约时长后名额放出来", () => {
    const store = setup()
    store.admitUpload(ALICE.id, "video", 1000)
    store.admitUpload(ALICE.id, "video", 1000)
    expect(store.admitUpload(ALICE.id, "video", 1000)).toEqual({ ok: false, reason: "busy" })
    clockAhead(30 * 60_000 + 1)
    expect(store.admitUpload(ALICE.id, "video", 1000).ok).toBe(true)
  })

  it("配额：已用加进行中的占用不得超过每人总量；平台总量同理", () => {
    const store = setup({ userQuotaBytes: 1000, totalQuotaBytes: 1500 })
    seedMedia(store, ALICE.id, "video", "video/mp4", Buffer.alloc(400))
    expect(store.usedBytes(ALICE.id)).toBe(400)
    const pending = store.admitUpload(ALICE.id, "video", 600)
    expect(pending.ok).toBe(true)
    // 已用 400 + 进行中 600 = 1000，再加 1 字节就超。
    expect(store.admitUpload(ALICE.id, "image", 1)).toEqual({ ok: false, reason: "quota_exceeded" })
    if (pending.ok) pending.release()
    expect(store.admitUpload(ALICE.id, "video", 600).ok).toBe(true)
    // 平台：已用 400 + 甲进行中 600，乙再占 600 超过 1500。
    expect(store.admitUpload(BOB.id, "video", 600)).toEqual({ ok: false, reason: "storage_full" })
    expect(store.admitUpload(BOB.id, "video", 500).ok).toBe(true)
    expect(store.totalBytes()).toBe(400)
  })

  it("限频：每小时上传 120 次、新建 20 篇；被拒不占用限频额度；过了一小时恢复", () => {
    const store = setup()
    for (let i = 0; i < COMMUNITY_UPLOADS_PER_HOUR; i += 1) {
      const admission = store.admitUpload(ALICE.id, "image", 10)
      expect(admission.ok).toBe(true)
      if (admission.ok) admission.release()
    }
    const limited = store.admitUpload(ALICE.id, "image", 10)
    expect(limited).toMatchObject({ ok: false, reason: "rate_limited" })
    if (!limited.ok) expect(limited.retryAfter).toBeGreaterThan(0)
    // 名额已满的拒绝不消耗限频；上限外的文件也不消耗。
    expect(store.admitUpload(BOB.id, "video", 10 * 1024 * MiB)).toEqual({ ok: false, reason: "too_large" })
    clockAhead(HOUR)
    expect(store.admitUpload(ALICE.id, "image", 10).ok).toBe(true)

    for (let i = 0; i < COMMUNITY_CREATES_PER_HOUR; i += 1) expect(store.createPost(ALICE, { title: `帖 ${i}`, doc: paragraph("x") }).ok).toBe(true)
    const denied = store.createPost(ALICE, { title: "第 21 篇", doc: paragraph("x") })
    expect(denied).toMatchObject({ ok: false, reason: "rate_limited" })
    expect(store.createPost(BOB, { title: "乙不受影响", doc: paragraph("x") }).ok).toBe(true)
    clockAhead(HOUR)
    expect(store.createPost(ALICE, { title: "一小时后", doc: paragraph("x") }).ok).toBe(true)
  })
})

describe("上传收尾与清理", () => {
  it("收尾把半截文件改名为正式文件并入库；媒体地址的分目录是 ID 前两位", () => {
    const store = setup()
    const media = seedMedia(store, ALICE.id, "audio", "audio/mpeg")
    expect(media.file).toBe(`${media.id.slice(0, 2)}/${media.id}.mp3`)
    expect(mediaSrcOf(media)).toBe(`/api/community/media/${media.file}`)
    expect(existsSync(store.mediaPath(media))).toBe(true)
    expect(existsSync(store.tempPath(media.id))).toBe(false)
    expect(filesUnder(mediaDir)).toEqual([store.mediaPath(media)])
    expect(store.mediaById(media.id)).toMatchObject({ ownerId: 1, kind: "audio", mime: "audio/mpeg", size: "media-bytes-0123456789".length, createdAt: now })
  })

  it("半截文件不存在时收尾失败且不入库；入库失败时不留下没有记录的文件", () => {
    const store = setup()
    const id = randomUUID()
    expect(() => store.finishUpload({ id, ownerId: 1, kind: "image", mime: "image/png", size: 10 })).toThrow(CommunityStoreWriteError)
    expect(store.mediaById(id)).toBeNull()
    // 类型与种类不符：直接拒绝，不产生任何文件。
    const another = randomUUID()
    mkdirSync(path.dirname(store.tempPath(another)), { recursive: true })
    writeFileSync(store.tempPath(another), Buffer.alloc(10))
    expect(() => store.finishUpload({ id: another, ownerId: 1, kind: "video", mime: "image/png" as never, size: 10 })).toThrow()
    expect(store.mediaById(another)).toBeNull()
    expect(filesUnder(mediaDir)).toEqual([])
  })

  it("路径越界与无效 ID 直接报错", () => {
    const store = setup()
    expect(() => store.mediaPath({ file: "../../eabot_config/config.json" })).toThrow("路径越界")
    // 绝对路径经 path.join 仍落在媒体目录里，不会指到系统文件。
    expect(store.mediaPath({ file: "/etc/passwd" })).toBe(path.join(mediaDir, "etc/passwd"))
    expect(() => store.tempPath("../escape")).toThrow("媒体 ID 无效")
  })

  it("定期清理：过期的无引用媒体、半截文件与无记录文件被删除，被引用的与未过期的保留；每小时至多执行一次", () => {
    const store = setup()
    const referenced = seedMedia(store, ALICE.id, "image", "image/png")
    const post = store.createPost(ALICE, { title: "t", doc: withMedia("x", referenced) })
    if (!post.ok) throw new Error("create failed")
    clockAhead(HOUR + 1)
    const freshOrphan = seedMedia(store, ALICE.id, "image", "image/jpeg")
    const staleOrphan = seedMedia(store, ALICE.id, "video", "video/webm")
    // 把 staleOrphan 的时间拨到 8 天前。
    store.db.prepare("UPDATE community_media SET created_at=? WHERE id=?").run(now - COMMUNITY_ORPHAN_MEDIA_MS - DAY, staleOrphan.id)
    const stale = now - DAY - HOUR
    mkdirSync(path.join(mediaDir, "ff"), { recursive: true })
    const part = path.join(mediaDir, "ff", "stale.part")
    writeFileSync(part, "half")
    utimesSync(part, new Date(stale), new Date(stale))
    const unrecorded = path.join(mediaDir, "ff", `ffffffff-9c4b-4f6a-8d5e-1f2e3d4c5b6a.png`)
    writeFileSync(unrecorded, "orphan")
    utimesSync(unrecorded, new Date(stale), new Date(stale))
    const freshPart = path.join(mediaDir, "ff", "fresh.part")
    writeFileSync(freshPart, "half")

    const first = store.sweep()
    expect(first).toEqual({ media: 1, files: 2 })
    expect(store.mediaById(staleOrphan.id)).toBeNull()
    expect(store.mediaById(referenced.id)).not.toBeNull()
    expect(store.mediaById(freshOrphan.id)).not.toBeNull()
    expect(existsSync(part)).toBe(false)
    expect(existsSync(unrecorded)).toBe(false)
    expect(existsSync(freshPart)).toBe(true)
    // 一小时内再调用不重复清理。
    expect(store.sweep()).toEqual({ media: 0, files: 0 })
    clockAhead(HOUR + 1)
    expect(store.sweep().media).toBe(0)
  })
})

describe("落盘、持久化与损坏", () => {
  it("库文件落在运行目录、数据在重新打开后仍在；关闭后句柄释放", () => {
    const store = setup()
    const file = path.join(dir, "data", "smbot_community.db")
    const first = new CommunityStore(file, mediaDir, { now: clock })
    const created = first.createPost(ALICE, { title: "持久化", doc: paragraph("内容") })
    if (!created.ok) throw new Error("create failed")
    first.publishPost(created.post.id, ALICE.id, 1)
    first.close()
    expect(existsSync(file)).toBe(true)
    const reopened = new CommunityStore(file, mediaDir, { now: clock })
    expect(reopened.publishedPostById(created.post.id)?.publishedTitle).toBe("持久化")
    reopened.close()
    store.close()
  })

  it("从 v1 升级再重开，原发布版、草稿、媒体授权和版本号均保留", () => {
    const store = setup()
    const file = path.join(dir, "data", "legacy.db")
    const old = new CommunityStore(file, mediaDir)
    const image = seedMedia(old, ALICE.id, "image", "image/png")
    const result = old.createPost(ALICE, { title: "原案例", doc: withMedia("正文", image) })
    if (!result.ok) throw new Error("create failed")
    const id = result.post.id
    old.publishPost(id, ALICE.id, 1)
    old.updatePost(id, ALICE.id, { title: "未公开", doc: paragraph("新内容"), revision: 2 })
    old.close()
    const db = new DatabaseSync(file)
    db.exec(`DROP TABLE community_material_saves; DROP TABLE community_materials; DROP TABLE community_weekly; ALTER TABLE community_posts DROP COLUMN downloads;
      DROP TABLE community_reactions; DROP TABLE community_comments;
      ALTER TABLE community_posts DROP COLUMN draft_extras;
      ALTER TABLE community_posts DROP COLUMN published_extras;
      ALTER TABLE community_media DROP COLUMN name; PRAGMA user_version=1`)
    db.close()
    for (let i = 0; i < 2; i++) {
      const upgraded = new CommunityStore(file, mediaDir)
      expect(upgraded.postById(id, ALICE.id)).toMatchObject({ draftTitle:"未公开", publishedTitle:"原案例", revision:3 })
      expect(upgraded.publishedPostById(id)?.draftTitle).toBe("原案例")
      expect(upgraded.canViewMedia(image, BOB.id)).toBe(true)
      expect(upgraded.react(id, BOB.id, "like", true)?.likes).toBe(1)
      upgraded.close()
    }
    const backups = readdirSync(path.dirname(file)).filter(name=>name.startsWith("legacy.db.pre-v5-"))
    expect(backups).toHaveLength(1)
    const snapshot=new DatabaseSync(path.join(path.dirname(file),backups[0]!,"backup.db"),{readOnly:true})
    expect(snapshot.prepare("PRAGMA user_version").get()?.user_version).toBe(1)
    expect(snapshot.prepare("SELECT draft_title FROM community_posts").get()?.draft_title).toBe("未公开")
    snapshot.close()
    store.close()
  })

  it("从 v3 升级保留案例历史下载，不虚构附件分摊，重开后保留精选和置顶", () => {
    setup().close()
    const file = path.join(dir, "data", "v3.db")
    const old = new CommunityStore(file, mediaDir)
    const id = randomUUID()
    mkdirSync(path.dirname(old.tempPath(id)), { recursive: true })
    writeFileSync(old.tempPath(id), "abc")
    const entry = { id, size: 3, name: "经验.txt" }
    old.finishUpload({ ...entry, ownerId: ALICE.id, kind: "attachment", mime: "application/octet-stream" })
    const saved = old.createPost(ALICE, {
      title: "原案例",
      doc: paragraph("内容"),
      extras: { cover: 3, topic: "其他", weekly: false, summary: "", attachments: [entry] },
    })
    if (!saved.ok) throw new Error("create failed")
    const postId = saved.post.id
    old.publishPost(postId, ALICE.id, 1)
    old.db.exec("DROP TABLE community_material_saves; DROP TABLE community_materials; UPDATE community_posts SET downloads=17; PRAGMA user_version=3")
    old.close()
    const migrated = new CommunityStore(file, mediaDir)
    expect(migrated.highlights().files[0]).toMatchObject({ downloads: 0, file: entry })
    expect(migrated.curateMaterial(postId, id, 0, true, true)).toBe("saved")
    migrated.recordDownload(postId, id)
    migrated.react(postId, BOB.id, "save", true)
    migrated.db.exec("DROP TABLE community_material_saves; PRAGMA user_version=4")
    migrated.close()
    const reopened = new CommunityStore(file, mediaDir)
    expect(reopened.feed(ALICE.id, "mine", { page: 1, pageSize: 10 }).items[0]?.downloads).toBe(18)
    expect(reopened.highlights().files[0]).toMatchObject({ downloads: 1, revision: 1, featured: true, pinned: true })
    expect(reopened.savedCounts(BOB.id)).toEqual({ cases: 1, files: 0 })
    expect(reopened.saveMaterial(BOB.id, postId, id, true)).toBe(true)
    reopened.close()
    const latest = new CommunityStore(file, mediaDir)
    expect(latest.highlights(BOB.id).files[0]).toMatchObject({ saved: true, saves: 1 })
    latest.deletePost(postId, ALICE.id)
    expect(latest.savedMaterials(BOB.id, { page: 1, pageSize: 10 }).items[0]).toMatchObject({
      unavailable: true, title: "", author: "", file: { name: entry.name },
    })
    expect(latest.saveMaterial(BOB.id, postId, id, false)).toBe(true)
    expect(latest.savedCounts(BOB.id)).toEqual({ cases: 0, files: 0 })
    expect(latest.db.prepare("SELECT * FROM community_materials").all()).toEqual([])
    latest.close()
    expect(readdirSync(path.dirname(file)).filter((f) => f.startsWith("v3.db.pre-v5-"))).toHaveLength(2)
  })

  it("库版本高于当前服务时拒绝打开（fail closed）", () => {
    const store = setup()
    const file = path.join(dir, "data", "future.db")
    new CommunityStore(file, mediaDir).close()
    const raw = new DatabaseSync(file)
    raw.exec("PRAGMA user_version=99")
    raw.close()
    expect(() => new CommunityStore(file, mediaDir)).toThrow("版本高于当前服务")
    store.close()
  })

  it("库里的正文损坏时读取按存储不可用处理，不把半截内容发出去", () => {
    const store = setup()
    const created = store.createPost(ALICE, { title: "t", doc: paragraph("内容") })
    if (!created.ok) throw new Error("create failed")
    store.db.prepare("UPDATE community_posts SET draft_doc='{oops' WHERE id=?").run(created.post.id)
    expect(() => store.postById(created.post.id, ALICE.id)).toThrow(CommunityStoreUnavailableError)
    expect(() => store.listMine(ALICE.id, { page: 1, pageSize: 20 })).not.toThrow()
    store.close()
  })
})

it("推荐看资料和封面，热门看公开互动，话题只计本周且下线后退出榜单", () => {
  const store = setup()
  const paging = { page: 1, pageSize: 10 }
  const add = (title: string, cover: number | null, weekly: boolean) => {
    const result = store.createPost(ALICE, { title, doc: paragraph("内容"), extras: {
      topic: "事件响应", cover, summary: "", weekly, attachments: [],
    } })
    if (!result.ok) throw new Error("create failed")
    expect(store.publishPost(result.post.id, ALICE.id, 1).ok).toBe(true)
    clockAhead(1000)
    return result.post.id
  }
  store.saveWeekly(["第一周","第二周"],0)
  expect(store.weekly().question).toBe("第一周")
  const first = add("封面", 0, true)
  const second = add("讨论", null, false)
  add("最新", null, true)
  store.react(first, BOB.id, "save", true)
  store.react(second, BOB.id, "like", true)
  const feed = (sort: string, weekly = false) => store.feed(BOB.id, "all", paging, "", "事件响应", sort, weekly)
  expect(feed("recommended").items[0]?.title).toBe("封面")
  expect(feed("latest").items[0]?.title).toBe("最新")
  expect(feed("hot").items[0]?.title).toBe("讨论")
  expect(feed("latest", true).total).toBe(2)
  expect(store.highlights().participants).toBe(1)
  store.unpublishPost(second, ALICE.id, 2)
  expect(feed("hot").total).toBe(2)
  clockAhead(7 * DAY)
  expect(store.weekly().question).toBe("第二周")
  expect(feed("latest", true).total).toBe(0)
  expect(store.highlights().participants).toBe(0)
  expect(store.feed(BOB.id, "saved", paging).total).toBe(1)
  store.close()
})
