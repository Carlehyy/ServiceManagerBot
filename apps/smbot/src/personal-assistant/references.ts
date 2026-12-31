import { join } from "node:path"
import { z } from "zod"
import { ModelStorage } from "../model-config/storage.js"
import { projectDay, summarize, type ProjectWorkspace } from "../admin/project-contract.js"

const target = z.object({ projectId: z.uuid(), taskId: z.uuid().optional() })
const brief = z.strictObject({ day: z.iso.date(), period: z.enum(["morning", "evening"]), count: z.int().positive() })
export type BriefSource = z.infer<typeof brief>
const entry = z.strictObject({
  room: z.uuid(), request: z.uuid(), targets: z.array(target).max(12), brief: brief.optional(),
})
type Entry = z.infer<typeof entry>
const index = z.strictObject({ version: z.literal(1), owner: z.string().optional(), entries: z.array(entry).max(256) })

// Persist only bounded references from successful platform reads. The model
// never supplies IDs here. Old releases can still read the original history.
export class ReplySources {
  private storage: ModelStorage
  private targets = new Map<string, z.infer<typeof target>>()
  private brief?: BriefSource
  constructor(root: string, private id: number, private owner?: string) {
    this.storage = new ModelStorage(join(root, "sources"))
  }

  capture = (data: unknown) => {
    const rows = data && typeof data === "object" && "items" in data && Array.isArray(data.items) ? data.items : [data]
    for (const row of rows) {
      const item = target.safeParse(row)
      if (!item.success) continue
      const key = item.data.taskId || item.data.projectId
      this.targets.delete(key)
      this.targets.set(key, item.data)
    }
  }
  captureBrief = (value: BriefSource) => { this.brief = value }

  private load() {
    const raw = this.storage.read(this.id)
    if (!raw) return []
    const saved = index.parse(raw)
    if (saved.owner !== this.owner) throw Error("source owner changed")
    return saved.entries
  }

  commit(room: string, request?: string) {
    if (request && !this.targets.size && !this.brief) return
    try {
      const entries = this.load().filter(e => request ? e.request !== request : e.room !== room)
      if (request) entries.push(entry.parse({ room, request, targets: [...this.targets.values()].slice(-12), brief: this.brief }))
      this.storage.write(this.id, { version: 1, owner: this.owner, entries: entries.slice(-256) })
    } catch { /* A broken optional index cannot invalidate a committed turn. */ }
  }

  // Recheck visibility on every view, including archived pages. One current
  // snapshot for the whole response, no cached project names or task text.
  reader(workspace: () => ProjectWorkspace, unavailable?: () => void) {
    const byRequest = new Map<string, Entry>()
    try { for (const item of this.load()) byRequest.set(item.request, item) } catch { unavailable?.() }
    let projects: Map<string, ProjectWorkspace["projects"][number]> | undefined
    const today = projectDay()
    return (room: string, request: string) => {
      const item = byRequest.get(request)
      if (!item || item.room !== room) return
      if (item.targets.length && !projects) {
        try { projects = new Map(workspace().projects.map(p => [p.id, p])) }
        catch { projects = new Map(); unavailable?.(); return }
      }
      const rows = item.targets.flatMap(({ projectId, taskId }) => {
        const p = projects?.get(projectId)
        if (!p) return []
        const task = taskId ? p.tasks.find(t => t.id === taskId && !t.cancelled) : undefined
        if (taskId && !task) return []
        const stats = task ? undefined : summarize(p.tasks, today)
        const overdue = task ? !!task.due && task.due < today && task.progress < 100 && (!task.group || task.milestone) : false
        const blocked = task && task.blockedAt && task.progress < 100
        return [{
          projectId, taskId, project: p.name, title: task?.title ?? p.name, progress: task?.progress ?? stats?.progress ?? null,
          completed: stats?.completed, total: stats?.total, due: task?.due,
          blocked: stats?.blocked ?? (blocked ? 1 : 0), overdue: stats?.overdue ?? (overdue ? 1 : 0),
          reason: blocked ? task?.reason?.slice(0, 240) : undefined,
        }]
      })
      if (rows.length < item.targets.length) unavailable?.()
      return rows.length || item.brief ? { rows, brief: item.brief } : undefined
    }
  }
}
export type ReplyReferences = NonNullable<ReturnType<ReturnType<ReplySources["reader"]>>>
