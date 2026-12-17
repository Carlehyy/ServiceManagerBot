/**
 * 配对码与节点登记的单元测试：只落调用方临时目录里的文件，保护器用明文/自造实现，不碰 DPAPI。
 */
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { AcpNodeStore, AcpPairings, newHostId, type AcpNodeRecord } from "../src/agent/acp/nodes.js"
import type { KeyProtector } from "../src/agent/acp/secrets.js"
import { plainProtector } from "./fixtures/daemon-harness.js"

/** 注入 rename 故障：模拟 Windows 上杀软 / 索引器短暂占用目标文件。 */
const renameFault = vi.hoisted(() => ({ remaining: 0 }))

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (renameFault.remaining > 0) {
        renameFault.remaining -= 1
        const error = new Error("synthetic EPERM") as NodeJS.ErrnoException
        error.code = "EPERM"
        throw error
      }
      return actual.renameSync(...args)
    },
  }
})

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex")

let root = ""
beforeAll(() => { root = mkdtempSync(path.join(os.tmpdir(), "acp-nodes-")) })
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

let counter = 0
function tempFile(): string {
  counter += 1
  return path.join(root, `case-${counter}`, "acp-nodes.json")
}

function writeRaw(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
}

describe("AcpPairings", () => {
  it("配对码为 12 位无歧义字符、单次唯一，hostId 为 h+12 位 hex", () => {
    const pairings = new AcpPairings()
    const codes = new Set<string>()
    for (let index = 0; index < 200; index += 1) {
      const pairing = pairings.create(1, { name: `电脑 ${index}` })
      expect(pairing.code).toMatch(/^[A-Z2-9]{6}-[A-Z2-9]{6}$/)
      expect(pairing.code).toHaveLength(13)
      expect(pairing.code.indexOf("-")).toBe(6)
      expect(pairing.code).not.toMatch(/[01IO]/)
      codes.add(pairing.code)
      // 占位后立刻消费，避免触发每人 3 个待配对的限制。
      expect(pairings.claim(pairing.code)).not.toBeNull()
    }
    expect(codes.size).toBe(200)

    const hostIds = new Set([newHostId(), newHostId(), newHostId()])
    expect(hostIds.size).toBe(3)
    for (const hostId of hostIds) expect(hostId).toMatch(/^h[0-9a-f]{12}$/)
  })

  it("新建电脑为 name+新 hostId，重新配对沿用传入的 hostId 且 name 为空", () => {
    let now = 1_000_000
    const pairings = new AcpPairings({ ttlMs: 1_000, now: () => now })
    const fresh = pairings.create(3, { name: "工作电脑" })
    expect(fresh.ownerId).toBe(3)
    expect(fresh.name).toBe("工作电脑")
    expect(fresh.hostId).toMatch(/^h[0-9a-f]{12}$/)
    expect(fresh.state).toBe("pending")
    expect(fresh.expiresAt).toBe(now + 1_000)
    expect(pairings.get(fresh.code)).toBe(fresh)

    const repartner = pairings.create(3, { hostId: fresh.hostId })
    expect(repartner.hostId).toBe(fresh.hostId)
    expect(repartner.name).toBeNull()
    expect(repartner.expiresAt).toBe(now + 1_000)
  })

  it("每人最多 3 个待配对，占用/出结果后释放名额；全局最多 20 个", () => {
    const pairings = new AcpPairings()
    const mine = [0, 1, 2].map((index) => pairings.create(7, { name: `PC${index}` }))
    expect(() => pairings.create(7, { name: "PC3" })).toThrow("待配对请求过多")

    // 占用仍在生效，不释放名额。
    expect(pairings.claim(mine[0]!.code)).not.toBeNull()
    const replacement = pairings.create(7, { name: "PC-replacement" })
    expect(replacement.state).toBe("pending")
    expect(() => pairings.create(7, { name: "PC4" })).toThrow("待配对请求过多")
    pairings.finish(mine[1]!.code)
    const fourth = pairings.create(7, { name: "PC4" })
    expect(fourth.state).toBe("pending")

    const global = new AcpPairings()
    for (let index = 0; index < 20; index += 1) {
      global.create(1_000 + index, { name: `G${index}` })
    }
    expect(() => global.create(2_000, { name: "overflow" })).toThrow("待配对请求过多")
  })

  it("15 分钟后过期：pending → expired、claim 返回 null，保留窗口结束后清理", () => {
    let now = 5_000_000
    const pairings = new AcpPairings({ ttlMs: 15 * 60_000, now: () => now })
    const pairing = pairings.create(1, { name: "电脑" })
    now += 15 * 60_000 - 1
    expect(pairings.get(pairing.code)?.state).toBe("pending")
    now += 1
    expect(pairings.get(pairing.code)?.state).toBe("expired")
    expect(pairings.claim(pairing.code)).toBeNull()
    // 出结果后再保留 60 秒供页面查询，之后从内存中删除。
    expect(pairings.get(pairing.code)?.state).toBe("expired")
    now += 60_000
    expect(pairings.get(pairing.code)).toBeNull()
  })

  it("claim 只成功一次；finish/fail 后的状态不可再次 claim", () => {
    const pairings = new AcpPairings()
    const paired = pairings.create(1, { name: "A" })
    expect(pairings.claim(paired.code)?.state).toBe("claimed")
    expect(pairings.claim(paired.code)).toBeNull()
    pairings.finish(paired.code)
    expect(pairings.get(paired.code)?.state).toBe("paired")
    expect(pairings.claim(paired.code)).toBeNull()

    const failed = pairings.create(1, { name: "B" })
    pairings.fail(failed.code)
    expect(pairings.get(failed.code)?.state).toBe("expired")
    expect(pairings.claim(failed.code)).toBeNull()

    expect(pairings.get("AAAAAA-BBBBBB")).toBeNull()
    pairings.finish("ZZZZZZ-ZZZZZZ")
    pairings.fail("ZZZZZZ-ZZZZZZ")
  })
})

describe("AcpNodeStore", () => {
  it("新建节点：令牌只以 SHA-256 落盘，明文可查、代次为 1", () => {
    const file = tempFile()
    const now = new Date("2026-05-01T00:00:00.000Z")
    const store = new AcpNodeStore(file, { protector: plainProtector, now: () => now })
    expect(store.version).toBe(0)
    const hostId = newHostId()
    const { node, token } = store.create({ ownerId: 1, hostId })
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(node).toMatchObject({ ownerId: 1, hostId, generation: 1, revoked: false, createdAt: now.toISOString() })
    expect(node.lastSeenAt).toBeUndefined()
    expect(node.tokenHash).toBe(sha256(token))
    expect(store.version).toBe(1)
    expect(store.byToken(token)?.nodeId).toBe(node.nodeId)
    expect(store.byHost(hostId)?.nodeId).toBe(node.nodeId)
    expect(store.list()).toHaveLength(1)

    const raw = readFileSync(file, "utf8")
    expect(raw).not.toContain(token)
    const doc = JSON.parse(raw) as { version: number; nodes: AcpNodeRecord[] }
    expect(doc.version).toBe(1)
    expect(doc.nodes[0]?.tokenHash).toBe(sha256(token))
    expect(doc.nodes[0]).not.toHaveProperty("token")
    expect(() => store.create({ ownerId: 1, hostId })).toThrow("该主机已有节点登记")
  })

  it("byToken 拒绝空值、超长值与未知令牌，已撤销节点视为不存在", () => {
    const file = tempFile()
    const store = new AcpNodeStore(file, { protector: plainProtector })
    const { node, token } = store.create({ ownerId: 2, hostId: newHostId() })
    expect(store.byToken("")).toBeNull()
    expect(store.byToken("x".repeat(257))).toBeNull()
    expect(store.byToken("not-a-real-token")).toBeNull()
    store.revoke(node.nodeId)
    expect(store.byToken(token)).toBeNull()
    expect(store.byHost(node.hostId)?.revoked).toBe(true)
    expect(store.byHost("hffffffffffff")).toBeUndefined()
  })

  it("touch 只更新 lastSeenAt，不改 generation，并持久化", () => {
    const file = tempFile()
    let now = new Date("2026-05-01T00:00:00.000Z")
    const store = new AcpNodeStore(file, { protector: plainProtector, now: () => now })
    const { node } = store.create({ ownerId: 1, hostId: newHostId() })
    now = new Date("2026-05-01T00:05:00.000Z")
    store.touch(node.nodeId)
    const touched = store.byHost(node.hostId)
    expect(touched?.lastSeenAt).toBe(now.toISOString())
    expect(touched?.generation).toBe(1)
    expect(store.version).toBe(2)
    // 未知节点是空操作。
    store.touch("missing")
    expect(store.version).toBe(2)

    const reloaded = new AcpNodeStore(file, { protector: plainProtector })
    expect(reloaded.byHost(node.hostId)?.lastSeenAt).toBe(now.toISOString())
    expect(reloaded.byHost(node.hostId)?.generation).toBe(1)
  })

  it("observe 落盘计算机名、Daemon 版本、系统与最近在线时间", () => {
    const file = tempFile()
    let now = new Date("2026-05-01T00:00:00.000Z")
    const store = new AcpNodeStore(file, { protector: plainProtector, now: () => now })
    const { node } = store.create({ ownerId: 1, hostId: newHostId() })
    expect(store.byHost(node.hostId)?.computerName).toBeUndefined()
    now = new Date("2026-05-01T00:10:00.000Z")
    store.observe(node.nodeId, { computerName: "DESKTOP-ABC", daemonVersion: "0.2.0", os: "Windows 10.0.22631" })
    expect(store.byHost(node.hostId)).toMatchObject({
      computerName: "DESKTOP-ABC", daemonVersion: "0.2.0", os: "Windows 10.0.22631",
      lastSeenAt: now.toISOString(), generation: 1,
    })
    // 重新加载后仍然在：离线页面要靠这些事实显示最近一次 hello。
    const reloaded = new AcpNodeStore(file, { protector: plainProtector })
    expect(reloaded.byHost(node.hostId)).toMatchObject({
      computerName: "DESKTOP-ABC", daemonVersion: "0.2.0", os: "Windows 10.0.22631", lastSeenAt: now.toISOString(),
    })
  })

  it("observe 对不存在的节点是空操作；三个事实类型不对的记录判为无效", () => {
    const file = tempFile()
    const store = new AcpNodeStore(file, { protector: plainProtector })
    const { node } = store.create({ ownerId: 1, hostId: newHostId() })
    store.observe("missing", { computerName: "X-PC", daemonVersion: "1.0.0", os: "Windows" })
    expect(store.version).toBe(1)
    expect(store.byHost(node.hostId)?.computerName).toBeUndefined()

    const raw = JSON.parse(readFileSync(file, "utf8")) as { version: 1; nodes: Array<Record<string, unknown>> }
    for (const [field, value] of [["computerName", 1], ["daemonVersion", true], ["os", ["Windows"]]] as const) {
      const broken = tempFile()
      writeRaw(broken, JSON.stringify({ ...raw, nodes: [{ ...raw.nodes[0], [field]: value }] }))
      const loaded = new AcpNodeStore(broken, { protector: plainProtector })
      expect(loaded.corruptReason, field).toMatch(/节点记录无效/)
      expect(loaded.list()).toEqual([])
    }
  })

  it("repair 使代次 +1、旧令牌失效、新令牌生效；revoke 同理且可再次 repair", () => {
    const file = tempFile()
    const now = new Date("2026-05-01T00:00:00.000Z")
    const store = new AcpNodeStore(file, { protector: plainProtector, now: () => now })
    const created = store.create({ ownerId: 1, hostId: newHostId() })
    const firstToken = created.token
    store.touch(created.node.nodeId)

    const repaired = store.repair(created.node)
    expect(repaired.node.generation).toBe(2)
    expect(repaired.node.revoked).toBe(false)
    expect(repaired.node.createdAt).toBe(created.node.createdAt)
    expect(repaired.node.lastSeenAt).toBe(now.toISOString())
    expect(repaired.token).not.toBe(firstToken)
    expect(store.byToken(firstToken)).toBeNull()
    expect(store.byToken(repaired.token)?.nodeId).toBe(created.node.nodeId)

    const revoked = store.revoke(created.node.nodeId)
    expect(revoked).toMatchObject({ generation: 3, revoked: true })
    expect(store.revoke("missing")).toBeNull()
    expect(store.byToken(repaired.token)).toBeNull()

    const again = store.repair(revoked as AcpNodeRecord)
    expect(again.node.generation).toBe(4)
    expect(again.node.revoked).toBe(false)
    expect(store.byToken(again.token)?.generation).toBe(4)
    expect(store.byToken(repaired.token)).toBeNull()
  })

  it("removeWhereHost 只删除不在保留清单里的节点", () => {
    const file = tempFile()
    const store = new AcpNodeStore(file, { protector: plainProtector })
    const keep = store.create({ ownerId: 1, hostId: newHostId() })
    const orphan = store.create({ ownerId: 2, hostId: newHostId() })
    expect(store.removeWhereHost((hostId) => hostId === keep.node.hostId)).toEqual([orphan.node.nodeId])
    expect(store.list().map((node) => node.nodeId)).toEqual([keep.node.nodeId])
    expect(store.byHost(orphan.node.hostId)).toBeUndefined()
    expect(store.removeWhereHost(() => true)).toEqual([])
    const reloaded = new AcpNodeStore(file, { protector: plainProtector })
    expect(reloaded.list().map((node) => node.nodeId)).toEqual([keep.node.nodeId])
  })

  it("文件损坏时 fail-closed 但不抛出：无节点、不能签名、拒绝写入且不覆盖损坏文件", () => {
    const cases: Array<[string, RegExp]> = [
      ["{not json", /JSON|Unexpected/i],
      [JSON.stringify({ version: 2, nodes: [] }), /节点登记文件无效/],
      [JSON.stringify({
        version: 1,
        nodes: [{ nodeId: "n", ownerId: 1, hostId: "h", generation: 1, tokenHash: "short", revoked: false, createdAt: "2026-01-01T00:00:00Z" }],
      }), /节点记录无效/],
      [JSON.stringify({
        version: 1,
        nodes: [{ nodeId: "n", ownerId: 0, hostId: "h", generation: 1, tokenHash: "a".repeat(64), revoked: false, createdAt: "2026-01-01T00:00:00Z" }],
      }), /节点记录无效/],
    ]
    for (const [raw, reason] of cases) {
      const file = tempFile()
      writeRaw(file, raw)
      // 平台没有 uncaughtException 处理器：加载失败只能进入损坏状态，不能把服务启动拖垮。
      const store = new AcpNodeStore(file, { protector: plainProtector })
      expect(store.corruptReason).toMatch(reason)
      expect(store.list()).toEqual([])
      expect(store.byHost("hunknown")).toBeUndefined()
      expect(store.byToken("token")).toBeNull()
      expect(store.signingAvailable()).toBe(false)
      expect(() => store.signing()).toThrow("拒绝写入")
      expect(() => store.create({ ownerId: 1, hostId: newHostId() })).toThrow("拒绝写入")
      expect(() => store.revoke("missing")).toThrow("拒绝写入")
      expect(() => store.touch("missing")).toThrow("拒绝写入")
      expect(store.removeWhereHost(() => true)).toEqual([])
      // 损坏文件一个字节都不改：保留给管理员从备份恢复或重新配对。
      expect(readFileSync(file, "utf8")).toBe(raw)
    }

    // 篡改文件替换 tokenHash 后，旧令牌不再有效（令牌只以哈希比对，无法反推）。
    const tampered = tempFile()
    const store = new AcpNodeStore(tampered, { protector: plainProtector })
    const { token } = store.create({ ownerId: 1, hostId: newHostId() })
    const doc = JSON.parse(readFileSync(tampered, "utf8")) as { version: 1; nodes: AcpNodeRecord[] }
    doc.nodes[0]!.tokenHash = sha256("attacker-token")
    writeRaw(tampered, JSON.stringify(doc))
    const reloaded = new AcpNodeStore(tampered, { protector: plainProtector })
    expect(reloaded.byToken(token)).toBeNull()
  })

  it("rename 第一次被占用后重试成功，登记照常落盘", () => {
    const file = tempFile()
    const store = new AcpNodeStore(file, { protector: plainProtector })
    renameFault.remaining = 1
    try {
      const { node } = store.create({ ownerId: 1, hostId: newHostId() })
      expect(renameFault.remaining).toBe(0)
      expect(store.version).toBe(1)
      const reloaded = new AcpNodeStore(file, { protector: plainProtector })
      expect(reloaded.byHost(node.hostId)?.nodeId).toBe(node.nodeId)
    } finally {
      renameFault.remaining = 0
    }
  })

  it("rename 一直失败时只记日志并保留内存状态，不抛出、不留临时文件", () => {
    const file = tempFile()
    const store = new AcpNodeStore(file, { protector: plainProtector })
    renameFault.remaining = Number.POSITIVE_INFINITY
    try {
      const { node } = store.create({ ownerId: 1, hostId: newHostId() })
      expect(store.byHost(node.hostId)?.nodeId).toBe(node.nodeId)
      expect(store.version).toBe(0)
      expect(existsSync(file)).toBe(false)
      expect(existsSync(`${file}.tmp`)).toBe(false)
    } finally {
      renameFault.remaining = 0
    }
  })

  it("签名私钥只解一次；密钥记录轮换后重新解开", () => {
    const file = tempFile()
    const counter = { unprotect: 0 }
    const protector: KeyProtector = {
      protect: (key) => key,
      unprotect: (blob) => {
        counter.unprotect += 1
        return blob
      },
    }
    const store = new AcpNodeStore(file, { protector })
    const publicKey = store.signing().publicKey
    expect(store.signing().publicKey).toBe(publicKey)
    expect(store.signing().publicKey).toBe(publicKey)
    expect(counter.unprotect).toBe(1)

    // 轮换：换一份新的签名记录（等价于未来的密钥轮换），缓存按记录内容失效。
    const rotated = generateKeyPairSync("ed25519")
    const record = {
      publicKey: rotated.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
      protectedPrivateKey: rotated.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    }
    ;(store as unknown as { doc: { signing?: unknown } }).doc.signing = record
    expect(store.signing().publicKey).toBe(record.publicKey)
    expect(counter.unprotect).toBe(2)
  })

  it("明文保护器下签名密钥稳定、可用于验签，且私钥以保护后的形态落盘", () => {
    const file = tempFile()
    const store = new AcpNodeStore(file, { protector: plainProtector })
    const signing = store.signing()
    expect(signing.publicKey).toMatch(/^[A-Za-z0-9+/]+=*$/)
    expect(store.signingAvailable()).toBe(true)
    const payload = Buffer.from("version\nsha\nsize", "utf8")
    const signature = signing.sign(payload)
    const publicKey = createPublicKey({ key: Buffer.from(signing.publicKey, "base64"), format: "der", type: "spki" })
    expect(verify(null, payload, publicKey, signature)).toBe(true)

    const raw = readFileSync(file, "utf8")
    expect(raw).not.toContain("BEGIN PRIVATE KEY")
    expect(raw).not.toContain("BEGIN PUBLIC KEY")
    const doc = JSON.parse(raw) as { signing?: { publicKey: string; protectedPrivateKey: string } }
    expect(doc.signing?.publicKey).toBe(signing.publicKey)
    expect(doc.signing?.protectedPrivateKey).toBeTruthy()

    const reloaded = new AcpNodeStore(file, { protector: plainProtector })
    expect(reloaded.signing().publicKey).toBe(signing.publicKey)
  })

  it("保护器真正改写私钥字节；解不开时 signingAvailable 为 false", () => {
    const xor: KeyProtector = {
      protect: (key) => Buffer.from(key.map((byte) => byte ^ 0xff)),
      unprotect: (blob) => Buffer.from(blob.map((byte) => byte ^ 0xff)),
    }
    const file = tempFile()
    const store = new AcpNodeStore(file, { protector: xor })
    const signing = store.signing()
    const doc = JSON.parse(readFileSync(file, "utf8")) as { signing: { protectedPrivateKey: string } }
    const stored = Buffer.from(doc.signing.protectedPrivateKey, "base64")
    // PKCS#8 DER 以 SEQUENCE(0x30) 开头：保护器生效后文件里不应再是这个形态。
    expect(stored[0]).not.toBe(0x30)
    const payload = Buffer.from("payload", "utf8")
    const publicKey = createPublicKey({ key: Buffer.from(signing.publicKey, "base64"), format: "der", type: "spki" })
    expect(verify(null, payload, publicKey, signing.sign(payload))).toBe(true)

    const reloaded = new AcpNodeStore(file, { protector: xor })
    expect(reloaded.signing().publicKey).toBe(signing.publicKey)

    const unusable = new AcpNodeStore(file, {
      protector: { protect: (key) => key, unprotect: () => { throw new Error("unavailable") } },
    })
    expect(unusable.signingAvailable()).toBe(false)
    expect(() => unusable.signing()).toThrow("unavailable")
  })
})
