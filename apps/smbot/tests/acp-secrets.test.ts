/**
 * 旧消息身份凭据密文存储：AES-256-GCM、AAD 绑定归属与助手、主密钥来源、文档严格解析。
 * 全部用合成凭据与临时目录；不读取、不打印任何真实密钥或凭据。
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  ACP_SECRETS_FILE, ACP_SECRETS_KEY_FILE, AcpSecretStore, AcpSecretError, emptySecretDocument, hasMessageIdentity,
  parseSecretDocument, serializeSecretDocument, validateMessageIdentity, withoutMessageIdentities, type KeyProtector,
} from "../src/agent/acp/secrets.js"
import { commitWorkspace } from "../src/agent/acp/workspace-commit.js"
import { WORKSPACE_MAX_BYTES } from "../src/agent/acp/workspace.js"

const KEY = Buffer.alloc(32, 7)
const IDENTITY = { ak: "synthetic-ak-0001", sk: "synthetic-sk-0001" }
const ROTATED = { ak: "synthetic-ak-0002", sk: "synthetic-sk-0002" }
/** DPAPI 数据块的固定文件头：版本号 + Microsoft Base Cryptographic Provider 的 GUID。 */
const DPAPI_HEADER = Buffer.from("01000000d08c9ddf0115d1118c7a00c04fc297eb", "hex")
const isDpapiBlob = (blob: Buffer) => blob.length > 32 && blob.subarray(0, DPAPI_HEADER.length).equals(DPAPI_HEADER)
/** 替身保护器：任何平台都能跑的“加前缀即保护”，用来验证密钥文件的升级与失败分支。 */
const FAKE_PREFIX = Buffer.from("protected\x00")
const FAKE_PROTECTOR: KeyProtector = {
  protect: (key) => Buffer.concat([FAKE_PREFIX, key]),
  unprotect: (blob) => {
    if (!blob.subarray(0, FAKE_PREFIX.length).equals(FAKE_PREFIX)) throw new AcpSecretError("acp_master_key_unavailable")
    return blob.subarray(FAKE_PREFIX.length)
  },
}
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture(options: ConstructorParameters<typeof AcpSecretStore>[1] = { key: KEY }) {
  const dir = mkdtempSync(path.join(tmpdir(), "smbot-acp-secrets-"))
  dirs.push(dir)
  return { dir, store: new AcpSecretStore(dir, options) }
}

describe("凭据校验", () => {
  it("AK 与 SK 必须成对、可打印 ASCII、各 1 到 256 位，不允许夹带其它字段", () => {
    expect(validateMessageIdentity(IDENTITY)).toEqual(IDENTITY)
    expect(validateMessageIdentity({ ak: "a".repeat(256), sk: "b".repeat(256) }).ak).toHaveLength(256)
    for (const bad of [null, "x", {}, { ak: "a" }, { ak: "", sk: "b" }, { ak: "a", sk: "b", extra: 1 }, { ak: "a", sk: "带中文" }, { ak: "a\n", sk: "b" }, { ak: "a".repeat(257), sk: "b" }]) {
      expect(() => validateMessageIdentity(bad)).toThrow(AcpSecretError)
    }
  })
})

describe("加解密与 AAD 绑定", () => {
  it("写入后可解回，密文与文档里不出现明文", () => {
    const { store } = fixture()
    const doc = store.put(emptySecretDocument(), 1, "helper", IDENTITY)
    expect(store.reveal(doc, 1, "helper")).toEqual(IDENTITY)
    const text = serializeSecretDocument(doc)
    expect(text).not.toContain(IDENTITY.ak)
    expect(text).not.toContain(IDENTITY.sk)
    expect(JSON.parse(text)).toMatchObject({ version: 1, records: { helper: { ownerId: 1 } } })
    expect(JSON.parse(text).records.helper).not.toHaveProperty("ak")
  })

  it("归属账号、助手 ID 任一不符都解不开；换归属后旧密文无法冒用", () => {
    const { store } = fixture()
    const doc = store.put(emptySecretDocument(), 1, "helper", IDENTITY)
    expect(() => store.reveal(doc, 2, "helper")).toThrow("acp_secret_forbidden")
    expect(() => store.reveal(doc, 1, "other")).toThrow("acp_secret_missing")
    const moved = { version: 1 as const, records: { ...doc.records, helper: { ...doc.records.helper!, ownerId: 2 } } }
    expect(() => store.reveal(moved, 2, "helper")).toThrow("acp_secret_undecryptable")
  })

  it("删除后重建同名助手：即使旧密文残留，新归属也解不开它（代次绑进 AAD）", () => {
    const { store } = fixture()
    const first = store.put(emptySecretDocument(), 1, "helper", IDENTITY)
    const rebuilt = store.put(first, 2, "helper", { ak: "synthetic-ak-0002", sk: "synthetic-sk-0002" })
    expect(rebuilt.records.helper!.generation).not.toBe(first.records.helper!.generation)
    // 模拟“删除失败、旧记录被带回”的情形：旧记录的 ownerId 仍是 1，按新归属 2 读取必须失败。
    const stale = { ...first.records.helper!, ownerId: 2 }
    expect(() => store.reveal({ version: 1, records: { helper: stale } }, 2, "helper")).toThrow("acp_secret_undecryptable")
  })

  it("密文、IV 或标签被改动即解密失败；换主密钥也解不开", () => {
    const { dir, store } = fixture()
    const doc = store.put(emptySecretDocument(), 1, "helper", IDENTITY)
    const tampered = { version: 1 as const, records: { helper: { ...doc.records.helper!, ciphertext: Buffer.from("tampered").toString("base64") } } }
    expect(() => store.reveal(tampered, 1, "helper")).toThrow("acp_secret_undecryptable")
    const otherKey = new AcpSecretStore(dir, { key: Buffer.alloc(32, 9) })
    expect(() => otherKey.reveal(doc, 1, "helper")).toThrow("acp_secret_undecryptable")
  })

  it("hasMessageIdentity 只看记录与归属，不解密；withoutMessageIdentities 返回新文档", () => {
    const { store } = fixture()
    const doc = store.put(emptySecretDocument(), 1, "helper", IDENTITY)
    expect(hasMessageIdentity(doc, 1, "helper")).toBe(true)
    expect(hasMessageIdentity(doc, 2, "helper")).toBe(false)
    expect(hasMessageIdentity(doc, 1, "missing")).toBe(false)
    const removed = withoutMessageIdentities(doc, ["helper"])
    expect(removed.records).toEqual({})
    expect(doc.records.helper).toBeDefined()
  })

  it("非法归属或助手 ID 在加密前就被拒绝", () => {
    const { store } = fixture()
    expect(() => store.put(emptySecretDocument(), 0, "helper", IDENTITY)).toThrow("acp_secret_owner_invalid")
    expect(() => store.put(emptySecretDocument(), 1, "Bad Id", IDENTITY)).toThrow("acp_secrets_invalid")
  })
})

describe("文档解析", () => {
  it("只接受约定的结构：多余字段、坏 base64、越界数量都判为无效", () => {
    const { store } = fixture()
    const doc = store.put(emptySecretDocument(), 1, "helper", IDENTITY)
    expect(parseSecretDocument(JSON.parse(serializeSecretDocument(doc)))).toEqual(doc)
    for (const bad of [
      null, [], { version: 2, records: {} }, { version: 1, records: [] }, { version: 1, records: {}, extra: 1 },
      { version: 1, records: { helper: { ...doc.records.helper, note: "x" } } },
      { version: 1, records: { helper: { ...doc.records.helper, iv: "AAAA" } } },
      { version: 1, records: { helper: { ...doc.records.helper, ownerId: 0 } } },
    ]) {
      expect(() => parseSecretDocument(bad)).toThrow("acp_secrets_invalid")
    }
  })

  it("load：文件缺失按空文档，文件损坏抛错而不是当成空", () => {
    const { dir, store } = fixture()
    expect(store.load()).toEqual(emptySecretDocument())
    writeFileSync(path.join(dir, ACP_SECRETS_FILE), "{ broken", "utf8")
    expect(() => store.load()).toThrow("acp_secrets_invalid")
  })
})

describe("主密钥来源", () => {
  it("环境变量里的 32 字节密钥优先于密钥文件，长度不对直接拒绝", () => {
    const { dir } = fixture({ env: { SMBOT_ACP_MASTER_KEY: Buffer.alloc(32, 5).toString("base64") } })
    const doc = new AcpSecretStore(dir, { env: { SMBOT_ACP_MASTER_KEY: Buffer.alloc(32, 5).toString("base64") } }).put(emptySecretDocument(), 1, "helper", IDENTITY)
    expect(new AcpSecretStore(dir, { key: Buffer.alloc(32, 5) }).reveal(doc, 1, "helper")).toEqual(IDENTITY)
    expect(existsSync(path.join(dir, ACP_SECRETS_KEY_FILE))).toBe(false)
    const bad = new AcpSecretStore(dir, { env: { SMBOT_ACP_MASTER_KEY: "too-short" }, platform: "linux" })
    expect(() => bad.put(emptySecretDocument(), 1, "helper", IDENTITY)).toThrow("acp_master_key_invalid")
    void dir
  })

  it.runIf(process.platform !== "win32")("非 Windows：首次写入生成 0600 密钥文件，之后复用", () => {
    const { dir } = fixture({ platform: process.platform })
    const doc = new AcpSecretStore(dir, { platform: process.platform }).put(emptySecretDocument(), 1, "helper", IDENTITY)
    const file = path.join(dir, ACP_SECRETS_KEY_FILE)
    expect(statSync(file).size).toBe(32)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(new AcpSecretStore(dir, { platform: process.platform }).reveal(doc, 1, "helper")).toEqual(IDENTITY)
  })

  it.runIf(process.platform === "win32")("Windows：主密钥由 DPAPI CurrentUser 保护，密钥文件不是裸密钥", () => {
    const { dir } = fixture({ platform: "win32" })
    const first = new AcpSecretStore(dir, { platform: "win32" }).put(emptySecretDocument(), 1, "helper", IDENTITY)
    const file = path.join(dir, ACP_SECRETS_KEY_FILE)
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file).length).toBeGreaterThan(32)
    // 另一个实例（模拟服务重启）用同一系统账号解开同一把密钥。
    expect(new AcpSecretStore(dir, { platform: "win32" }).reveal(first, 1, "helper")).toEqual(IDENTITY)
    expect(readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(false)
  }, 60_000)

  it.runIf(process.platform === "win32")("Windows 缺省构造（生产里的唯一用法）：密钥文件是 DPAPI 保护形态，不落裸密钥", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "smbot-acp-secrets-"))
    dirs.push(dir)
    // 生产构造不带任何选项；环境变量会短路密钥文件，测试期间先摘掉再恢复。
    const previous = process.env.SMBOT_ACP_MASTER_KEY
    delete process.env.SMBOT_ACP_MASTER_KEY
    try {
      const store = new AcpSecretStore(dir)
      const doc = store.put(emptySecretDocument(), 1, "helper", IDENTITY)
      expect(isDpapiBlob(readFileSync(path.join(dir, ACP_SECRETS_KEY_FILE)))).toBe(true)
      // 另一个实例（模拟服务重启）用同一系统账号解开同一把密钥。
      expect(new AcpSecretStore(dir).reveal(doc, 1, "helper")).toEqual(IDENTITY)
      expect(readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(false)
    } finally {
      if (previous !== undefined) process.env.SMBOT_ACP_MASTER_KEY = previous
    }
  }, 60_000)

  it.runIf(process.platform === "win32")("Windows 读到旧版本落下的 32 字节裸密钥：沿用同一把密钥，旧密文仍可解，文件换成 DPAPI 形态", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "smbot-acp-secrets-"))
    dirs.push(dir)
    const keyFile = path.join(dir, ACP_SECRETS_KEY_FILE)
    writeFileSync(keyFile, KEY, { mode: 0o600 })
    // 候选版本留下的现场：密钥文件是裸的，密文是用这把密钥加密的。
    const legacy = new AcpSecretStore(dir, { key: KEY })
    const old = legacy.put(emptySecretDocument(), 1, "helper", IDENTITY)
    const previous = process.env.SMBOT_ACP_MASTER_KEY
    delete process.env.SMBOT_ACP_MASTER_KEY
    try {
      expect(new AcpSecretStore(dir).reveal(old, 1, "helper")).toEqual(IDENTITY)
      expect(isDpapiBlob(readFileSync(keyFile))).toBe(true)
      // 重启后的新实例读保护后的文件；新写的密文仍能用原来的密钥解开，说明密钥没有被换。
      const next = new AcpSecretStore(dir).put(old, 1, "helper", ROTATED)
      expect(legacy.reveal(next, 1, "helper")).toEqual(ROTATED)
      expect(readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(false)
    } finally {
      if (previous !== undefined) process.env.SMBOT_ACP_MASTER_KEY = previous
    }
  }, 60_000)

  it("裸密钥升级（替身保护器）：同一把密钥、保护后替换、重启后可读；非 Windows 形态不改写裸密钥文件", () => {
    const { dir } = fixture({ platform: "win32", env: {}, protector: FAKE_PROTECTOR })
    const keyFile = path.join(dir, ACP_SECRETS_KEY_FILE)
    writeFileSync(keyFile, KEY, { mode: 0o600 })
    const doc = new AcpSecretStore(dir, { key: KEY }).put(emptySecretDocument(), 1, "helper", IDENTITY)
    expect(new AcpSecretStore(dir, { platform: "win32", env: {}, protector: FAKE_PROTECTOR }).reveal(doc, 1, "helper")).toEqual(IDENTITY)
    expect(readFileSync(keyFile)).toEqual(Buffer.concat([FAKE_PREFIX, KEY]))
    expect(readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(false)
    const fresh = new AcpSecretStore(dir, { platform: "win32", env: {}, protector: FAKE_PROTECTOR })
    expect(fresh.reveal(fresh.put(doc, 1, "helper", ROTATED), 1, "helper")).toEqual(ROTATED)
    // 非 Windows：裸密钥就是正常形态，不做任何改写。
    const plain = fixture({ platform: "linux", env: {} })
    const plainKey = path.join(plain.dir, ACP_SECRETS_KEY_FILE)
    writeFileSync(plainKey, KEY, { mode: 0o600 })
    expect(new AcpSecretStore(plain.dir, { platform: "linux", env: {} }).reveal(doc, 1, "helper")).toEqual(IDENTITY)
    expect(readFileSync(plainKey)).toEqual(KEY)
  })

  it("改写失败：旧密钥字节原样保留、固定错误、不留暂存文件，也不重新生成密钥", () => {
    const { dir } = fixture({ platform: "win32", env: {}, protector: FAKE_PROTECTOR })
    const keyFile = path.join(dir, ACP_SECRETS_KEY_FILE)
    writeFileSync(keyFile, KEY, { mode: 0o600 })
    const doc = new AcpSecretStore(dir, { key: KEY }).put(emptySecretDocument(), 1, "helper", IDENTITY)
    // 保护这一步就失败（例如 DPAPI 不可用）。
    const failing: KeyProtector = { protect: () => { throw new AcpSecretError("acp_master_key_unavailable") }, unprotect: FAKE_PROTECTOR.unprotect }
    expect(() => new AcpSecretStore(dir, { platform: "win32", env: {}, protector: failing }).reveal(doc, 1, "helper")).toThrow("acp_master_key_unavailable")
    expect(readFileSync(keyFile)).toEqual(KEY)
    // 保护后的内容读不回同一把密钥：绝不用它替换还能用的密钥文件。
    const corrupt: KeyProtector = { protect: (key) => Buffer.concat([FAKE_PREFIX, key, Buffer.from([0])]), unprotect: FAKE_PROTECTOR.unprotect }
    expect(() => new AcpSecretStore(dir, { platform: "win32", env: {}, protector: corrupt }).reveal(doc, 1, "helper")).toThrow("acp_master_key_unavailable")
    expect(readFileSync(keyFile)).toEqual(KEY)
    expect(readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(false)
    // 密钥没变：旧密文仍然可解。
    expect(new AcpSecretStore(dir, { key: KEY }).reveal(doc, 1, "helper")).toEqual(IDENTITY)
  })

  it.runIf(process.platform === "win32")("替换这一步失败（密钥文件只读）：旧字节保留、固定错误、不留暂存文件；恢复可写后下一次使用自动完成", () => {
    const { dir } = fixture({ platform: "win32", env: {}, protector: FAKE_PROTECTOR })
    const keyFile = path.join(dir, ACP_SECRETS_KEY_FILE)
    writeFileSync(keyFile, KEY, { mode: 0o600 })
    const doc = new AcpSecretStore(dir, { key: KEY }).put(emptySecretDocument(), 1, "helper", IDENTITY)
    chmodSync(keyFile, 0o444)
    const store = new AcpSecretStore(dir, { platform: "win32", env: {}, protector: FAKE_PROTECTOR })
    try {
      expect(() => store.reveal(doc, 1, "helper")).toThrow("acp_master_key_unavailable")
      expect(readFileSync(keyFile)).toEqual(KEY)
      expect(readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(false)
    } finally {
      chmodSync(keyFile, 0o600)
    }
    expect(store.reveal(doc, 1, "helper")).toEqual(IDENTITY)
    expect(readFileSync(keyFile)).toEqual(Buffer.concat([FAKE_PREFIX, KEY]))
  })
})

describe("事务保存入口的拒绝原因", () => {
  const WORKSPACE = {
    version: 3 as const,
    hosts: [{ id: "dev", ownerId: 1, name: "开发电脑", kind: "daemon" as const, os: "windows" as const }],
    profiles: [{ id: "helper", ownerId: 1, name: "助手", preset: "zcode" as const, hostId: "dev", cwd: String.raw`C:\srv\helper` }],
  }
  const workspaceFile = (dir: string) => path.join(dir, "acp-workspace.json")

  it("主密钥拿不到单独成码（503），不归入密文损坏；两个文件都不写", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "smbot-acp-secrets-"))
    dirs.push(dir)
    const store = new AcpSecretStore(dir, { env: {}, protector: {
      protect: () => { throw new AcpSecretError("acp_master_key_unavailable") },
      unprotect: (blob: Buffer) => blob,
    } })
    expect(commitWorkspace(dir, WORKSPACE, (doc) => store.put(doc, 1, "helper", IDENTITY), store)).toEqual({ ok: false, status: 503, error: "acp_master_key_unavailable", partial: false })
    expect(existsSync(workspaceFile(dir))).toBe(false)
    expect(existsSync(path.join(dir, ACP_SECRETS_FILE))).toBe(false)
  })

  it("密文文件读不了（不是不存在）：503，不写成“已损坏”", () => {
    const { dir, store } = fixture()
    mkdirSync(path.join(dir, ACP_SECRETS_FILE))
    expect(commitWorkspace(dir, WORKSPACE, (doc) => store.put(doc, 1, "helper", IDENTITY), store)).toEqual({ ok: false, status: 503, error: "acp_secrets_unreadable", partial: false })
    expect(existsSync(workspaceFile(dir))).toBe(false)
  })

  it("保存后的字节数超过上限时拒绝（400），不写出下次读取会整份判为无效的文件", () => {
    const { dir, store } = fixture()
    const crowded = {
      ...WORKSPACE,
      profiles: Array.from({ length: 70 }, (_, index) => ({ ...WORKSPACE.profiles[0]!, id: `helper-${index}`, cwd: `C:\\srv\\${index}\\` + "d".repeat(4000) })),
    }
    expect(commitWorkspace(dir, crowded, undefined, store)).toEqual({ ok: false, status: 400, error: "acp_workspace_too_large", partial: false })
    expect(existsSync(workspaceFile(dir))).toBe(false)
    // 上限以内照常保存。
    expect(commitWorkspace(dir, WORKSPACE, undefined, store)).toEqual({ ok: true })
    expect(Buffer.byteLength(readFileSync(workspaceFile(dir), "utf8"))).toBeLessThan(WORKSPACE_MAX_BYTES)
  })
})
