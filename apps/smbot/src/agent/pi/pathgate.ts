/**
 * 工具层路径门（说明书 §4.2/§4.3）：在工具实现里对每个带路径参数做机械校验，
 * 不依赖「当前工作目录」的自觉，也不依赖模型拒绝恶意输入：
 *
 * - 拒绝任何 `..` 路径段（无论是否最终仍落在允许根内）；
 * - 拒绝 UNC 路径（`\\server\share` / `//server/...`）与盘符以外的冒号（含 NTFS 备用数据流 `file:stream`）；
 * - 相对路径按会话 cwd 解析，绝对路径直接校验：解析结果必须落在允许根内；
 * - 符号链接：解析「最深已存在祖先」的真实路径（realpath）后再校验，链接逃逸即拒绝；
 * - 红线路径（eabot_config、密钥、token、PROTECTED_FILES、现网 data 运行时文件等）一律拒绝，即使在允许根内；
 * - 写入路径额外拒绝 `.pi` 段（防止在工作区里种项目级 pi-permissions 覆盖）。
 *
 * 该门在平台侧逐会话构造（内存内），是权威闸；扩展层共享策略文件只是超集兜底。
 */
import { realpathSync, statSync } from "node:fs"
import path from "node:path"

export interface PathGateDecision {
  ok: boolean
  reason?: string
  /** 校验通过时为词法解析后的绝对路径。 */
  resolved?: string
}

export interface PathGateOptions {
  /** 会话工作目录；相对路径按它解析。 */
  cwd: string
  /** 允许根（绝对路径）。空数组 = 拒绝一切路径。 */
  roots: readonly string[]
  /** 红线路径（文件或目录，绝对路径）：命中即拒绝（目录按前缀匹配）。 */
  redLines?: readonly string[]
  /**
   * 只读单文件白名单（绝对路径，精确文件）：读门上命中红线的「完全相等」目标若在此列表中则豁免
   * （例如已发布的 data/FAQ.md：只读开放，但写门不传此列表，仍不可写）。
   */
  readOnly?: readonly string[]
  /** 写模式：额外拒绝 `.pi` 段。 */
  write?: boolean
  /** 测试注入。 */
  realpath?: (p: string) => string
  stat?: (p: string) => void
  platform?: string
}

const isWin = (p: string | undefined): boolean => (p ?? process.platform) === "win32"

/** 与扩展 normalizePathResourceForPermission 对齐的规范键：绝对化、win32 小写、正斜杠、去尾分隔符。 */
export function pathGateKey(p: string, platform?: string): string {
  let x = path.normalize(path.resolve(p))
  if (isWin(platform)) x = x.toLowerCase()
  return x.replaceAll("\\", "/").replace(/\/+$/u, "")
}

export function isPathWithinKey(childKey: string, rootKey: string): boolean {
  if (!childKey || !rootKey) return false
  return childKey === rootKey || childKey.startsWith(rootKey + "/")
}

/** 沿目录树向上找最深已存在节点；不存在（如整条路径都缺失且父级不可用）返回 null。 */
function deepestExisting(p: string, stat: (p: string) => void): string | null {
  let cur = path.resolve(p)
  for (let i = 0; i < 64; i += 1) {
    try {
      stat(cur)
      return cur
    } catch {
      const up = path.dirname(cur)
      if (up === cur) return null
      cur = up
    }
  }
  return null
}

/**
 * 解析真实路径：对目标本身（若存在）或其最深已存在祖先做 realpath，再拼回尚不存在的尾部。
 * 这样任何一层符号链接（包括指向允许根外的链接）都会被展开后再校验。
 */
export function resolveRealPath(p: string, opts: { realpath?: (x: string) => string; stat?: (x: string) => void }): string | null {
  const abs = path.resolve(p)
  const base = deepestExisting(abs, opts.stat ?? statSync)
  if (base == null) return null
  let real: string
  try {
    real = (opts.realpath ?? realpathSync)(base)
  } catch {
    return null
  }
  if (path.resolve(real) === abs || base === abs) return real
  const tail = abs.slice(base.length).replaceAll("\\", "/").split("/").filter(Boolean)
  return path.join(real, ...tail)
}

/** 提取工具参数里的路径字段（read/write/edit/ls/grep/find 及带 path/file_path 的自定义工具）。 */
export function toolPathFromParams(params: unknown): string | null {
  const o = (params && typeof params === "object" ? params : {}) as Record<string, unknown>
  for (const k of ["path", "file_path", "filePath", "target_file", "notebook_path"]) {
    const v = o[k]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return null
}

/** 机械路径校验：见文件头注释。纯函数，可单测。 */
export function checkPathAllowed(rawPath: unknown, opts: PathGateOptions): PathGateDecision {
  const raw = String(rawPath ?? "").trim().replace(/^["']|["']$/gu, "")
  if (!raw) return { ok: false, reason: "路径为空" }
  if (/^[\\/]{2}/u.test(raw)) return { ok: false, reason: "UNC 路径被拒绝" }
  if (raw.startsWith("~")) return { ok: false, reason: "家目录(~)路径被拒绝" }
  const colon = raw.indexOf(":")
  if (colon >= 0 && !/^[A-Za-z]:[\\/]/u.test(raw)) {
    return { ok: false, reason: "路径含非法冒号（仅允许盘符；拒绝 NTFS 流等）" }
  }
  const segments = raw.split(/[\\/]+/u).filter((s) => s.length > 0)
  if (segments.some((s) => s === "..")) return { ok: false, reason: "包含 .. 路径段" }
  if (opts.write && segments.some((s) => s.toLowerCase() === ".pi")) {
    return { ok: false, reason: "拒绝写入 .pi 目录（防止种项目级权限覆盖）" }
  }
  if (opts.roots.length === 0) return { ok: false, reason: "该会话没有任何允许根" }
  const abs = path.isAbsolute(raw) ? raw : path.resolve(opts.cwd, raw)
  const platform = opts.platform
  const lexicalKey = pathGateKey(abs, platform)
  const realAbs = resolveRealPath(abs, { realpath: opts.realpath, stat: opts.stat })
  if (realAbs == null) return { ok: false, reason: "无法解析路径真实位置" }
  const realKey = pathGateKey(realAbs, platform)
  const inRoot = opts.roots.some((r) => {
    const realRoot = resolveRealPath(r, { realpath: opts.realpath, stat: opts.stat })
    const realRootKey = pathGateKey(realRoot ?? r, platform)
    // 唯一权威判定：真实路径（realpath 解析，含符号链接与 Windows 8.3 短名归一）落在允许根内。
    // .. 已被硬拒绝；词法绕道（链接逃逸）会被真实路径解析暴露。
    return isPathWithinKey(realKey, realRootKey)
  })
  if (!inRoot) {
    return { ok: false, reason: `路径超出允许范围（含符号链接解析后校验）: ${raw}` }
  }
  if (!opts.write) {
    const exempt = (opts.readOnly ?? []).some((f) => {
      const key = pathGateKey(f, platform)
      const fReal = resolveRealPath(f, { realpath: opts.realpath, stat: opts.stat })
      const fRealKey = fReal ? pathGateKey(fReal, platform) : ""
      const eq = (a: string, b: string) => Boolean(a && b) && a === b
      return eq(lexicalKey, key) || eq(realKey, key) || eq(lexicalKey, fRealKey) || eq(realKey, fRealKey)
    })
    if (exempt) return { ok: true, resolved: abs }
  }
  for (const red of opts.redLines ?? []) {
    const redKey = pathGateKey(red, platform)
    const redReal = resolveRealPath(red, { realpath: opts.realpath, stat: opts.stat })
    const redRealKey = redReal ? pathGateKey(redReal, platform) : ""
    const hit = isPathWithinKey(lexicalKey, redKey) || isPathWithinKey(realKey, redKey)
      || (Boolean(redRealKey) && (isPathWithinKey(lexicalKey, redRealKey) || isPathWithinKey(realKey, redRealKey)))
    if (hit) {
      return { ok: false, reason: "红线路径（密钥/配置/受保护文件）被拒绝" }
    }
  }
  return { ok: true, resolved: abs }
}

/** 预解析允许根与红线，返回逐调用校验函数（会话级构造一次）。 */
export function makePathGate(opts: PathGateOptions): (rawPath: unknown) => PathGateDecision {
  return (rawPath: unknown) => checkPathAllowed(rawPath, opts)
}
