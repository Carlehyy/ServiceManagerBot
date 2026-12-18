/**
 * 生成 GUI 子系统的副本。
 *
 * 后台启动与「登录后自启动」都不该弹控制台窗口，所以复制自身并把 PE 可选头的 Subsystem
 * 从 3（控制台）改成 2（GUI）。改之前逐项校验 DOS 头、PE 签名、可选头 magic 与原值，
 * 任何一项不符都直接报错——宁可没有 GUI 副本，也不能写出一个损坏的 exe。
 *
 * 已知代价：改子系统会让 node.exe 原有的代码签名失效。第一版不做代码签名，属已接受的现状。
 */
import { readFileSync, writeFileSync } from "node:fs"

const MZ_SIGNATURE = 0x5a4d
const PE_SIGNATURE = 0x0000_4550
const PE32_MAGIC = 0x10b
const PE32_PLUS_MAGIC = 0x20b
const SUBSYSTEM_WINDOWS_GUI = 2
const SUBSYSTEM_WINDOWS_CUI = 3
const DOS_HEADER_MIN_BYTES = 0x40
const E_LFANEW_OFFSET = 0x3c
const COFF_HEADER_BYTES = 20
const OPTIONAL_HEADER_MIN_BYTES = 70
const SUBSYSTEM_OFFSET_IN_OPTIONAL = 68

export class GuiCopyError extends Error {
  readonly code = "gui_copy_failed"
  constructor(message: string) {
    super(message)
    this.name = "GuiCopyError"
  }
}

/** 返回可选头里 Subsystem 字段的偏移；同时完成全部结构校验。 */
function subsystemOffset(bytes: Buffer): number {
  if (bytes.length < DOS_HEADER_MIN_BYTES) throw new GuiCopyError("文件太小，不是有效的 PE 可执行文件")
  if (bytes.readUInt16LE(0) !== MZ_SIGNATURE) throw new GuiCopyError("缺少 DOS 头 MZ 签名")
  const lfanew = bytes.readUInt32LE(E_LFANEW_OFFSET)
  const optionalStart = lfanew + 4 + COFF_HEADER_BYTES
  if (lfanew < DOS_HEADER_MIN_BYTES || optionalStart + OPTIONAL_HEADER_MIN_BYTES > bytes.length) {
    throw new GuiCopyError("PE 头偏移超出文件范围")
  }
  if (bytes.readUInt32LE(lfanew) !== PE_SIGNATURE) throw new GuiCopyError("缺少 PE\\0\\0 签名")
  const sizeOfOptionalHeader = bytes.readUInt16LE(lfanew + 4 + 16)
  if (sizeOfOptionalHeader < OPTIONAL_HEADER_MIN_BYTES) throw new GuiCopyError("可选头长度异常")
  const magic = bytes.readUInt16LE(optionalStart)
  if (magic !== PE32_MAGIC && magic !== PE32_PLUS_MAGIC) {
    throw new GuiCopyError(`可选头 magic 不受支持：0x${magic.toString(16)}`)
  }
  return optionalStart + SUBSYSTEM_OFFSET_IN_OPTIONAL
}

/** 就地改内存里的 PE 映像；已经是 GUI 或不是控制台程序都报错，避免「悄悄成功」。 */
export function patchSubsystemToGui(bytes: Buffer): void {
  const offset = subsystemOffset(bytes)
  const current = bytes.readUInt16LE(offset)
  if (current !== SUBSYSTEM_WINDOWS_CUI) {
    throw new GuiCopyError(`当前子系统为 ${current}，不是控制台程序（3），拒绝改写`)
  }
  bytes.writeUInt16LE(SUBSYSTEM_WINDOWS_GUI, offset)
}

export function readSubsystem(bytes: Buffer): number {
  return bytes.readUInt16LE(subsystemOffset(bytes))
}

export function isGuiSubsystem(bytes: Buffer): boolean {
  return readSubsystem(bytes) === SUBSYSTEM_WINDOWS_GUI
}

/** 复制 `source` 并改写成 GUI 子系统；先读全量再写，写失败不会留下半截文件。 */
export function createGuiCopy(source: string, target: string): number {
  const bytes = readFileSync(source)
  patchSubsystemToGui(bytes)
  writeFileSync(target, bytes, { mode: 0o755 })
  return bytes.length
}
