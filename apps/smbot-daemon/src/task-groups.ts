import { execFileSync } from "node:child_process"
import { readFileSync, readdirSync } from "node:fs"

type Identity = { parent: number; group: number; born: string }
type Snapshot = Map<number, Identity>

// The slim Linux package may not contain ps. The kernel's children list is
// per thread. Bound both the traversal and the amount of synchronous work.
function linux(root: number): Snapshot {
  const rows: Snapshot = new Map()
  const queue = new Set([root])
  const started = performance.now()
  let remaining = 8192
  for (const parent of queue) {
    const dir = "/proc/" + parent + "/task"
    let tids
    try {
      tids = readdirSync(dir)
    } catch {
      continue
    }
    for (const tid of tids) {
      if (--remaining < 0 || performance.now() - started > 400) return rows
      let ids
      try {
        ids = readFileSync(dir + "/" + tid + "/children", "utf8")
      } catch {
        continue
      }
      for (const pid of ids.split(" ").map(Number)) {
        if (pid <= 1 || queue.has(pid)) continue
        if (--remaining < 0 || performance.now() - started > 400) return rows
        try {
          const text = readFileSync("/proc/" + pid + "/stat", "utf8")
          const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
          if (Number(fields[1]) !== parent || !fields[19]) continue
          rows.set(pid, { parent, group: Number(fields[2]), born: fields[19] })
          queue.add(pid)
        } catch {
          /* short-lived subprocess */
        }
      }
    }
  }
  return rows
}

function snapshot(root: number): Snapshot {
  if (process.platform === "linux") return linux(root)
  const text = execFileSync("/bin/ps", ["-A", "-o", "pid=,ppid=,pgid=,lstart="], {
    cwd: "/",
    env: { LC_ALL: "C" },
    encoding: "utf8",
    timeout: 800,
    maxBuffer: 2 ** 20,
    stdio: ["ignore", "pipe", "ignore"],
  })
  const rows: Snapshot = new Map()
  for (const line of text.split("\n")) {
    const [id, parent, group, ...start] = line.trim().split(/\s+/)
    if (id && parent && group && start.length)
      rows.set(+id, { parent: +parent, group: +group, born: start.join(" ") })
  }
  return rows
}

// An adapter may use setsid for a terminal, escaping the guard's own
// process group. Before breaking the parent chain, verify the leader,
// ancestry and birth twice. No titles, stored PID lists or network inputs.
export function ownedGroups(root: number, first: Snapshot, last: Snapshot) {
  const children = new Map<number, number[]>()
  for (const [pid, row] of last) {
    const prior = first.get(pid)
    if (pid <= 1 || !prior || row.parent !== prior.parent || row.born !== prior.born || row.group !== prior.group)
      continue
    const ids = children.get(row.parent) ?? []
    ids.push(pid)
    children.set(row.parent, ids)
  }
  const tree = new Set([root])
  for (const pid of tree) for (const child of children.get(pid) ?? []) tree.add(child)
  tree.delete(root)
  return [...tree].filter((pid) => last.get(pid)?.group === pid).reverse()
}

export function reapNestedGroups(root: number) {
  if (process.platform === "win32" || !Number.isSafeInteger(root) || root <= 1) return
  try {
    const first = snapshot(root)
    for (const group of ownedGroups(root, first, snapshot(root))) {
      try {
        process.kill(-group, "SIGKILL")
      } catch {
        /* group has exited */
      }
    }
  } catch {
    /* Always proceed to close the original child handle. */
  }
}
