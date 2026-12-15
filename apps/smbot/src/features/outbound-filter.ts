/**
 * 出站兜底过滤：LLM 生成的回复里，不得出现内部绝对路径、工具权限/策略拒绝的细节。
 * 提示词是软约束，这里是硬兜底。尽量只拦「读取被拒/路径外泄」这类措辞，避免误伤业务答案：
 * - 路径：Windows 盘符绝对路径一律抹掉；配置里已知的内部根目录（任意斜杠风格）一律抹掉；
 *   不泛化拦 Unix 绝对路径（接口路由 /api/v1/... 在业务答疑里很常见）。
 * - 措辞：按句整句删除；代码块（```）内只处理路径，不删句。
 */

export const LEAK_FALLBACK = "这个问题我暂时没找到确切答案。可以补充相关信息，或换个说法再问一次。"
export const PATH_PLACEHOLDER = "（内部路径已隐藏）"

const LEAK_SENTENCE_RES: RegExp[] = [
  /读取被?(权限|安全)?策略(拒绝|拦截|阻止|禁止)/,
  /被(权限|安全)?策略(拒绝|拦截|阻止|禁止)/,
  /(权限|安全)策略[^。！？!?\n]{0,12}(拒绝|拦截|阻止|不允许|禁止)/,
  /超出(了)?(当前)?工作目录/,
  /工作目录(之外|以外|外)/,
  /(FAQ|知识库)[^。！？!?\n]{0,24}(无法|不能|未能|没法|不可)(读取|访问|打开)/,
  /(无法|不能|未能|没法|不可)(读取|访问|打开)[^。！？!?\n]{0,12}(FAQ|知识库)/,
  /outside (of )?(the )?(current )?(working|worktree)( directory)?/i,
  /not permitted to run tool/i,
  /external[_ ]directory/i,
  /permission[- ]system/i,
  /policy[_ ]denied/i,
  /denied by (the )?(policy|permission)/i,
]

/** 路径尾部在这些字符处结束（空白、引号、括号、中文标点）。 */
const PATH_TAIL = "[^\\s\"'`<>|*?，。；、）)\\]】]*"
const WIN_ABS_PATH = new RegExp("(?<![A-Za-z0-9])[A-Za-z]:[\\\\/]" + PATH_TAIL, "g")

export interface SanitizeOptions {
  /** 已知内部根目录（baseDir / source_repo 等），任意斜杠风格与大小写都会被抹掉。 */
  roots?: Array<string | undefined | null>
  fallback?: string
}

export interface SanitizeResult { text: string; changed: boolean }

const ROOT_REGEX_CACHE_LIMIT = 64
const ROOT_REGEX_CACHE = new Map<string, RegExp>()

function rootRegex(root: string): RegExp {
  const cached = ROOT_REGEX_CACHE.get(root)
  if (cached) {
    cached.lastIndex = 0
    return cached
  }
  const flex = root
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((seg) => seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\\\/]+")
  const regex = new RegExp(flex + "(?:[\\\\/]" + PATH_TAIL + ")?", "gi")
  if (ROOT_REGEX_CACHE.size >= ROOT_REGEX_CACHE_LIMIT) {
    const oldest = ROOT_REGEX_CACHE.keys().next().value
    if (oldest !== undefined) ROOT_REGEX_CACHE.delete(oldest)
  }
  ROOT_REGEX_CACHE.set(root, regex)
  return regex
}

function redactPaths(line: string, roots: RegExp[]): string {
  let out = line
  for (const re of roots) out = out.replace(re, PATH_PLACEHOLDER)
  return out.replace(WIN_ABS_PATH, PATH_PLACEHOLDER)
}

export function sanitizeOutbound(text: string, opts: SanitizeOptions = {}): SanitizeResult {
  const original = String(text ?? "")
  if (!original) return { text: original, changed: false }
  const roots = (opts.roots ?? [])
    .map((r) => String(r ?? "").trim())
    .filter((r) => r.length >= 4)
    .map(rootRegex)
  const out: string[] = []
  let inFence = false
  for (const line of original.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      out.push(redactPaths(line, roots))
      continue
    }
    let cur = redactPaths(line, roots)
    if (!inFence && cur.trim() && LEAK_SENTENCE_RES.some((re) => re.test(cur))) {
      cur = cur.split(/(?<=[。！？!?；;])/).filter((s) => !LEAK_SENTENCE_RES.some((re) => re.test(s))).join("")
      if (!cur.trim()) continue // 整行都是泄露内容：丢弃，不留空行
    }
    out.push(cur)
  }
  let result = out.join("\n").replace(/\n{3,}/g, "\n\n").trim()
  const changed = result !== original.trim()
  if (changed && result.replace(/[\s*_#>\-—–:：|]/g, "").length < 2) result = opts.fallback ?? LEAK_FALLBACK
  return { text: changed ? result : original, changed }
}

/** 只对 LLM 生成的自由文本回复做过滤；命令模板、管理员配置回显等不过滤。 */
export const FILTERED_INTENTS: ReadonlySet<string> = new Set(["qa", "chitchat", "codehub", "onebox", "wiki"])