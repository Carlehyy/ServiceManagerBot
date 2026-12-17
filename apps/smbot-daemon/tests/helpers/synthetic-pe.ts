/**
 * 测试用的最小合法 PE 头：升级包只要是个「看起来像 exe」的文件，
 * GUI 副本生成（`createGuiCopy`）要读它的机器位数与子系统位。
 */
export const PE32_PLUS = 0x20b
export const SUBSYSTEM_CUI = 3
export const SUBSYSTEM_GUI = 2

export function syntheticPe(fill: number, subsystem = SUBSYSTEM_CUI): Buffer {
  const bytes = Buffer.alloc(0x200, fill)
  bytes.writeUInt16LE(0x5a4d, 0)
  bytes.writeUInt32LE(0x80, 0x3c)
  bytes.writeUInt32LE(0x0000_4550, 0x80)
  bytes.writeUInt16LE(0xf0, 0x80 + 4 + 16)
  bytes.writeUInt16LE(PE32_PLUS, 0x80 + 24)
  bytes.writeUInt16LE(subsystem, 0x80 + 24 + 68)
  return bytes
}
