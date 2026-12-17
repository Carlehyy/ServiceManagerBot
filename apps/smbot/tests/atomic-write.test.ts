import fs, { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { atomicWriteBuffer } from "../src/config/atomic-write.js"
import { atomicWriteJson, atomicWriteText } from "../src/config/loader.js"

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!
const originalRename = fs.renameSync
let dir = ""

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`synthetic ${code}`), { code })
}

function expectNoTempFiles(): void {
  expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([])
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "smbot-atomic-write-"))
  Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" })
  vi.useFakeTimers()
  vi.spyOn(Atomics, "wait").mockImplementation((_array, _index, _value, timeout) => {
    vi.advanceTimersByTime(Number(timeout))
    return "timed-out"
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  Object.defineProperty(process, "platform", platformDescriptor)
  rmSync(dir, { recursive: true, force: true })
})

describe("atomicWriteText", () => {
  it.each(["EPERM", "EBUSY", "EACCES"])("Windows 暂时性 %s 锁释放后完成替换，且使用随机独占临时文件", (code) => {
    const file = path.join(dir, "config.json")
    writeFileSync(file, "old\n", "utf8")
    const writeSpy = vi.spyOn(fs, "writeFileSync")
    let attempts = 0
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (attempts++ < 2) throw fsError(code)
      originalRename(from, to)
    })

    atomicWriteText(file, "new\n")

    expect(readFileSync(file, "utf8")).toBe("new\n")
    expect(renameSpy).toHaveBeenCalledTimes(3)
    const tmp = String(renameSpy.mock.calls[0]![0])
    expect(path.basename(tmp)).toMatch(/^config\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/)
    expect(renameSpy.mock.calls.every(([source]) => source === tmp)).toBe(true)
    expect(writeSpy).toHaveBeenCalledWith(tmp, "new\n", { encoding: "utf8", flag: "wx" })
    expectNoTempFiles()
  })

  it("持续锁冲突在 500ms 后抛出，旧文件字节不变且无临时文件残留", () => {
    const file = path.join(dir, "config.json")
    const original = Buffer.from([0x00, 0xff, 0x41, 0x0a])
    writeFileSync(file, original)
    const error = fsError("EPERM")
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation(() => { throw error })
    const started = Date.now()

    expect(() => atomicWriteText(file, "replacement")).toThrow(error)

    expect(Date.now() - started).toBeLessThanOrEqual(500)
    expect(renameSpy.mock.calls.length).toBeGreaterThan(1)
    expect(readFileSync(file)).toEqual(original)
    expectNoTempFiles()
  })

  it("超出字节上限时在写临时文件前拒绝", () => {
    const file = path.join(dir, "config.json")
    writeFileSync(file, "old\n", "utf8")
    const writeSpy = vi.spyOn(fs, "writeFileSync")
    const renameSpy = vi.spyOn(fs, "renameSync")

    expect(() => atomicWriteText(file, "你好", 5)).toThrow("内容超过 5 字节")

    expect(writeSpy).not.toHaveBeenCalled()
    expect(renameSpy).not.toHaveBeenCalled()
    expect(readFileSync(file, "utf8")).toBe("old\n")
    expectNoTempFiles()
  })

  it("不可重试的重命名错误立即抛出并清理临时文件", () => {
    const file = path.join(dir, "config.json")
    writeFileSync(file, "old\n", "utf8")
    const error = fsError("EROFS")
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation(() => { throw error })
    const started = Date.now()

    expect(() => atomicWriteText(file, "new\n")).toThrow(error)

    expect(Date.now() - started).toBe(0)
    expect(renameSpy).toHaveBeenCalledTimes(1)
    expect(readFileSync(file, "utf8")).toBe("old\n")
    expectNoTempFiles()
  })

  it("非 Windows 平台不重试 EPERM", () => {
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: "linux" })
    const file = path.join(dir, "config.json")
    writeFileSync(file, "old\n", "utf8")
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation(() => { throw fsError("EPERM") })

    expect(() => atomicWriteText(file, "new\n")).toThrow("synthetic EPERM")

    expect(renameSpy).toHaveBeenCalledTimes(1)
    expect(readFileSync(file, "utf8")).toBe("old\n")
    expectNoTempFiles()
  })

  it("atomicWriteJson 保持原有 JSON 写入接口", () => {
    const file = path.join(dir, "nested", "config.json")

    atomicWriteJson(file, { ok: true })

    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ok: true })
    expect(readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })
})

describe("atomicWriteBuffer", () => {
  it("按字节原样写入，并与文本写入共用同一套临时文件与 Windows 重试", () => {
    const file = path.join(dir, "image.bin")
    const data = Buffer.from([0x00, 0xff, 0x41, 0x0a, 0x89])
    const writeSpy = vi.spyOn(fs, "writeFileSync")
    let attempts = 0
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (attempts++ < 2) throw fsError("EBUSY")
      originalRename(from, to)
    })

    atomicWriteBuffer(file, data)

    expect(readFileSync(file)).toEqual(data)
    expect(renameSpy).toHaveBeenCalledTimes(3)
    const tmp = String(renameSpy.mock.calls[0]![0])
    expect(path.basename(tmp)).toMatch(/^image\.bin\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/)
    expect(renameSpy.mock.calls.every(([source]) => source === tmp)).toBe(true)
    expect(writeSpy).toHaveBeenCalledWith(tmp, data, { flag: "wx" })
    expectNoTempFiles()
  })

  it("替换失败时抛出，目标文件保持原样且无临时文件残留", () => {
    const file = path.join(dir, "image.bin")
    const original = Buffer.from([0x01, 0x02])
    writeFileSync(file, original)
    const error = fsError("EROFS")
    vi.spyOn(fs, "renameSync").mockImplementation(() => { throw error })

    expect(() => atomicWriteBuffer(file, Buffer.from("replacement"))).toThrow(error)

    expect(readFileSync(file)).toEqual(original)
    expectNoTempFiles()
  })
})
