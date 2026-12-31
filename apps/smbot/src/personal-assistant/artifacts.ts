import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { z } from "zod"
import { ModelStorage } from "../model-config/storage.js"
import { commandText } from "./action-scope.js"
import { TurnError } from "./registry.js"
import type { Workspace } from "./workspace.js"

export const fileName = z.string().max(96).regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_ -]*\.(txt|csv|tsv|json|md)$/iu)
export const workspaceFile = z.strictObject({
  name: fileName,
  text: z.string().refine((s) => !s.includes("\0") && Buffer.byteLength(s) <= 65536),
})
type FileData = z.infer<typeof workspaceFile>
const edition = workspaceFile.extend({
  id: z.uuid(), series: z.uuid(), room: z.uuid(), request: z.uuid(), version: z.int().positive(),
})
export type Edition = z.infer<typeof edition>
const catalog = z.strictObject({
  version: z.literal(1), owner: z.string().optional(), items: z.array(edition).max(512),
  pending: z.strictObject({ revision: z.int().nonnegative(), item: edition }).optional(),
})

const reportKind = /工作简报|风险分析报告|会议纪要|回访方案|报告|周报|月报/u

// A normal writing request can still be reviewed and adopted in chat.
// Only explicit report delivery produces a private, independently readable edition.
export function reportRequested(text: string) {
  const subject = commandText(text)
  if (/不要|不用|无需|别再|禁止|请勿|怎么|如何|示例代码|只在对话|只回复|只输出|仅回复|委派|交给|发送|上传|共享|只读|别(?:写|做|生成|导出|保存)|\.(?:txt|json|csv|tsv|md)\b/iu.test(subject)) return false
  return reportKind.test(subject) &&
    /生成|出具|撰写|制作|整理成|导出|(?:写|做|给我|整理|拟|交付)(?:一份|个)|(?:写|做|整理)(?:项目周报|工作简报|会议纪要|回访方案|风险分析报告|数据分析报告)/u.test(subject)
}

export function reportFile(text: string, files: FileData[], base?: FileData) {
  const markdown = text.trim()
  const title = markdown.match(/^#[ \t]+([^\n]{1,120})\n+\s*\S/u)?.[1]
  if (!title) return
  const prefix = title.replace(/[^\p{L}\p{N}_-]+/gu, "").slice(0, 60) || "工作报告"
  let name = base?.name ?? prefix + ".md"
  for (let n = 2; !base && files.some(f => f.name.toLowerCase() === name.toLowerCase()); n++) name = prefix + "-" + n + ".md"
  const result = workspaceFile.safeParse({ name, text: markdown })
  return result.success ? result.data : undefined
}

export function deliveryRequested(text: string) {
  const subject = commandText(text)
  return !/(?:不要|不用|无需|禁止|别|请勿).{0,10}(?:生成|文件|导出|下载)/u.test(subject) &&
    /生成|写|交付|创建|给我|输出|帮我做|制作|导出|保存|整理|下载|转换|做成|提供|另存|产出|新建|打包/u.test(subject) &&
    /(?:文件|附件|下载|导出|\.(?:md|txt|csv|tsv|json)\b)/iu.test(subject)
}

// Keep the strict workspace and history formats readable by previous releases.
// Only the latest file lives in the workspace. The independently encrypted
// catalog owns immutable snapshots and has no user-supplied paths.
export class Artifacts {
  private storage: ModelStorage
  constructor(root: string, private member: number) {
    this.storage = new ModelStorage(join(root, "artifacts"))
  }

  private load(doc: Workspace) {
    const raw = this.storage.read(this.member)
    if (!raw) return []
    const { items, owner, pending } = catalog.parse(raw)
    if (owner !== doc.owner) throw new TurnError("文件归属已变化。")
    // If interrupted between the two atomic writes, only a successfully
    // committed reply can publish the staged version. Never infer from a name.
    if (pending && doc.revision > pending.revision) {
      const { item } = pending
      if (doc.rooms.find(r => r.id === item.room)?.messages.some(m =>
        m.requestId === item.request && m.outcome?.evidence === "artifact")) items.push(item)
    }
    const latest = new Map(items.map(item => [item.series, item]))
    const visible = new Set([...latest.values()].filter(item =>
      (doc.rooms.some(r => r.id === item.room) || doc.archive?.includes(item.room)) &&
      doc.files.some(file => file.name === item.name && file.text === item.text)).map(item => item.series))
    return items.filter(item => visible.has(item.series))
  }

  list(doc: Workspace) {
    try { return this.load(doc) } catch { return [] } // Unknown/corrupt catalogs never hide the conversation.
  }

  // Read only the explicit attachment or the last delivered file of this room
  // on a revision request. Do not attach previous files on unrelated turns.
  report(doc: Workspace, room: string, text: string) {
    const subject = commandText(text)
    if (!/(?:上一份|上一个|之前|刚才|这份|上一版|上版|这版|刚生成的|该)(?:[^，。\n]{0,8})(?:报告|简报|周报|纪要|方案)|(?:报告|简报|周报|纪要|方案)(?:里|中|的内容)/u.test(subject)) return
    return this.list(doc).reverse().find(i => i.room === room && /\.md$/i.test(i.name) && /^#[ \t]+/.test(i.text))
  }

  revision(doc: Workspace, room: string, text: string, selected?: string) {
    const subject = commandText(text)
    if (!/(?:修改|修订|改成|改为|改一下|更新|追加|补充|重写|新版|一版|优化|润色|调整|改下|加一|增加|精简|缩短|扩写)/u.test(subject)) return
    if (/(?:不要|不用|无需|禁止|请勿|别再).{0,12}(?:改|文件|导出|生成)/u.test(subject)) return
    const items = this.list(doc).reverse().filter(i => i.room === room)
    if (selected) return items.find(i => i.name === selected)
    const named = items.find(i => subject.includes(i.name))
    if (named) return named
    const report = this.report(doc, room, text)
    if (report) return report
    if (/\.(?:md|txt|csv|tsv|json)\b/iu.test(subject)) return
    const recent = doc.rooms.find(r => r.id === room)?.messages.at(-1)
    if (recent?.requestId === items[0]?.request && /^(?:请)?(?:再|继续|帮我再|把它|把这份)/u.test(subject)) return items[0]
    if (/(?:文件|附件|上一份|上一个|刚才|这份|原稿|上一版|原版|同名|新版)/u.test(subject)) return items[0]
  }

  prepare(doc: Workspace, room: string, request: string, file: FileData, base?: Edition) {
    const items = this.load(doc)
    if (items.some(i => i.request === request)) throw new TurnError("文件请求已处理，请重新发起。")
    const previous = base?.name === file.name ? base : undefined
    const target = doc.files.find(f => f.name.toLowerCase() === file.name.toLowerCase())
    if (target && (!previous || previous.id !== [...items].reverse().find(i => i.series === previous.series)?.id ||
      previous.room !== room || target.text !== previous.text)) throw new TurnError("生成的文件重名，请指定新文件名")
    if (target) target.text = file.text
    else doc.files.push(file)
    const id = randomUUID()
    const item = { ...file, id, request, room, series: previous?.series ?? id, version: (previous?.version ?? 0) + 1 }
    const stage = { version: 1, owner: doc.owner, items, pending: { revision: doc.revision, item } }
    if (items.length >= 512 || Buffer.byteLength(JSON.stringify(stage)) > 1900 * 1024)
      throw new TurnError("成果空间已满，请先整理工作文件。")
    this.storage.write(this.member, stage)
    return id
  }

  // Also prune on upload, before a previously deleted name can be reused.
  reconcile(doc: Workspace) {
    const items = this.load(doc)
    this.storage.write(this.member, { version: 1, owner: doc.owner, items })
    return items
  }
}

export function fileBlocks(items: Edition[], room: string, message: Workspace["rooms"][number]["messages"][number]) {
  if (message.role !== "assistant") return message
  if (message.qrCode) return { ...message, content: { version: 1, blocks: [{ type: "markdown" }, { type: "image", source: "qrCode" }] } }
  if (message.outcome?.evidence !== "artifact") return message
  const item = items.find(i => i.room === room && i.request === message.requestId)
  // Fold only the exact content of this immutable edition. Never hide a mixed answer.
  const body = message.text.trim()
  const fenced = /^```[\w-]*\n([\s\S]*?)\n```$/u.exec(body)
  const duplicate = item && (body === item.text.trim() || (fenced && fenced[1]!.trim() === item.text.trim()))
  return { ...message, duplicateArtifact: duplicate || undefined,
    content: { version: 1, blocks: [{ type: "markdown" }, { type: "file", id: item?.id }] } }
}
