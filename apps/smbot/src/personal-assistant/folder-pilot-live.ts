import { randomUUID } from "node:crypto"
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { folderRoot } from "./folder-api.js"
import { readPilot, type WorkspaceScope } from "./folder-pilot.js"
import { readWorkspaceBindings, type WorkspaceBinding } from "./folder-pilot-bindings.js"
import { FolderStore, FolderVersionRefused } from "./folder-store.js"
import { digest, directory, identity, unused } from "./folder-store-fs.js"
import { folderFingerprint, withPilotIndex } from "./folder-store-index.js"
import { winFiles } from "./folder-store-win.js"

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("pilot_check_failed")
}

function refused(operation: FolderVersionRefused["operation"], attempt: () => unknown) {
  try { attempt() } catch (error) {
    if (error instanceof FolderVersionRefused && error.operation === operation) return
    throw error
  }
  throw Error("pilot_access_unexpected")
}

const pending = z.strictObject({
  binding: z.string().regex(/^[a-f0-9]{64}$/), run: z.uuid(), stage: z.uuid(),
  nonce: z.uuid(),
})
const name = (run: string) => "smbot-check-" + run + ".txt"
const contents = (nonce: string) => Buffer.from("SMBot isolation check " + nonce)
const stat = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false })

// The manifest never supplies a path. A retry can remove only our exact staged
// object or its published name, in this same account and physical slot.
function removeChecked(file: string, validate: (data: Buffer) => void, expected?: string) {
  const before = stat(file)
  check(before && before.isFile() && before.nlink === 1n && before.size <= 1024n)
  const handle = winFiles()?.pin(file, false, true)
  try {
    if (handle) check(handle.inode === before.ino)
    if (expected !== undefined) check(expected === before.dev + "/" + before.ino)
    validate(readFileSync(file))
    const after = stat(file)
    check(after && identity(after) === identity(before) && before.ctimeNs === after.ctimeNs && after.nlink === 1n)
    if (handle) handle.removeFile()
    else unlinkSync(file) // Isolated non-Windows tests only.
  } finally { handle?.release() }
  check(!stat(file))
}

function member(db: DatabaseSync, root: string, scope: WorkspaceScope, account: WorkspaceBinding, run: string) {
  const { id, owner, slot, roots } = account
  const row = db.prepare("SELECT slot,roots,owner FROM members WHERE member=?").get(id)
  check(row?.owner === digest(owner) && row.slot === slot && row.roots === roots && roots === folderFingerprint(root, slot))
  // A different pair may be chosen next time. A marker belongs only to its
  // original physical slot and identity, never to position 0 or 1 of the pair.
  const binding = digest(JSON.stringify([scope.volumeEntry, scope.mode, id, row.owner, slot, roots]))
  const marker = join(scope.root, ".smbot-check-" + scope.mode + "-" + slot + ".json")
  const originals = join(root, "originals", slot)
  const staging = join(root, "staging", slot)
  const nonce = randomUUID()
  const path = name(run)
  const data = contents(nonce)
  let version = ""
  function cleanup(manifest = marker, expectedBinding = binding) {
    if (!stat(manifest)) {
      check(!version)
      return
    }
    removeChecked(manifest, raw => {
      const [json, expected, ...rest] = raw.toString("utf8").split("\n")
      const record = pending.parse(JSON.parse(json!))
      check(record.binding === expectedBinding && !rest.length && (!version || record.run === run))
      const published = join(originals, name(record.run))
      const staged = join(staging, record.stage)
      const candidates = [published, staged].filter(file => stat(file))
      if (!candidates.length && !version) return // Interrupted between the two removals.
      check(candidates.length === 1 && expected && /^\d+\/\d+$/.test(expected))
      removeChecked(candidates[0]!, bytes => check(bytes.equals(contents(record.nonce))), expected)
    })
  }
  const store = new FolderStore(root, id, owner, {
    db,
    stage(file, target, write) {
      check(target === join(originals, path) && dirname(file) === staging)
      const record = pending.parse({ binding, run, stage: basename(file), nonce })
      const fd = openSync(marker, "wx", 0o600)
      try {
        // Persist intent before the first write. If the identity is missing on
        // recovery, leave the candidate untouched for manual inspection.
        writeFileSync(fd, JSON.stringify(record))
        fsyncSync(fd)
        write()
        const st = stat(file)!
        writeFileSync(fd, "\n" + st.dev + "/" + st.ino)
        fsyncSync(fd)
      } finally { closeSync(fd) }
    },
  })
  const request = "pilot:" + run
  return {
    slot, originals, staging, cleanup,
    recover(baseDir: string) {
      cleanup()
      // Older checks used a positional marker and included both participants
      // in its digest. Recover only a selected member of that exact old pair.
      for (const index of [0, 1] as const) {
        const old = join(scope.root, ".smbot-check-" + index + ".json")
        if (!stat(old)) continue
        const pilot = readPilot(baseDir)
        check(pilot && pilot.id === scope.id && pilot.root === scope.root &&
          pilot.mode === scope.mode && pilot.volumeEntry === scope.volumeEntry)
        if (pilot.members[index].id !== id) continue
        check(pilot.members[index].owner === digest(owner))
        cleanup(old, digest(JSON.stringify([scope.volumeEntry, scope.mode, pilot.members, id, slot, roots])))
      }
    },
    create() {
      check(unused(join(originals, path)) && store.receipt(request) === undefined)
      const result = store.apply({ op: "create", path, data }, request)
      version = result.entry.version
      check(!result.conflict && result.entry.path === path && version && stat(marker))
      return version
    },
    own() {
      check(store.receipt(request)?.entry.version === version && store.stat(path, false).version === version)
      check(store.read(path, version).equals(data))
    },
    reject(foreign: string) {
      check(version !== foreign)
      refused("read", () => store.read(path, foreign))
      refused("edit", () => store.apply({ op: "edit", path, version: foreign, data }, randomUUID()))
      refused("trash", () => store.apply({ op: "trash", path, version: foreign }, randomUUID()))
    },
  }
}

// Local operator only. No web endpoint, credentials, sessions or arbitrary
// target arguments. The operator checks the running process before and after.
export function verifyLivePilot(baseDir: string, scope: WorkspaceScope, expected: string): void {
  try {
    const { pair, fingerprint } = readWorkspaceBindings(baseDir, scope)
    check(pair.length === 2 && fingerprint === expected)
    const root = folderRoot(scope.root, scope.mode)
    check(root)
    directory(root, () => withPilotIndex(root, db => {
      check(identity(stat(scope.root)!) === scope.volumeEntry)
      const run = randomUUID()
      const a = member(db, root, scope, pair[0]!, run)
      const b = member(db, root, scope, pair[1]!, run)
      check(a.slot !== b.slot)
      directory(a.originals, () => directory(b.originals, () =>
        directory(a.staging, () => directory(b.staging, () => {
          a.recover(baseDir)
          b.recover(baseDir)
          try {
            const first = a.create()
            const second = b.create()
            a.own()
            b.own()
            a.reject(second)
            b.reject(first)
            a.own()
            b.own()
          } finally {
            try { a.cleanup() } finally { b.cleanup() }
          }
        }))))
    }))
    check(readWorkspaceBindings(baseDir, scope).fingerprint === expected)
  } catch {
    throw Error("真实目录隔离或测试文件清理未通过。")
  }
}
