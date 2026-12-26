// The browser addresses folders by their displayed path. Resolve each segment
// inside the authorised KB, never accept an upstream folder ID from the client.
export type WikiAction =
  | { action: "folders" | "stats" }
  | { action: "folder"; from: string; parent: string; name: string }
  | { action: "removeFolder"; from: string }
  | { action: "create"; slug: string; title: string; content: string; type: string; parent: string }
  | { action: "edit"; slug: string; title: string; content: string; version: number }
  | { action: "move"; slug: string; version: number; parent: string; from: string }
  | { action: "delete"; slug: string; version: number }
  | { action: "history"; slug: string; page: number; target?: number }
  | { action: "revert"; slug: string; version: number; target: number }

export type WikiResult = {
  folders?: string[]
  pending?: number
  active?: boolean
  revisions?: { title: string; version: number; date: string; content?: string }[]
  total?: number
  slug?: string
}
type Row = Record<string, unknown>
type Send = (method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: object) => Promise<Row>
const row = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v)
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
export const pageFolder = (item: Row) => Array.isArray(item.category_path) && item.category_path.length <= 12
  && item.category_path.every(p => typeof p === "string" && !!p && !p.includes("/") && p.length <= 255)
  ? item.category_path.join("/") : ""

export async function runWiki(kb: string, cmd: WikiAction, send: Send, invalid: () => never, conflict: () => never): Promise<WikiResult> {
  if (cmd.action === "stats") {
    const stats = await send("GET", "stats")
    if (!count(stats.pending_tasks) || typeof stats.is_active !== "boolean") return invalid()
    return { pending: stats.pending_tasks, active: stats.is_active }
  }
  const ids = new Map([["", ""]])
  const loaded = new Set<string>()
  const queue = [""]
  async function children(parent: string) {
    if (loaded.has(parent)) return
    const parentId = ids.get(parent)
    if (parentId === undefined) return conflict()
    loaded.add(parent)
    const data = await send("GET", "folders?page_types=concept,entity,synthesis,comparison,summary&parent_id=" + parentId)
    if (data.parent_id !== parentId || !Array.isArray(data.folders) || data.folders.length > 500) return invalid()
    for (const f of data.folders) {
      if (!row(f) || f.knowledge_base_id !== kb || f.parent_id !== parentId ||
        typeof f.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(f.id) ||
        typeof f.name !== "string" || !f.name || f.name.includes("/") || typeof f.has_children !== "boolean") return invalid()
      const path = parent ? parent + "/" + f.name : f.name
      if (f.path !== path || ids.has(path)) return invalid()
      ids.set(path, f.id)
      if (f.has_children) queue.push(path)
    }
  }
  async function resolve(path: string) {
    let current = ""
    for (const part of path ? path.split("/") : []) {
      await children(current)
      current = current ? current + "/" + part : part
    }
    return ids.get(path) ?? conflict()
  }
  if (cmd.action === "folders") {
    for (const parent of queue) {
      if (loaded.size >= 64) return invalid()
      await children(parent)
    }
    return { folders: [...ids.keys()].slice(1) }
  }
  if (cmd.action === "removeFolder") {
    await send("DELETE", "folders/" + await resolve(cmd.from))
    return {}
  }
  if (cmd.action === "folder") {
    const id = await resolve(cmd.from)
    const parent = await resolve(cmd.parent)
    const result = await send(id ? "PUT" : "POST", id ? "folders/" + id : "folders",
      { name: cmd.name, parent_id: parent, move_parent: !!id })
    if (result.knowledge_base_id !== kb || (id && result.id !== id) || result.parent_id !== parent || result.name !== cmd.name) return invalid()
    return {}
  }
  if (!("slug" in cmd)) return invalid()
  const slug = cmd.slug
  const suffix = slug.split("/").map(encodeURIComponent).join("/")
  const path = "pages/" + suffix
  const published = (p: Row) => p.knowledge_base_id === kb && p.slug === slug && p.status === "published"
  if (cmd.action === "create") {
    const result = await send("POST", "pages", { slug, title: cmd.title, content: cmd.content, status: "published",
      page_type: cmd.type, folder_id: await resolve(cmd.parent) })
    if (!published(result)) return invalid()
    return { slug }
  }
  const folder = cmd.action === "move" ? await resolve(cmd.parent) : ""
  const current = await send("GET", path)
  if (!published(current) || current.page_type === "index") return invalid()
  if (cmd.action !== "history" && cmd.version !== current.version) return conflict()
  if (cmd.action === "history" || cmd.action === "revert") {
    const page = cmd.action === "history" ? cmd.page : 1
    const data = await send("GET", "revisions/" + suffix + "?page_size=20&page=" + page +
      (cmd.target ? "&content_version=" + cmd.target : ""))
    if (data.total === 0 && data.revisions === null && cmd.action === "history") return { revisions: [], total: 0 }
    if (!Array.isArray(data.revisions) || data.revisions.length > 20 || !count(data.total)) return invalid()
    const revisions = data.revisions.map(r => {
      if (!row(r) || !published(r) || !count(r.version) || !r.version || typeof r.title !== "string" || typeof r.edited_at !== "string"
        || (cmd.target && (r.version !== cmd.target || typeof r.content !== "string"))) return invalid()
      return { title: r.title, version: r.version, date: r.edited_at, ...(cmd.target ? { content: String(r.content) } : {}) }
    })
    if (cmd.action === "history") return { revisions, total: data.total }
    if (revisions.length !== 1 || data.current_version !== cmd.version) return conflict()
  }
  if (cmd.action === "move" && cmd.from !== pageFolder(current)) return conflict()
  if (cmd.action === "delete") {
    await send("DELETE", path)
    return {}
  }
  const result = cmd.action === "edit"
    ? await send("PUT", path, { title: cmd.title, content: cmd.content, version: cmd.version })
    : cmd.action === "move" ? await send("PUT", "move-page", { slug, folder_id: folder })
    : await send("POST", "revert", { slug, version: cmd.target })
  if (!published(result)) return invalid()
  return { slug }
}
