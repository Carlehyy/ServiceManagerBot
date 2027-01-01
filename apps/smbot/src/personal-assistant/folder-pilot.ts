import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"
import { lstatSync, readFileSync, realpathSync, unlinkSync } from "node:fs"
import { dirname, join, relative, isAbsolute, resolve, sep } from "node:path"
import { z } from "zod"
import { readMemberIdentities, type AuthService } from "../admin/auth.js"
import { atomicWriteText } from "../config/atomic-write.js"
import { log } from "../logger.js"
import { CONFIG_DIR_NAME, type DataMode } from "../paths.js"
import { folderRoot } from "./folder-api.js"
import { digest, directory, identity } from "./folder-store-fs.js"
import { winFiles } from "./folder-store-win.js"
import { assistantAccess, type AssistantAccess } from "./routing.js"

const member = z.strictObject({ id: z.int().positive(), owner: z.string().regex(/^[a-f0-9]{64}$/) })
const schema = z.strictObject({
  version: z.literal(1), id: z.uuid(), mode: z.enum(["shared", "isolated"]),
  root: z.string().min(1), volumeEntry: z.string().min(1), members: z.tuple([member, member]),
}).refine(({ members: [a, b] }) => a.id !== b.id && a.owner !== b.owner)
export type Pilot = z.infer<typeof schema>

export const pilotFile = (baseDir: string) => join(baseDir, CONFIG_DIR_NAME, "assistant-workspace-pilot.json")

function contains(parent: string, child: string) {
  const rel = relative(parent, child)
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)
}

const defaultRoot = (baseDir: string) => join(realpathSync.native(baseDir), "data", "assistant-workspaces")

export function checkPilotLocation(baseDir: string, root: string) {
  const base = realpathSync.native(baseDir)
  if (root === defaultRoot(base)) return
  if (!folderRoot(root, "shared") || resolve(root) !== root || contains(base, root) || contains(root, base))
    throw Error("请使用运行目录以外的独立本地目录。")
}

function rootIdentity(root: string) {
  return directory(root, () => identity(lstatSync(root, { bigint: true })))
}

export function createPilot(baseDir: string, mode: DataMode, root: string, usernames: string[]): Pilot {
  checkPilotLocation(baseDir, root)
  const accounts = readMemberIdentities(join(baseDir, CONFIG_DIR_NAME))
  const members = usernames.map(username => {
    const account = accounts.find(u => u.username === username)
    if (!account) throw Error("请核对两个已启用并完成首次改密的普通成员登录名。")
    return { id: account.id, owner: digest(account.owner) }
  })
  return schema.parse({ version: 1, id: randomUUID(), mode, root, volumeEntry: rootIdentity(root), members })
}

function readDocument<T>(file: string, format: z.ZodType<T>): T | undefined {
  const st = lstatSync(file, { throwIfNoEntry: false })
  if (!st) return
  if (!st.isFile() || st.nlink !== 1 || st.size > 16384) throw Error("个人目录配置异常")
  return format.parse(JSON.parse(readFileSync(file, "utf8")))
}

export function readPilot(baseDir: string, disabled = false): Pilot | undefined {
  return readDocument(pilotFile(baseDir) + (disabled ? ".disabled" : ""), schema)
}

// Scope records contain no account list. Persist the physical root and mode directory
// independently of the process receipt so a restart cannot silently adopt a replacement.
const scopeSchema = z.strictObject({
  id: z.uuid(), mode: z.enum(["shared", "isolated"]), root: z.string().min(1), volumeEntry: z.string().min(1),
})
export type WorkspaceScope = z.infer<typeof scopeSchema>
const binding = z.strictObject({
  scope: scopeSchema, modeEntry: z.string().min(1), indexEntry: z.string().min(1).optional(),
})
type Binding = z.infer<typeof binding>
// The SQLite file is created lazily. Its additional identity check does not
// change the service's startup receipt.
const fingerprint = ({ scope, modeEntry }: Binding) => digest(JSON.stringify([scope, modeEntry]))
function indexIdentity(scope: WorkspaceScope) {
  const st = lstatSync(join(scope.root, scope.mode, "index.sqlite"), { bigint: true, throwIfNoEntry: false })
  if (!st) return
  if (!st.isFile() || st.nlink !== 1n) throw Error("个人目录索引异常")
  return identity(st)
}
const scopeFile = (base: string, mode: DataMode) => join(base, CONFIG_DIR_NAME, "assistant-workspace." + mode + ".json")
const runtime = z.strictObject({
  liveCheck: z.literal(2), mode: scopeSchema.shape.mode,
  run: z.uuid(), pid: z.int().positive(), port: z.int().min(1).max(65535),
  recordedAt: z.int().positive(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
})

// Only run the shipped ACL helper, with the service identity. Never loosen an existing ACL.
export function prepareWorkspaceRoot(root: string, create: boolean) {
  winFiles()?.checkVolume(root)
  if (process.platform === "win32") {
    const program = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    const repo = new URL(import.meta.url.endsWith(".ts") ? "../../../../" : "../../../", import.meta.url)
    const script = fileURLToPath(new URL("scripts/assistant-pilot-volume.ps1", repo))
    const result = spawnSync(program, ["-NoProfile", "-NonInteractive", "-File", script, "-Path", root,
      ...(create ? ["-Create"] : [])], { windowsHide: true, timeout: 60000, stdio: "ignore" })
    if (result.status !== 0) throw Error("无法核实个人目录权限")
  }
  directory(root, () => {}, create && process.platform !== "win32")
}

function matches({ scope, modeEntry, indexEntry }: Binding) {
  return rootIdentity(scope.root) === scope.volumeEntry && rootIdentity(join(scope.root, scope.mode)) === modeEntry &&
    (!indexEntry || indexIdentity(scope) === indexEntry)
}

function storage(baseDir: string, mode: DataMode, env: NodeJS.Dict<string>) {
  const legacy = readPilot(baseDir)
  const archive = readPilot(baseDir, true)
  const custom = env.SMBOT_ASSISTANT_WORKSPACE_ROOT
  if (legacy && (custom || archive || mode !== legacy.mode)) throw Error()
  // An archived trial stays sealed. Never attach its directory using a different switch.
  const root = legacy?.root ?? (custom || defaultRoot(baseDir))
  checkPilotLocation(baseDir, root)
  if (archive) {
    checkPilotLocation(baseDir, archive.root)
    if (contains(archive.root, root) || contains(root, archive.root)) throw Error()
  }
  const file = scopeFile(baseDir, mode)
  const saved = readDocument(file, binding)
  if (saved && (saved.scope.mode !== mode || saved.scope.root !== root || (legacy && saved.scope.id !== legacy.id)))
    throw Error()
  const create = !saved && !legacy
  if (create && root === defaultRoot(baseDir)) directory(dirname(root), () => {}, true)
  prepareWorkspaceRoot(root, create)
  const volumeEntry = rootIdentity(root)
  if (legacy && legacy.volumeEntry !== volumeEntry) throw Error()
  const dir = join(root, mode)
  if (saved) {
    if (!matches(saved)) throw Error()
    return { saved, legacy }
  }
  const scope = { id: legacy?.id ?? randomUUID(), mode, root, volumeEntry }
  const modeEntry = directory(dir, () => identity(lstatSync(dir, { bigint: true })), true)
  const initial = binding.parse({ scope, modeEntry, indexEntry: indexIdentity(scope) })
  atomicWriteText(file, JSON.stringify(initial), 16384, 0o600)
  return { saved: initial, legacy }
}

export function assistantPolicy(baseDir: string, mode: DataMode | undefined, env: NodeJS.Dict<string>, auth: AuthService):
    { access: AssistantAccess | undefined; root: string | undefined } {
  const access = assistantAccess(mode)
  if (!access || !mode) return { access, root: undefined }
  // Resolve accounts at request time. The former rollout list and the two
  // identities on a legacy volume are never a source of runtime privileges.
  access.allows = id => !!auth.workspaceIdentity(id)
  try {
    const { saved, legacy } = storage(baseDir, mode, env)
    access.workspace = {
      id: saved.scope.id, legacy: !!legacy, fingerprint: fingerprint(saved),
      bindIndex() {
        if (saved.indexEntry) return
        const file = scopeFile(baseDir, mode)
        const current = readDocument(file, binding)
        const indexEntry = indexIdentity(saved.scope)
        if (!indexEntry || !current || fingerprint(current) !== fingerprint(saved) || !matches(current)) throw Error()
        atomicWriteText(file, JSON.stringify({ ...saved, indexEntry }), 16384, 0o600)
        saved.indexEntry = indexEntry
      },
      allows(id, owner) {
        try { return !!owner && auth.workspaceIdentity(id) === owner && matches(saved) }
        catch { return false }
      },
    }
    return { access, root: saved.scope.root }
  } catch {
    log("超级助理", "个人目录配置、存储实体或权限核验失败，已关闭文件工具。请核对配置、原卷和备份。")
    return { access, root: undefined }
  }
}

// The local operator also checks the listener PID, process start time and health.
export function recordPilotRuntime(baseDir: string, port: number, access?: AssistantAccess) {
  if (!access?.workspace) return
  const file = pilotFile(baseDir) + ".runtime"
  const run = randomUUID()
  try {
    const receipt = runtime.parse({
      run, port, pid: process.pid, recordedAt: Date.now(), fingerprint: access.workspace.fingerprint,
      mode: access.mode, liveCheck: 2,
    })
    atomicWriteText(file, JSON.stringify(receipt), 1024, 0o600)
    return () => {
      try {
        if (readDocument(file, runtime)?.run === run) unlinkSync(file)
      } catch { log("超级助理", "未能清理本次个人目录启动记录。") }
    }
  } catch {
    log("超级助理", "未能记录个人目录启动状态，无法进行本机自动验证。")
  }
}

export function readWorkspaceRuntime(baseDir: string, port: number) {
  const receipt = readDocument(pilotFile(baseDir) + ".runtime", runtime)
  if (!receipt || receipt.port !== port || receipt.recordedAt > Date.now()) throw Error("未找到对应的个人目录运行记录")
  const saved = readDocument(scopeFile(baseDir, receipt.mode), binding)
  if (!saved || saved.scope.mode !== receipt.mode || receipt.fingerprint !== fingerprint(saved) || !matches(saved))
    throw Error("本次个人目录运行记录与存储不符")
  checkPilotLocation(baseDir, saved.scope.root)
  return { ...receipt, scope: saved.scope }
}
