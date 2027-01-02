import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { FolderStore } from "../../src/personal-assistant/folder-store.js"
import { FolderIndex } from "../../src/personal-assistant/folder-store-index.js"
import type { FolderChange } from "../../src/personal-assistant/folder-contract.js"

// Exit the process at real I/O boundaries. No exception handlers, finally
// blocks or db.close() are allowed to assist the subsequent recovery.
const [root, point, op] = process.argv.slice(2)
const store = new FolderStore(root!, 1, "alpha")
const path = "note.txt"
if (point === "again") FolderIndex.prototype.done = stop
const version = (op === "restore" ? store.trash()[0]! : store.stat(path)).version
function stop(): never { process.exit(87) }
if (point === "commit") {
  const exec = Reflect.get(store, "index").db.exec.bind(Reflect.get(store, "index").db)
  let commits = 0
  Reflect.get(store, "index").db.exec = (sql: string) => {
    exec(sql)
    if (sql === "COMMIT" && ++commits === 3) stop()
  }
} else if (point === "allocated") {
  const create = fs.openSync
  fs.openSync = (name, flags, mode) => {
    const fd = create(name, flags, mode)
    if (flags === "wx") stop()
    return fd
  }
  syncBuiltinESMExports()
} else if (point === "partial" || point === "space") {
  const write = fs.writeFileSync
  fs.writeFileSync = (file, data, options) => {
    if (typeof file === "number" && Buffer.isBuffer(data)) {
      write(file, data.subarray(0, 1))
      if (point === "space") throw Object.assign(Error("synthetic"), { code: "ENOSPC" })
      stop()
    }
    write(file, data, options)
  }
  syncBuiltinESMExports()
} else if (point === "link") {
  const link = fs.linkSync
  let moves = 0
  fs.linkSync = (a, b) => {
    link(a, b)
    if (++moves === 2) stop()
  }
  syncBuiltinESMExports()
} else if (point === "move") {
  const target = store as unknown as { move: (...args: unknown[]) => void }
  const move = target.move.bind(target)
  target.move = (...args) => { move(...args); stop() }
} else if (point === "receipt") FolderIndex.prototype.done = stop
const change: FolderChange = op === "create" ? { op, path: "new.txt", data: Buffer.from("new") } :
  op === "mkdir" ? { op, path: "empty" } :
  op === "copy" ? { op, path: "dir", version: store.stat("dir").version, destination: "clone" } :
  op === "edit" ? { op, path, version, data: Buffer.from("after") } :
  op === "trash" || op === "restore" ? { op, path, version } :
  { op: "move", path, version, destination: "moved.txt" }
try { store.apply(change, "interrupted") }
catch (error) {
  if (point !== "space") throw error
  // An ordinary write error must finish rollback without a restart.
  if (store.read(path, store.stat(path).version).toString() !== "before") throw error
  stop()
}
