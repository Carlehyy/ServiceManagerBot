/**
 * Daemon 安装包读取：只读临时目录里的假 EXE 与 release.json。
 * 安装包与说明里的 SHA-256 对不上就当作没有安装包；校验结果按文件身份缓存，下发的字节每次再复核一遍。
 */
import { createHash, randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  DAEMON_EXE_NAME, DAEMON_RELEASE_FILE, readDaemonExe, readDaemonRelease,
} from "../src/agent/acp/daemon-release.js"

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex")

let root = ""
beforeAll(() => { root = mkdtempSync(path.join(os.tmpdir(), "acp-daemon-release-")) })
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

let counter = 0
function releaseDir(): string {
  counter += 1
  const dir = path.join(root, `case-${counter}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

interface Fixture {
  dir: string
  bytes: Buffer
  meta: { version: string; sha256: string; size: number; builtAt?: string; [key: string]: unknown }
}

function writeRelease(options: { version?: string; bytes?: Buffer; meta?: Record<string, unknown>; rawJson?: string } = {}): Fixture {
  const dir = releaseDir()
  const bytes = options.bytes ?? randomBytes(2_048)
  writeFileSync(path.join(dir, DAEMON_EXE_NAME), bytes)
  const meta: Fixture["meta"] = {
    version: options.version ?? "0.2.0",
    sha256: sha256(bytes),
    size: bytes.length,
    ...(options.meta ?? {}),
  }
  writeFileSync(path.join(dir, DAEMON_RELEASE_FILE), options.rawJson ?? `${JSON.stringify(meta, null, 2)}\n`)
  return { dir, bytes, meta }
}

const BASE_TIME = Date.parse("2026-01-01T00:00:00.000Z")
/** 显式设置修改时间：校验缓存按文件身份判断，测试不能指望两次写入之间的时间差。 */
function bump(exe: string, seconds: number): void {
  const at = new Date(BASE_TIME + seconds * 1000)
  utimesSync(exe, at, at)
}

describe("readDaemonRelease / readDaemonExe", () => {
  it("没有安装包或说明文件时返回 null", () => {
    const empty = releaseDir()
    expect(readDaemonRelease(empty)).toBeNull()
    const onlyExe = releaseDir()
    writeFileSync(path.join(onlyExe, DAEMON_EXE_NAME), randomBytes(2_048))
    expect(readDaemonRelease(onlyExe)).toBeNull()
    const onlyJson = releaseDir()
    writeFileSync(path.join(onlyJson, DAEMON_RELEASE_FILE), JSON.stringify({ version: "1.0.0", sha256: "a".repeat(64), size: 2_048 }))
    expect(readDaemonRelease(onlyJson)).toBeNull()
    expect(readDaemonRelease(path.join(root, "does-not-exist"))).toBeNull()
  })

  it("正常安装包：版本、大小、SHA-256、构建时间一致，字节原样读出", () => {
    const fixture = writeRelease({ version: "0.1.0", meta: { builtAt: "2026-12-01T00:00:00.000Z" } })
    const release = readDaemonRelease(fixture.dir)
    expect(release).toEqual({
      version: "0.1.0", sha256: fixture.meta.sha256, size: fixture.bytes.length,
      dir: fixture.dir, builtAt: "2026-12-01T00:00:00.000Z",
    })
    expect(readDaemonExe(release!)).toEqual(fixture.bytes)
    // builtAt 缺省或不是字符串时按可能截断的包处理，但版本仍可用。
    const noBuiltAt = writeRelease()
    expect(readDaemonRelease(noBuiltAt.dir)?.builtAt).toBeNull()
    const badBuiltAt = writeRelease({ meta: { builtAt: 123 } })
    expect(readDaemonRelease(badBuiltAt.dir)?.builtAt).toBeNull()
  })

  it("说明文件格式错误或版本/哈希/大小不合法时按不可用处理", () => {
    const badJson = releaseDir()
    writeFileSync(path.join(badJson, DAEMON_EXE_NAME), randomBytes(2_048))
    writeFileSync(path.join(badJson, DAEMON_RELEASE_FILE), "{not json")
    expect(readDaemonRelease(badJson)).toBeNull()

    const cases: Array<Record<string, unknown>> = [
      { version: "1.0.0 beta" },
      { version: "版本" },
      { version: "" },
      { sha256: "A".repeat(64) },
      { sha256: "abc" },
      { sha256: 123 },
      { size: "2048" },
      { size: 1.5 },
      { size: 2_047 },
      { size: 2_049 },
    ]
    for (const meta of cases) {
      const fixture = writeRelease({ meta })
      expect(readDaemonRelease(fixture.dir), JSON.stringify(meta)).toBeNull()
    }
    // 小于 1 KiB 的文件不能当成安装包。
    const tiny = writeRelease({ bytes: randomBytes(512) })
    expect(readDaemonRelease(tiny.dir)).toBeNull()
  })

  it("文件被换掉：大小不符或 SHA-256 不符时 release 都不可用，换回正确的文件后恢复", () => {
    const fixture = writeRelease()
    writeFileSync(path.join(fixture.dir, DAEMON_EXE_NAME), randomBytes(4_096))
    expect(readDaemonRelease(fixture.dir)).toBeNull()

    // 同长度替换：大小仍然对得上，但哈希对不上；配对、概览、下载必须给出同一个「没有可用安装包」。
    const tampered = writeRelease()
    const exe = path.join(tampered.dir, DAEMON_EXE_NAME)
    writeFileSync(exe, randomBytes(tampered.bytes.length))
    expect(readDaemonRelease(tampered.dir)).toBeNull()

    writeFileSync(exe, tampered.bytes)
    bump(exe, 1)
    const restored = readDaemonRelease(tampered.dir)!
    expect(restored.sha256).toBe(tampered.meta.sha256)
    // 读出字节时长度或哈希对不上一律拒绝下发。
    writeFileSync(exe, tampered.bytes.subarray(1))
    expect(readDaemonExe(restored)).toBeNull()
  })

  it("校验结果按文件身份缓存：文件或说明有变化就重新校验，缓存期间下发的字节仍逐次复核", () => {
    const fixture = writeRelease()
    const exe = path.join(fixture.dir, DAEMON_EXE_NAME)
    bump(exe, 10)
    const release = readDaemonRelease(fixture.dir)!
    expect(release.version).toBe("0.2.0")
    expect(readDaemonRelease(fixture.dir)).toEqual(release)

    // 只改说明里的哈希：与文件内容不再对应 → 不可用。
    const other = randomBytes(fixture.bytes.length)
    writeFileSync(path.join(fixture.dir, DAEMON_RELEASE_FILE), `${JSON.stringify({ ...fixture.meta, sha256: sha256(other) }, null, 2)}\n`)
    expect(readDaemonRelease(fixture.dir)).toBeNull()

    // EXE 换成与说明一致的内容 → 可用，字节原样读出。
    writeFileSync(exe, other)
    bump(exe, 11)
    const replaced = readDaemonRelease(fixture.dir)!
    expect(replaced.sha256).toBe(sha256(other))
    expect(readDaemonExe(replaced)).toEqual(other)

    // 修改时间被刻意改回原值的原地覆盖骗过了缓存：可用性判断沿用旧结果，但字节绝不未经复核就下发。
    writeFileSync(exe, randomBytes(other.length))
    bump(exe, 11)
    expect(readDaemonRelease(fixture.dir)).toEqual(replaced)
    expect(readDaemonExe(replaced)).toBeNull()
  })

  it("安装包文件被删除后读字节返回 null", () => {
    const fixture = writeRelease()
    const release = readDaemonRelease(fixture.dir)!
    rmSync(path.join(fixture.dir, DAEMON_EXE_NAME))
    expect(readDaemonExe(release)).toBeNull()
  })
})
