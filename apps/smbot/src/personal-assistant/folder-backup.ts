import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { z } from "zod"
import { readMemberIdentities, USERS_FILE } from "../admin/auth.js"
import { CONFIG_DIR_NAME, type DataMode } from "../paths.js"
import {
  absent, absolute, exact, indexHash, physical, protectedRoot, put, readBounded, regular, requireBackup, separate,
} from "./folder-backup-files.js"
import { copyIndex, hash, validateHistory, withIndex, type Member } from "./folder-backup-index.js"
import { inspectTree, objectRef, rebind } from "./folder-backup-tree.js"
import { checkPilotLocation, pilotFile } from "./folder-pilot.js"
import { digest, directory, MiB } from "./folder-store-fs.js"
export { BackupError } from "./folder-backup-files.js"

const modeSchema = z.enum(["isolated", "shared"])
const binding = z.strictObject({
  scope: z.strictObject({ id: z.uuid(), root: z.string(), mode: modeSchema, volumeEntry: z.string() }),
  modeEntry: z.string(), indexEntry: z.string().min(1),
})
const manifest = z.strictObject({
  format: z.literal(1), mode: modeSchema, baseEntry: z.string(), volumeEntry: z.string(), indexEntry: z.string(),
  index: hash, contents: hash, objects: z.array(objectRef),
})
type Manifest = z.infer<typeof manifest>
const manifestLimit = 64 * MiB
const config = (base: string) => join(base, CONFIG_DIR_NAME)
const bound = (base: string, mode: DataMode) => join(config(base), "assistant-workspace." + mode + ".json")

function offline(base: string, fresh: boolean) {
  const pilot = pilotFile(base)
  requireBackup(absent(pilot + ".runtime"), "检测到运行记录，请正常停服后再试。")
  requireBackup(absent(pilot), "请先完成旧试用配置的迁移。")
  if (fresh)
    requireBackup(absent(pilot + ".disabled") && absent(bound(base, "shared")) && absent(bound(base, "isolated")),
      "目标运行目录含已有绑定或试用配置。")
}

// Auth validates the complete registry. Include disabled or reset accounts in
// the identity check without granting them a session or changing their status.
function owners(base: string, rows: Member[]) {
  regular(join(config(base), USERS_FILE), 64 * MiB, fd => {
    readMemberIdentities(config(base))
    const registry = z.object({ users: z.array(z.object({
      id: z.int().positive(), username: z.string(), role: z.enum(["user", "admin"]), createdAt: z.string().optional(),
    })) }).parse(JSON.parse(readFileSync(fd, "utf8")))
    const accounts = new Map(registry.users.map(user => [user.id, user]))
    for (const { member, owner } of rows) {
      const account = accounts.get(member)
      requireBackup(account?.role === "user" && account.createdAt?.trim() &&
        owner === digest(JSON.stringify([account.username, account.createdAt])),
      "存在无法核实归属的个人目录，请检查配套账号库。")
    }
  })
}

function original(base: string, mode: DataMode) {
  offline(base, false)
  const saved = binding.parse(JSON.parse(readBounded(bound(base, mode), 16384).toString("utf8")))
  const { root, volumeEntry } = saved.scope
  requireBackup(mode === saved.scope.mode)
  absolute(root)
  checkPilotLocation(base, root)
  const dir = join(root, mode)
  directory(dir, () => requireBackup(physical(root) === volumeEntry && physical(dir) === saved.modeEntry &&
    physical(join(dir, "index.sqlite")) === saved.indexEntry))
  return saved
}

// Only a manifest authenticated out of band may supply the mode and mapping.
function authenticated(archive: string, sha256: string) {
  requireBackup(hash.safeParse(sha256).success)
  exact(archive, ["manifest.json", "payload"])
  const bytes = readBounded(join(archive, "manifest.json"), manifestLimit)
  requireBackup(digest(bytes) === sha256, "清单校验值不匹配。")
  return manifest.parse(JSON.parse(bytes.toString("utf8")))
}

function verify(archive: string, sha256: string, target?: { base: string; root: string }) {
  const saved = authenticated(archive, sha256)
  const dir = join(archive, "payload")
  return withIndex(dir, saved.indexEntry, "archive", (db, rows) => {
    const snapshots = validateHistory(db, dir, rows)
    const tree = inspectTree(db, dir, rows, false)
    requireBackup(tree.contents === saved.contents, "备份文件校验值不匹配。")
    const result = { mode: saved.mode, members: rows.length, originals: tree.originals, trash: tree.stamps.length,
      snapshots, sha256 }
    if (target) {
      const { base, root } = target
      owners(base, rows)
      offline(base, true)
      for (let location of [base, dirname(root)]) {
        while (dirname(location) !== location) {
          const id = physical(location)
          requireBackup(id !== saved.baseEntry && id !== saved.volumeEntry, "恢复位置与源目录重叠。")
          location = dirname(location)
        }
      }
      protectedRoot(root, true, () => {
        const copy = join(root, saved.mode)
        mkdirSync(copy, { mode: 0o700 })
        requireBackup(indexHash(dir, copy) === saved.index)
        requireBackup(inspectTree(db, dir, rows, false, copy).contents === saved.contents)
        restoreCopy(base, root, saved)
      })
    }
    return result
  }, saved.index)
}

export function backupWorkspace(base: string, mode: DataMode, archive: string) {
  modeSchema.parse(mode)
  absolute(base)
  absolute(archive)
  separate(base, archive)
  return directory(config(base), () => {
    const saved = original(base, mode)
    const { root, volumeEntry } = saved.scope
    separate(root, archive)
    const dir = join(root, mode)
    return protectedRoot(root, false, () => withIndex(dir, saved.indexEntry, "source", (db, rows) => {
      owners(base, rows)
      validateHistory(db, dir, rows)
      const first = inspectTree(db, dir, rows, true)
      return protectedRoot(archive, true, () => {
        const payload = join(archive, "payload")
        mkdirSync(payload, { mode: 0o700 })
        copyIndex(dir, payload)
        const tree = inspectTree(db, dir, rows, true, payload)
        requireBackup(JSON.stringify(first) === JSON.stringify(tree))
        owners(base, rows)
        requireBackup(JSON.stringify(saved) === JSON.stringify(original(base, mode)))
        const bytes = Buffer.from(JSON.stringify({
          format: 1, mode, baseEntry: physical(base), volumeEntry, indexEntry: saved.indexEntry,
          index: indexHash(payload), objects: tree.objects, contents: tree.contents,
        } satisfies Manifest))
        requireBackup(bytes.length <= manifestLimit)
        put(join(archive, "manifest.json"), bytes)
        return verify(archive, digest(bytes))
      })
    }))
  })
}

export function verifyWorkspaceBackup(archive: string, sha256: string) {
  return protectedRoot(archive, false, () => verify(archive, sha256))
}

function restoreCopy(base: string, root: string, saved: Manifest) {
  const { mode } = saved
  const dir = join(root, mode)
  withIndex(dir, saved.indexEntry, "restore", (db, rows) => {
    owners(base, rows)
    const tree = inspectTree(db, dir, rows, false)
    requireBackup(tree.contents === saved.contents)
    rebind(db, dir, rows, tree, saved.objects)
  }, saved.index)
  const indexEntry = physical(join(dir, "index.sqlite"))
  withIndex(dir, indexEntry, "archive", (db, rows) => {
    owners(base, rows)
    validateHistory(db, dir, rows)
    requireBackup(inspectTree(db, dir, rows, true).contents === saved.contents)
  })
  // Last operation only. No old config is ever overwritten or rolled back.
  offline(base, true)
  const scope = { mode, id: randomUUID(), root, volumeEntry: physical(root) }
  const document = JSON.stringify({ scope, modeEntry: physical(dir), indexEntry })
  requireBackup(Buffer.byteLength(document) <= 16384)
  put(bound(base, mode), document)
}

export function restoreWorkspace(base: string, archive: string, sha256: string, root: string) {
  absolute(base)
  absolute(root)
  absolute(archive)
  separate(base, archive)
  separate(root, archive)
  separate(root, base)
  return directory(config(base), () => directory(dirname(root), () => {
    offline(base, true)
    checkPilotLocation(base, root)
    requireBackup(absent(root), "请指定尚未创建的独立恢复目录。")
    return protectedRoot(archive, false, () => verify(archive, sha256, { base, root }))
  }))
}
