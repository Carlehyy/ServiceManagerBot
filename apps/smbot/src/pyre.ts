/**
 * Python re 兼容：Python 3 的 \b / \w 默认 Unicode 感知，JS 不是。
 * 直接照搬 "^/日志分析\b" 到 JS 会永远不命中，这里统一转写为 Unicode 版本。
 * 同时把 u 模式下非法的「无意义转义」（如 \: \，）还原为字面量。
 */
const W_BODY = "\\p{L}\\p{N}_"
const W = `[${W_BODY}]`
const BOUNDARY = `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`
const SYNTAX = new Set("^$\\.*+?()[]{}|/".split(""))
const KNOWN = new Set("dDsStnrfvB0123456789pPux".split(""))

export function pyRegex(pattern: string, flags = ""): RegExp {
  let out = ""
  let inClass = false
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!
    if (c === "\\" && i + 1 < pattern.length) {
      const n = pattern[++i]!
      if (n === "w") out += inClass ? W_BODY : W
      else if (n === "W") out += inClass ? "\\P{L}" : `[^${W_BODY}]`
      else if (n === "b") out += inClass ? "\\x08" : BOUNDARY
      else if (n === "-" && inClass) out += "\\-"
      else if (SYNTAX.has(n) || KNOWN.has(n)) out += c + n
      else out += n
      continue
    }
    if (c === "[" && !inClass) inClass = true
    else if (c === "]" && inClass) inClass = false
    out += c
  }
  return new RegExp(out, flags.includes("u") ? flags : flags + "u")
}
