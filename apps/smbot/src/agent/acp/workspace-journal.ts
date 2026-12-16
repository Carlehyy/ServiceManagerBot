/**
 * 工作区与 WeLink 凭据密文的两文件事务。
 *
 * 同一次保存里“助手配置”和“凭据密文”必须同成同败：先把两份新内容写入暂存文件，再写事务日志（含两份旧内容），
 * 然后依次替换正式文件；任何一步失败都在返回前把已替换的文件恢复成旧字节并删除日志。
 * 只有恢复本身也失败（进程被杀、磁盘故障）才会留下日志，下一次读写工作区时按日志自动收尾。
 * 日志里只有配置与密文，不含明文凭据；文件权限按敏感文件处理（0600）。
 *
 * 安全边界：能进事务的只有配置目录下清单内的正式文件，暂存文件只认“正式文件路径 + .UUID.tmp”。
 * 日志被伪造或被改动时按损坏处理，不写也不删任何文件；收尾前先核对全部条目，有一项被第三方改过就一个字节都不动。
 */
import { createHash, randomUUID } from "node:crypto"
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"

export const JOURNAL_FILE = "acp-workspace.journal.json"

/**
 * 允许进入事务的正式文件：只能是配置目录的直接子文件，且名字在这份清单里——
 * 助手配置、WeLink 凭据密文，以及迁移时要删除的旧机主登记。
 * 文件名与 workspace.ts / secrets.ts / registry.ts 的常量一致；这里写字面量是为了避免与 workspace.ts 循环依赖。
 */
const COMMITTABLE_FILES: ReadonlySet<string> = new Set(["acp-workspace.json", "acp-secrets.json", "acp-agents.json"])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

interface JournalFile {
  path: string
  staging: string | null
  /** 事务前的完整字节（base64）；null 表示此前不存在。 */
  before: string | null
  /** 事务后的完整字节（base64）；null 表示删除。 */
  after: string | null
}
interface Journal { version: 1; id: string; files: JournalFile[] }

/** path 为正式文件绝对路径；next 为新内容，null 表示删除。 */
export interface CommitTarget { path: string; next: Buffer | null }
export type CommitResult = { ok: true } | { ok: false; status: 500 | 503; error: "acp_workspace_write_failed" | "acp_journal_recovery_failed" | "acp_workspace_commit_pending"; partial: boolean }
export type RecoveryResult = { ok: true; action: "none" | "completed" | "rolled-back" } | { ok: false; error: string }

const JOURNAL_MAX_BYTES = 2 * 1024 * 1024

export function journalPath(configDir: string): string {
  return path.join(configDir, JOURNAL_FILE)
}

/** 路径比较：Windows 不分大小写。 */
function canonical(file: string): string {
  const resolved = path.resolve(file)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

/** 正式文件只认配置目录的直接子文件、且在清单内的名字；其它路径一律返回 null。 */
function committablePath(configDir: string, file: unknown): string | null {
  if (typeof file !== "string" || file === "" || file.includes("\0") || !path.isAbsolute(file)) return null
  const resolved = path.resolve(file)
  if (canonical(path.dirname(resolved)) !== canonical(configDir)) return null
  return COMMITTABLE_FILES.has(path.basename(resolved)) ? resolved : null
}

/** 暂存文件只认“正式文件路径 + .UUID.tmp”：与正式文件同目录，由本模块的命名规则生成。 */
function validStaging(target: string, staging: string | null): boolean {
  if (staging === null) return true
  return staging.startsWith(`${target}.`) && staging.endsWith(".tmp") && UUID.test(staging.slice(target.length + 1, -4))
}

function same(left: Buffer | null, right: Buffer | null): boolean {
  return left === null || right === null ? left === right : left.equals(right)
}

function readOrNull(file: string): Buffer | null {
  try {
    return readFileSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    throw error
  }
}

function encode(bytes: Buffer | null): string | null {
  return bytes === null ? null : bytes.toString("base64")
}

function decode(text: string | null): Buffer | null {
  return text === null ? null : Buffer.from(text, "base64")
}

function writeDurable(file: string, bytes: Buffer): void {
  writeFileSync(file, bytes, { mode: 0o600, flag: "wx" })
  const fd = openSync(file, "r+")
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

/** 原子替换：先写同目录暂存文件再 rename；bytes 为 null 表示删除（不递归，只用于已经核对过的正式文件）。 */
function replaceFile(file: string, bytes: Buffer | null): void {
  if (bytes === null) {
    rmSync(file, { force: true })
    return
  }
  const staging = `${file}.${randomUUID()}.tmp`
  try {
    writeDurable(staging, bytes)
    renameSync(staging, file)
  } finally {
    rmSync(staging, { force: true })
  }
}

/** 严格解析日志：路径必须是清单内的正式文件，暂存文件必须是约定的命名；否则整份按损坏处理。 */
function parseJournal(configDir: string, value: unknown): Journal {
  const raw = value as { version?: unknown; id?: unknown; files?: unknown } | null
  if (!raw || typeof raw !== "object" || raw.version !== 1 || typeof raw.id !== "string" || !Array.isArray(raw.files) || raw.files.length === 0 || raw.files.length > 4) {
    throw new Error("invalid journal")
  }
  const seen = new Set<string>()
  const files = raw.files.map((item): JournalFile => {
    const entry = item as Record<string, unknown> | null
    if (!entry || typeof entry !== "object" || Object.keys(entry).some(k => !["path", "staging", "before", "after"].includes(k))) throw new Error("invalid journal")
    const text = (v: unknown): string | null => (v === null ? null : typeof v === "string" ? v : (() => { throw new Error("invalid journal") })())
    const { path: target, staging, before, after } = entry
    if (typeof target !== "string" || !path.isAbsolute(target) || (before === null && after === null)) throw new Error("invalid journal")
    const file = committablePath(configDir, target)
    const staged = text(staging)
    if (file === null || !validStaging(target, staged) || seen.has(canonical(file))) throw new Error("invalid journal")
    seen.add(canonical(file))
    return { path: target, staging: staged, before: text(before), after: text(after) }
  })
  return { version: 1, id: raw.id, files }
}

/** 清理暂存文件与日志本身：路径都来自解析时核对过的日志条目。 */
function finish(configDir: string, journal: Journal): void {
  for (const file of journal.files) if (file.staging !== null) rmSync(file.staging, { force: true })
  rmSync(journalPath(configDir), { force: true })
}

/**
 * 收尾上次没有完成的保存：两个文件都已是新内容 → 只清理；否则恢复成事务之前的字节。
 * 先只读地核对每一项：路径或暂存文件不合规、现有内容既不是旧值也不是新值时，一个字节都不动，返回失败让调用方按无效配置处理。
 */
export function recoverWorkspaceCommit(configDir: string): RecoveryResult {
  const file = journalPath(configDir)
  if (!existsSync(file)) return { ok: true, action: "none" }
  let journal: Journal
  try {
    const raw = readFileSync(file)
    if (raw.length > JOURNAL_MAX_BYTES) throw new Error("invalid journal")
    journal = parseJournal(configDir, JSON.parse(raw.toString("utf8")))
  } catch {
    return { ok: false, error: "acp_journal_invalid" }
  }
  try {
    // 第一步只读：逐项核对现有内容是“事务前”还是“事务后”。有任何一项对不上就在这里返回，前面的条目不会被先改掉。
    const current = journal.files.map((entry) => readOrNull(entry.path))
    const replaced = journal.files.map((entry, index): boolean => {
      const bytes = current[index] ?? null
      if (same(bytes, decode(entry.after))) return true
      if (same(bytes, decode(entry.before))) return false
      throw new Error("conflict")
    })
    let changed = false
    if (!replaced.every(Boolean)) {
      for (const [index, entry] of journal.files.entries()) {
        if (!replaced[index]) continue
        // 动手前再读一次：核对之后又被别人改过的文件不覆盖。
        if (!same(readOrNull(entry.path), current[index] ?? null)) throw new Error("conflict")
        replaceFile(entry.path, decode(entry.before))
        changed = true
      }
    }
    finish(configDir, journal)
    if (changed) return { ok: true, action: "rolled-back" }
    return { ok: true, action: replaced.every(Boolean) ? "completed" : "none" }
  } catch {
    return { ok: false, error: "acp_journal_recovery_failed" }
  }
}

/**
 * 同步提交若干文件。只有配置目录下清单内的正式文件可以进入事务，其它路径一律拒绝且不产生任何改动。
 * 未变化的目标自动跳过；提交失败时同步恢复旧字节，partial=true 只在恢复失败时出现，此时日志保留，等待下一次读写前收尾。
 * beforeStep 供故障注入测试在替换某一步之前制造失败，生产调用不传。
 */
export function commitWorkspaceFiles(configDir: string, targets: readonly CommitTarget[], beforeStep?: (index: number) => void): CommitResult {
  const plan: CommitTarget[] = []
  const seen = new Set<string>()
  for (const target of targets) {
    const file = committablePath(configDir, target?.path)
    if (file === null || seen.has(canonical(file)) || (target.next !== null && !Buffer.isBuffer(target.next))) {
      return { ok: false, status: 500, error: "acp_workspace_write_failed", partial: false }
    }
    seen.add(canonical(file))
    plan.push({ path: file, next: target.next })
  }
  if (!recoverWorkspaceCommit(configDir).ok) return { ok: false, status: 500, error: "acp_journal_recovery_failed", partial: true }
  try {
    mkdirSync(configDir, { recursive: true })
    const files: JournalFile[] = []
    for (const target of plan) {
      const before = readOrNull(target.path)
      if (!same(before, target.next)) files.push({ path: target.path, staging: null, before: encode(before), after: encode(target.next) })
    }
    if (files.length === 0) return { ok: true }
    const journal: Journal = { version: 1, id: randomUUID(), files }
    try {
      for (const entry of files) {
        if (entry.after === null) continue
        entry.staging = `${entry.path}.${randomUUID()}.tmp`
        writeDurable(entry.staging, decode(entry.after)!)
      }
      replaceFile(journalPath(configDir), Buffer.from(`${JSON.stringify(journal)}\n`, "utf8"))
    } catch {
      for (const entry of files) if (entry.staging !== null) rmSync(entry.staging, { force: true })
      return { ok: false, status: 503, error: "acp_workspace_write_failed", partial: false }
    }
    let applied = 0
    try {
      for (const [index, entry] of files.entries()) {
        beforeStep?.(index)
        if (entry.after === null) rmSync(entry.path, { force: true })
        else renameSync(entry.staging!, entry.path)
        applied = index + 1
      }
    } catch {
      // 只恢复已经替换过的文件；失败的那一个还没动过，保持原样。
      let restored = true
      for (const entry of files.slice(0, applied)) {
        try {
          replaceFile(entry.path, decode(entry.before))
        } catch {
          restored = false
        }
      }
      if (!restored) return { ok: false, status: 500, error: "acp_workspace_commit_pending", partial: true }
      for (const entry of files) if (entry.staging !== null) rmSync(entry.staging, { force: true })
      rmSync(journalPath(configDir), { force: true })
      return { ok: false, status: 503, error: "acp_workspace_write_failed", partial: false }
    }
    finish(configDir, journal)
    return { ok: true }
  } catch {
    return { ok: false, status: 503, error: "acp_workspace_write_failed", partial: false }
  }
}

/** 供测试与诊断核对内容摘要；不返回任何字节。 */
export function contentDigest(bytes: Buffer | null): string | null {
  return bytes === null ? null : createHash("sha256").update(bytes).digest("hex")
}
