import { randomUUID } from "node:crypto"
import { lstatSync, readFileSync, realpathSync, unlinkSync } from "node:fs"
import { join, relative, isAbsolute, sep } from "node:path"
import { z } from "zod"
import { readMemberIdentities, type AuthService } from "../admin/auth.js"
import { atomicWriteText } from "../config/atomic-write.js"
import { log } from "../logger.js"
import { CONFIG_DIR_NAME, type DataMode } from "../paths.js"
import { folderRoot } from "./folder-api.js"
import { digest, directory, identity } from "./folder-store-fs.js"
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

export function checkPilotLocation(baseDir: string, root: string) {
  const base = realpathSync.native(baseDir)
  if (!folderRoot(root, "shared") || contains(base, root) || contains(root, base))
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
  if (!st.isFile() || st.nlink !== 1 || st.size > 16384) throw Error("试用文件异常")
  return format.parse(JSON.parse(readFileSync(file, "utf8")))
}

export function readPilot(baseDir: string, disabled = false): Pilot | undefined {
  return readDocument(pilotFile(baseDir) + (disabled ? ".disabled" : ""), schema)
}

export function checkPilot(baseDir: string, pilot: Pilot) {
  checkPilotLocation(baseDir, pilot.root)
  if (rootIdentity(pilot.root) !== pilot.volumeEntry) throw Error("试用根目录已更换")
  const accounts = readMemberIdentities(join(baseDir, CONFIG_DIR_NAME))
  return pilot.members.map(m => {
    const account = accounts.find(u => u.id === m.id && digest(u.owner) === m.owner)
    if (!account) throw Error("试用账号已变化")
    return account.username
  })
}

const runtime = z.strictObject({
  liveCheck: z.literal(1).optional(),
  run: z.uuid(), pid: z.int().positive(), port: z.int().min(1).max(65535),
  recordedAt: z.int().positive(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
})

// Bind the receipt to the snapshot actually used to register the routes.
// The operator also checks the listener PID, process start time and health.
export function recordPilotRuntime(baseDir: string, port: number, access?: AssistantAccess) {
  if (!access?.folderPilot) return
  const file = pilotFile(baseDir) + ".runtime"
  const run = randomUUID()
  try {
    const receipt = runtime.parse({
      run, port, pid: process.pid, recordedAt: Date.now(), fingerprint: access.folderPilot.fingerprint, liveCheck: 1,
    })
    atomicWriteText(file, JSON.stringify(receipt), 1024, 0o600)
    return () => {
      try {
        if (readDocument(file, runtime)?.run === run) unlinkSync(file)
      } catch { log("超级助理", "未能清理本次试用启动记录。") }
    }
  } catch {
    log("超级助理", "未能记录试用启动状态，无法进行本机自动验证。")
  }
}

export function readPilotRuntime(baseDir: string, pilot: Pilot, port: number) {
  const receipt = readDocument(pilotFile(baseDir) + ".runtime", runtime)
  if (!receipt || receipt.port !== port || receipt.recordedAt > Date.now() ||
      receipt.fingerprint !== digest(JSON.stringify(pilot))) throw Error("本次试用尚未在目标入口启动")
  return receipt
}

export function pilotMembership(pilot: Pilot) {
  const enrolled = (id: number, owner?: string) =>
    !!owner && pilot.members.some(m => m.id === id && m.owner === digest(owner))
  const folderPilot = {
    id: pilot.id,
    fingerprint: digest(JSON.stringify(pilot)),
    allows(id: number, owner: string) {
      if (!enrolled(id, owner)) return false
      // Never initialize a fresh tree if the configured root was replaced.
      try { return rootIdentity(pilot.root) === pilot.volumeEntry } catch { return false }
    },
  }
  return { enrolled, folderPilot }
}

// Applied at startup like the two existing environment variables. A pilot
// can add two assistants, but never grants folders to the baseline allowlist.
export function assistantPolicy(baseDir: string, mode: DataMode | undefined, env: NodeJS.Dict<string>, auth: AuthService):
    { access: AssistantAccess | undefined; root: string | undefined } {
  const ids = env.SMBOT_PERSONAL_ASSISTANT_MEMBER_IDS
  const access = assistantAccess(mode, ids)
  const root = env.SMBOT_ASSISTANT_WORKSPACE_ROOT
  try {
    const pilot = readPilot(baseDir)
    // A stale global switch retained by a process manager must not broaden access on rollback.
    if ((pilot || root) && readPilot(baseDir, true)) throw Error()
    if (!pilot) return { access, root }
    if (root || pilot.mode !== mode || (ids && !access)) throw Error()
    checkPilot(baseDir, pilot)
    const { enrolled, folderPilot } = pilotMembership(pilot)
    return {
      root: pilot.root,
      access: {
        mode,
        allows: id => !!access?.allows(id) || enrolled(id, auth.pluginIdentity(id)?.owner),
        folderPilot,
      },
    }
  } catch {
    log("超级助理", "双人试用配置、账号、目录或启动环境不匹配，未启用个人目录。")
    return { access, root: undefined }
  }
}
