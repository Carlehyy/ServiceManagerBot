/**
 * GUI 副本：用合成的最小 PE 映像覆盖全部结构校验，不复制真实的 node.exe（体积大、且会被改坏）。
 * 正向用例同时校验 PE32 与 PE32+ 两种可选头 magic。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createGuiCopy, GuiCopyError, isGuiSubsystem, patchSubsystemToGui, readSubsystem } from "../src/gui.js"

const PE32 = 0x10b
const PE32_PLUS = 0x20b
const SUBSYSTEM_CUI = 3
const SUBSYSTEM_GUI = 2
const LFANEW = 0x80
const roots: string[] = []

/** 最小可校验 PE：DOS 头 + PE 签名 + COFF 头 + 可选头（只要 Subsystem 字段有效）。 */
function syntheticPe(subsystem = SUBSYSTEM_CUI, magic = PE32_PLUS): Buffer {
  const bytes = Buffer.alloc(0x200)
  bytes.writeUInt16LE(0x5a4d, 0)
  bytes.writeUInt32LE(LFANEW, 0x3c)
  bytes.writeUInt32LE(0x0000_4550, LFANEW)
  bytes.writeUInt16LE(0xf0, LFANEW + 4 + 16)
  const optionalStart = LFANEW + 4 + 20
  bytes.writeUInt16LE(magic, optionalStart)
  bytes.writeUInt16LE(subsystem, optionalStart + 68)
  return bytes
}

function tempDir(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "smbot-daemon-gui-"))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("patchSubsystemToGui", () => {
  it("PE32+ 从 3 改成 2", () => {
    const bytes = syntheticPe(SUBSYSTEM_CUI, PE32_PLUS)
    expect(readSubsystem(bytes)).toBe(SUBSYSTEM_CUI)
    patchSubsystemToGui(bytes)
    expect(readSubsystem(bytes)).toBe(SUBSYSTEM_GUI)
    expect(isGuiSubsystem(bytes)).toBe(true)
  })

  it("PE32 同样支持", () => {
    const bytes = syntheticPe(SUBSYSTEM_CUI, PE32)
    patchSubsystemToGui(bytes)
    expect(readSubsystem(bytes)).toBe(SUBSYSTEM_GUI)
  })

  it("已经是 GUI 子系统时拒绝改写", () => {
    expect(() => patchSubsystemToGui(syntheticPe(SUBSYSTEM_GUI))).toThrow(GuiCopyError)
    expect(() => patchSubsystemToGui(syntheticPe(SUBSYSTEM_GUI))).toThrow(/不是控制台程序/)
  })

  it("文件过小、缺 MZ、缺 PE 签名、magic 不受支持都报错", () => {
    expect(() => patchSubsystemToGui(Buffer.alloc(4))).toThrow(/太小/)
    const noMz = syntheticPe()
    noMz.writeUInt16LE(0, 0)
    expect(() => patchSubsystemToGui(noMz)).toThrow(/MZ/)
    const noPe = syntheticPe()
    noPe.writeUInt32LE(0, LFANEW)
    expect(() => patchSubsystemToGui(noPe)).toThrow(/PE/)
    expect(() => patchSubsystemToGui(syntheticPe(SUBSYSTEM_CUI, 0x107))).toThrow(/magic/)
  })

  it("可选头长度异常时报错", () => {
    const bytes = syntheticPe()
    bytes.writeUInt16LE(0x10, LFANEW + 4 + 16)
    expect(() => patchSubsystemToGui(bytes)).toThrow(/可选头长度/)
  })
})

describe("createGuiCopy", () => {
  it("写出独立的 GUI 副本，源文件不变", () => {
    const dir = tempDir()
    const source = path.join(dir, "smbot-daemon.exe")
    const target = path.join(dir, "smbot-daemon-run.exe")
    const original = syntheticPe()
    writeFileSync(source, original)
    const size = createGuiCopy(source, target)
    expect(size).toBe(original.length)
    expect(readSubsystem(readFileSync(target))).toBe(SUBSYSTEM_GUI)
    expect(readSubsystem(readFileSync(source))).toBe(SUBSYSTEM_CUI)
  })
})
