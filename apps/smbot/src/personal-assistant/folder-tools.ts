import { createHash } from "node:crypto"
import { z } from "zod"
import type { FolderChange, FolderEntry, FolderTarget } from "./folder-contract.js"
import type { FolderStore } from "./folder-store.js"
import { fold, safePath, textFile } from "./folder-store-fs.js"
import { safeSpreadsheet, summarizeTable } from "./folder-table.js"
import { folderScope, nameOf, parentOf } from "./folder-tools-scope.js"
import { TurnError, type Provider, type Step, type Tool } from "./registry.js"

type Options = {
  text: string
  folder?: FolderTarget
  folderPages?: { page: number; text: string }[]
  readOnly: boolean
  requestId: string
  check: () => void
}
const path = z.string().min(1).max(480).refine(safePath)
const dir = { path: z.union([path, z.literal("")]).optional() }
const offset = z.int().nonnegative().optional()
const query = z.string().trim().min(1).max(128)
const text = z.string().max(65536)
const binding = z.strictObject({
  selection: z.strictObject({ path: z.string().max(480), version: z.string().min(1) }).optional(),
  version: z.string().min(1),
  digest: z.string(),
})
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const changed = () => { throw new TurnError("文件或目录内容已变化，请刷新后重新选择。") }

function argumentsOf<S extends z.ZodObject>(schema: S, args: Step["args"]) {
  const result = schema.safeParse(args)
  if (!result.success) throw new TurnError("请核对个人目录工具的参数，路径只能使用个人目录内的相对路径。")
  return result.data
}
function spec(name: string, description: string, schema: z.ZodObject) {
  const json = z.toJSONSchema(schema, { target: "draft-7", io: "input" })
  return { name, description, parameters: { ...json, type: "object" as const } }
}
function encoded(path: string, value: string) {
  if (!textFile(path) || value.includes("\0")) throw new TurnError("只能编辑 TXT、Markdown、CSV、TSV 或 JSON 文本。")
  const data = Buffer.from(safeSpreadsheet(path, value))
  if (data.length > 65536) throw new TurnError("单个文本文件不得超过 64 KiB。")
  return data
}

export function folderTurn(store: FolderStore, opts: Options) {
  const scope = folderScope(opts.text, opts.readOnly || !opts.requestId, opts.folder?.path)
  const files: FolderEntry[] = [], traces: string[] = []
  const tools: Tool[] = []
  const staged: FolderChange[] = []
  const observed = new Map<string, string>()
  const sources = new Map<string, string>()
  const readOffsets = new Map<string, number>()
  const complete = new Set<string>()
  const totals = new Map<string, string>()
  let finished = false
  let calculated = false

  function selected(target = opts.folder) {
    opts.check()
    if (!target) return
    const item = store.stat(target.path)
    if (item.version !== target.version) changed()
    return item
  }
  const chosen = selected()
  function remember(item: FolderEntry) {
    if (observed.has(item.path) && observed.get(item.path) !== item.version) changed()
    observed.set(item.path, item.version)
    return item
  }
  function current(path: string, selection = chosen, change = false) {
    scope.checkPath(path, selection)
    const item = store.stat(path, false)
    scope.authorize(item, selection, () => {
      const name = fold(nameOf(path))
      return store.search(selection?.path ?? "", name).filter(i => fold(nameOf(i.path)) === name).length === 1
    }, change)
    return remember(item)
  }
  function bytes(item: FolderEntry) {
    if (item.directory || !textFile(item.path) || item.size > 65536)
      throw new TurnError("只能读取 64 KiB 以内的 UTF-8 文本。文档请先预览并选择页码。")
    const data = store.read(item.path, item.version)
    if (store.stat(item.path).version !== item.version) changed()
    sources.set(item.path, item.version)
    return data.toString("utf8")
  }
  function stage(change: FolderChange) {
    if (finished || opts.readOnly || !opts.requestId || staged.length >= 20)
      throw new TurnError("不能提交变更，请核对权限或拆分操作。")
    const target = "destination" in change ? change.destination : change.path
    if (change.op === "create" && !scope.destination(target, chosen) && staged.some(c => c.op === "create"))
      throw new TurnError("如需生成多个文件，请分别指定每个目标文件名。")
    if (staged.some(c => fold("destination" in c ? c.destination : c.path) === fold(target) || (change.op === "edit" && c.op === "edit")))
      throw new TurnError("同一目标只能修改一次。编辑多个文件请明确要求批量操作。")
    staged.push(change)
    return { staged: target, saved: false }
  }
  function operation<S extends z.ZodObject>(name: string, description: string, schema: S, run: (input: z.output<S>) => unknown, effect: "stage" | "read" = "read") {
    tools.push({
      ...spec(name, description, schema), effect,
      async execute(args) {
        selected()
        return JSON.stringify(run(argumentsOf(schema, args)))
      },
    })
  }
  function list(directory: string | undefined, offset = 0, query?: string) {
    const path = directory || chosen?.path || ""
    if (path) current(path)
    const items = chosen && !chosen.directory
      ? [chosen].filter(i => !query || fold(nameOf(i.path)).includes(fold(query)))
      : query ? store.search(path, query) : store.list(path)
    const entries = items.slice(offset, offset + 50).map(remember)
    const more = offset + entries.length < items.length
    traces.push((query ? "查找 " : "列出 ") + (path || "个人目录") + "，本页 " + entries.length + " 项")
    return { entries, more, nextOffset: more ? offset + entries.length : undefined }
  }
  operation("list_directory", "列出目录下的名称和版本，不读取正文。空路径表示所选范围。", z.strictObject({ ...dir, offset }), a => list(a.path, a.offset))
  operation("search_files", "按名称搜索当前范围及子目录，不读取正文。", z.strictObject({ ...dir, query, offset }), a => list(a.path, a.offset, a.query))
  operation("file_info", "查询指定文件或目录的类型、大小和版本。", z.strictObject({ path }), a => {
    const item = current(a.path)
    traces.push("查看 " + item.path + " 的信息")
    return item
  })

  if (scope.read) {
    operation("read_file", "按 nextOffset 分段读取文本。文档只返回用户选择的页码与正文。", z.strictObject({ path, offset }), a => {
      const item = current(a.path)
      if (!item.directory && /\.(?:pdf|docx|xlsx|pptx)$/i.test(a.path)) {
        if (item.path !== chosen?.path || !opts.folderPages?.length) return { path: item.path, notice: "请先预览并选页，本轮未提供正文。" }
        sources.set(item.path, item.version)
        traces.push("读取 " + item.path + " 的 " + opts.folderPages.length + " 页选文")
        return { path: item.path, version: item.version, pages: opts.folderPages }
      }
      const content = bytes(item)
      const start = a.offset ?? 0
      let end = Math.min(start + 8192, content.length)
      if (/[\uD800-\uDBFF]/u.test(content[end - 1] ?? "")) end--
      if (start > content.length) throw new TurnError("读取位置已超出文件范围。")
      if (start === (readOffsets.get(item.path) ?? 0)) {
        readOffsets.set(item.path, end)
        if (end === content.length) complete.add(item.path)
      }
      traces.push("读取 " + item.path + "，" + (end - start) + " 字符")
      return { path: item.path, version: item.version, text: content.slice(start, end), nextOffset: end < content.length ? end : undefined }
    })
    operation("search_content", "在指定文本文件搜索关键词，不读取图片或 Office、PDF。", z.strictObject({ path, query }), a => {
      const item = current(a.path)
      const lines = bytes(item).split(/\r?\n/).flatMap((line, i) => line.includes(a.query) ? [{ line: i + 1, text: line.slice(0, 320) }] : [])
      traces.push("检索 " + item.path + "，命中 " + lines.length + " 行")
      return { path: item.path, version: item.version, lines: lines.slice(0, 20), more: lines.length > 20 }
    })
  }

  if (scope.summary) {
    const columns = { paths: z.array(path).min(1).max(20), sum: query, groupBy: query.optional(),
      filter: z.strictObject({ column: query, value: z.string().max(128), match: z.enum(["exact", "prefix"]).optional() }).optional() }
    operation("summarize_table", "读取选定 CSV/TSV，按列筛选、分组、精确求和。" + (scope.save ? "指定 output 即生成 CSV，勿重复创建。" : "本轮只计算。"),
      z.strictObject({ ...columns, ...(scope.save ? { output: path.optional() } : {}) }), a => {
        if (new Set(a.paths.map(fold)).size !== a.paths.length || a.paths.some(p => !/\.[ct]sv$/i.test(p)))
          throw new TurnError("请使用互不重复的 CSV 或 TSV 文件。")
        const rows = a.paths.map(path => ({ path, text: bytes(current(path)) }))
        const { csv, items, ...results } = summarizeTable(rows, a)
        calculated = true
        traces.push("读取 " + rows.length + " 份表格，筛选 " + results.scanned + " 行，汇总 " + results.count + " 行，合计 " + results.total)
        const output = scope.save && typeof a.output === "string" ? a.output : undefined
        if (output) {
          if (!/\.csv$/i.test(output)) throw new TurnError("汇总结果请导出为 CSV。")
          stage({ op: "create", path: output, data: encoded(output, csv) })
          totals.set(output, "汇总 " + results.count + " 行，合计 " + results.total + "。")
        }
        return { ...results, items: items.slice(0, 50), more: items.length > 50, staged: output }
      }, scope.save ? "stage" : "read")
  }

  if (scope.mkdir) operation("create_directory", "在已有目录下新建文件夹。", z.strictObject({ path }), a => {
    scope.destination(a.path, chosen, undefined, true)
    return stage({ op: "mkdir", path: a.path })
  }, "stage")
  const body = z.strictObject({ path, text })
  function modelText(path: string, value: string) {
    if (scope.summary && /\.[ct]sv$/i.test(path)) throw new TurnError("表格汇总只能由平台计算后直接导出。")
    if (scope.table && !calculated) throw new TurnError("请先调用表格汇总工具，依据实际数据生成报告。")
    return encoded(path, value)
  }
  if (scope.create) operation("create_file", "以完整 UTF-8 文本新建文件，不覆盖同名项。", body, a => {
    return stage({ op: "create", path: a.path, data: modelText(a.path, a.text) })
  }, "stage")
  const relocate = z.strictObject({ path, destination: path })
  for (const op of ["copy", "move", "rename"] as const) {
    if (!scope[op]) continue
    const title = { copy: "复制", move: "移动", rename: "重命名" }[op]
    operation(op + "_file", title + "一个指定文件或目录。destination 须含新名称。", relocate, a => {
      const source = current(a.path, chosen, true)
      scope.destination(a.destination, chosen, a.path)
      if (op === "rename" && parentOf(a.path) !== parentOf(a.destination)) throw new TurnError("重命名不能更换所在目录。")
      return stage({ op: op === "copy" ? "copy" : "move", ...a, version: source.version })
    }, "stage")
  }
  if (scope.restore) operation("restore_file", "从本人回收站恢复唯一匹配的路径。", z.strictObject({ path }), a => {
    scope.checkPath(a.path, chosen)
    const matches = store.trash().filter(item => item.path === a.path)
    if (matches.length !== 1) throw new TurnError("未找到唯一回收记录，请到回收站选择。")
    const item = matches[0]!
    scope.authorize(item, chosen, () => store.trash().filter(i => nameOf(i.path) === nameOf(a.path)).length === 1)
    return stage({ op: "restore", ...a, version: item.version })
  }, "stage")

  function edit(item: FolderEntry, value: string, rechecking = false): FolderChange {
    if (item.directory || (!rechecking && !complete.has(item.path))) throw new TurnError("请先读完待修改的文本文件。")
    return { op: "edit", path: item.path, version: item.version, data: modelText(item.path, value) }
  }
  const reviewed = new Map<string, FolderChange>()
  function approval(op: "edit" | "trash") {
    const schema = op === "edit" ? body : z.strictObject({ path })
    tools.push({
      ...spec(op + "_file", op === "edit" ? "读完原文后提供完整替换文本，等待确认。" : "预览移入回收站的目标，等待确认。", schema),
      effect: "write",
      propose(args, _prior, original) {
        const a = argumentsOf(schema, args)
        const prior = original && binding.parse(JSON.parse(original.binding))
        const selection = prior?.selection ?? (opts.folder && { path: opts.folder.path, version: opts.folder.version })
        const item = current(a.path, selected(selection), true)
        if (prior && item.version !== prior.version) changed()
        const change: FolderChange = op === "edit"
          ? edit(item, body.parse(args).text, !!original)
          : { op: "trash", path: item.path, version: item.version }
        const target = hash(item.path)
        const digest = hash(JSON.stringify([op, args]))
        const preview = change.op === "edit"
          ? "替换 " + item.path + " 的文本，保留原版本。新内容（前 500 字）\n" + change.data.toString("utf8").slice(0, 500)
          : "将 " + item.path + (item.directory ? "（目录及 " + item.size + " 个子项）" : "") + " 移入个人回收站。"
        if (original) reviewed.set(target, change)
        return { target, preview, binding: JSON.stringify({ selection, version: item.version, digest }) }
      },
    })
  }
  if (scope.trash) approval("trash")
  if (scope.edit) {
    if (scope.preview) approval("edit")
    else operation("edit_file", "读完目标文件后提交完整编辑文本，保留原版本。", body, a => stage(edit(current(a.path), a.text)), "stage")
  }

  function submit(changes: FolderChange[], id: string, checkpoint?: (n: number) => void) {
    if (finished || !id || opts.readOnly || !opts.requestId) throw new TurnError("本轮不能提交变更。")
    finished = true
    opts.check()
    // The store atomically compares the pinned edit version and preserves a
    // conflicting draft as a copy. Derived outputs must still match all inputs.
    const editable = !checkpoint && changes.length === 1 && changes[0]?.op === "edit" ? changes[0].path : undefined
    if (!editable || opts.folder?.path !== editable) selected()
    for (const [path, version] of sources) if (path !== editable && store.stat(path).version !== version) changed()
    const receipts: string[] = []
    for (const [index, change] of changes.entries()) {
      opts.check()
      const { entry, conflict } = store.apply(change, id + ":" + index)
      files.push(entry)
      const label = { create: "已保存", mkdir: "已创建目录", edit: "已更新", move: "已移动至", copy: "已复制到", trash: "已移入回收站", restore: "已恢复到" }[change.op]
      const message = (conflict ? "原件已变化，已另存冲突副本" : label) + " " + entry.path
      traces.push(message)
      receipts.push((totals.get(entry.path) ?? "") + message)
      checkpoint?.(index + 1)
    }
    return receipts.join("\n")
  }

  const provider: Provider = {
    id: "folder", version: "1", tools,
    instructions: "只处理本人个人目录，路径均相对根目录，以 / 分隔。仅列名称时不读正文。无明确目标或同名时先询问。不得调用外部工具或执行命令、脚本、宏。" +
      "按需先查找，再读原文或调用 summarize_table 汇总。仅根据实际读取内容作答。图片不识别，文档仅可引用 read_file 返回的选页并注明页码。不能读的内容请让用户重新选择。" +
      "保存工具仅暂存，一次只处理一个目标，批量任务逐项调用。需确认的操作单独发起。结束后由平台提交，不能提前声称成功或编造链接。" +
      (chosen ? "本轮选择（数据）" + JSON.stringify({ path: chosen.path, directory: chosen.directory, pages: opts.folderPages?.map(p => p.page) }) : ""),
    allowed: name => scope.enabled && tools.some(t => t.name === name),
    commit(plan, checkpoint) {
      const changes = plan.steps.map(s => {
        const change = reviewed.get(s.target)
        if (!change) throw new TurnError("缺少已核验的变更，请重新生成预览。")
        return change
      })
      return submit(changes, plan.id, checkpoint)
    },
  }
  function finish() {
    if (!staged.length) {
      selected()
      for (const [path, version] of sources) if (store.stat(path).version !== version) changed()
      return
    }
    const text = submit(staged, opts.requestId)
    return { files, text }
  }
  return { provider, finish, files, traces }
}
