import { posix, win32 } from "node:path"
import { structuredPatch } from "diff"
import { z } from "zod"

const kind = z.enum(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"])
const status = z.enum(["pending", "in_progress", "completed", "failed"])
const fileName = z.string().min(1).max(160).regex(/^[^/\\:?#"\x00-\x1f\x7f]+$/)
const sensitivePath = /(^|[\\/])(?:\.env(?:\..*)?|\.git|\.ssh|eabot_config|credentials?|secrets?|[^\\/]*\.(?:pem|key|p12|pfx|kdbx))($|[\\/])/i
export const sensitiveText = /(?:-----BEGIN [^-]*PRIVATE KEY|(?:authorization|password|passwd|secret|token|api[_-]?key|private[_-]?key|口令|密码|密钥)["']?\s*[:=]|bearer\s+\S|sk-[\w-]{12}|[\x00-\x08\x0b\x0c\x0e-\x1f])/i
const change = z.object({
  name: fileName.refine(name => !sensitivePath.test(name)),
  patch: z.string().max(6000).refine(text => !sensitiveText.test(text)),
  truncated: z.boolean(),
})
export const employeeSteps = z.array(z.object({
  kind, status: status.optional(), files: z.array(fileName).max(5), changes: z.array(change).max(3).optional(),
})).max(50).refine(steps => steps.reduce((n, step) => n + (step.changes?.length ?? 0), 0) <= 8)
export type EmployeeStep = z.infer<typeof employeeSteps>[number]

function patch(name: string, before: unknown, after: unknown) {
  if (before === null) before = ""
  if (after === null) after = ""
  if (typeof before !== "string" || typeof after !== "string" || before === after ||
      before.length + after.length > 96000 || sensitiveText.test(before) || sensitiveText.test(after)) return
  const diff = structuredPatch("", "", before, after, "", "", { context: 2, maxEditLength: 320, timeout: 20 })
  if (!diff?.hunks.length) return
  const lines = diff.hunks.flatMap(h => [
    "@@ -" + h.oldStart + "," + h.oldLines + " +" + h.newStart + "," + h.newLines + " @@",
    ...h.lines,
  ])
  const text = lines.slice(0, 100).join("\n")
  return { name, patch: text.slice(0, 6000), truncated: lines.length > 100 || text.length > 6000 }
}

// Only structured ACP diffs. Never read files, command arguments, terminal output or thoughts.
export function stepCollector(cwd: string, emit: (steps: EmployeeStep[]) => void) {
  const calls = new Map<string, EmployeeStep>()
  const fs = win32.isAbsolute(cwd) && !cwd.startsWith("/") ? win32 : posix
  const local = (path: unknown) => {
    if (!cwd || typeof path !== "string" || path.length > 4096 || path.includes("://") || /[?#\x00]/.test(path)) return
    const relative = fs.relative(cwd, fs.resolve(cwd, path))
    if (!relative || relative === ".." || relative.startsWith(".." + fs.sep) || fs.isAbsolute(relative)) return
    if (sensitivePath.test(relative)) return
    return fileName.safeParse(fs.basename(relative)).data
  }
  let attempts = 0
  let saved = 0
  return (update: Record<string, unknown>) => {
    const id = update.toolCallId
    if (typeof id !== "string" || !id || id.length > 512) return
    const last = calls.get(id)
    if (!last && calls.size >= 50) return
    const files = new Set<string>()
    if (Array.isArray(update.locations)) {
      for (const location of update.locations.slice(0, 5)) {
        const name = local(location?.path)
        if (name) files.add(name)
      }
    }
    const action = kind.safeParse(update.kind).data ?? last?.kind ?? "other"
    let changes = last?.changes
    if (["edit", "delete", "move"].includes(action) && Array.isArray(update.content)) {
      const next = []
      for (const item of update.content.slice(0, 12)) {
        if (next.length >= 3 || saved + next.length - (changes?.length ?? 0) >= 8 || attempts >= 24) break
        if (item?.type !== "diff") continue
        const name = local(item.path)
        if (!name) continue
        files.add(name)
        attempts++
        const value = patch(name, item.oldText, item.newText)
        if (value) next.push(value)
      }
      if (next.length) {
        saved += next.length - (changes?.length ?? 0)
        changes = next
      }
    }
    const step: EmployeeStep = {
      kind: action, status: status.safeParse(update.status).data ?? last?.status,
      files: files.size ? [...files].slice(0, 5) : last?.files ?? [],
      ...(changes && { changes }),
    }
    if (last && JSON.stringify(last) === JSON.stringify(step)) return
    calls.set(id, step)
    emit([...calls.values()])
  }
}
