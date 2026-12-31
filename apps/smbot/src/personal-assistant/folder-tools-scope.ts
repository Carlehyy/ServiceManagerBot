import { actionScope, commandText } from "./action-scope.js"
import type { FolderEntry } from "./folder-contract.js"
import { TurnError } from "./registry.js"

export const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1)
export const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")))
const extension = /\.(?:txt|md|csv|tsv|json|docx|xlsx|pptx|pdf|png|jpe?g|webp)(?![\w.])/gi

// Quoted paths can identify a target. Only verbs outside quotations can grant operations.
export function folderScope(text: string, readOnly: boolean, selectedPath?: string) {
  // Keep literal file bodies out of both the command and the list of named targets.
  const body = /(?:内容|正文)\s*(?:是|为|如下|：|:)|(?:写入|追加|补充)\s*(?:以下|如下|：|:)/u
    .exec(commandText(text, quote => " ".repeat(quote.length)))
  const request = text.slice(0, body?.index)
  const words = commandText(request).replace(/\s+/gu, "")
    .replace(/(?:删除|新建|创建|生成|复制|恢复|移动|重命名|修改|编辑|覆盖|保存|汇总)(?=\.[a-z]{2,5})/giu, "◇")
  const scope = actionScope(commandText(text))
  const prohibited = /只读|仅(?:供)?(?:查看|浏览|参考)|预览一下|草拟|起草|举例|示例|假设|假如|如果|如何|怎么|能否|是否|可不可以|[?？]|(?:不(?:要|准|得|允许|用|必|需要|能)?|(?<!分)别|请?勿|禁止|拒绝|无需|取消|暂缓|停止).{0,16}(?:生成|导出|恢复|还原|另存|建|复制|拷贝|移|重命名|改|写|更新|删除|存|覆盖|替换|补充|追加|操作|执行)/u
  const inquiry = /吗|么[。！!]*$|有没有|有无|权限|发生了什么|(?:创建|修改|更新|删除|保存|编辑|复制)(?:时间|日期|记录|历史|情况)|已经?(?:删除|修改|移动|生成|创建|保存|复制)/u
  const write = !readOnly && scope === "normal" && !prohibited.test(words) && !inquiry.test(words)
  const summary = /汇总|合计|统计|求和|加总|分组|按列筛选|计算/u.test(words)
  const directory = /(?:建|创建|新建|建立|增加|新增|添加|生成).{0,12}(?:文件夹|目录)(?!里|内|中|下|的)/u.test(words)
  const save = write && /新建|创建|新增|建立|生成|导出|保存|另存|写入|写一份|写个|做一份|建(?:个|一个|文件)|输出到/u.test(words)
  const removeText = /(?:删除|移除|删掉).{0,14}(?:空行|空格|段落|开头|结尾|正文|内容|第.{1,4}[行段列]|最后.{0,3}[行段列])/u.test(words)
  const edit = write && (removeText || /修改(?!时间|日期|文件名)|编辑|更新(?!时间|日期)|改写|覆盖|替换|追加|补充|改成|改为|改动|重写|写回|写入原/u.test(words))
  const preview = /批量|所有|全部|逐个|逐一|每份|每个|覆盖|替换|重写|整份|全文|整个|清空/u.test(words)
    || (request.match(extension)?.length ?? 0) > 1
  const listing = /列出|目录结构|文件名|有哪些|列表|清单|只看名称|大小|版本|修改时间|查找文件|搜索文件/u.test(words)
  const content = /读取|读一下|打开|查看|看一下|看看|内容|正文|包含|检索|搜索|总结|分析|整理|翻译|概括|提取|摘录|对比|比较|解读|解释|润色|检查|说了什么|写了什么/u.test(words)
  const noRead = /(?:别|不(?:要|用|允许|需要)?|禁止|无需|勿).{0,6}(?:读|打开|正文|内容)|(?:只|仅)(?:要|看|查|列出|显示|搜索)*(?:文件名|名称|目录|清单|列表|大小|版本)/u.test(words)
  const read = !noRead && (summary || edit || (content && (!listing || /正文|内容|读取|打开/u.test(words))))
  const names = request.normalize().toLowerCase()
  const [inputs = "", outputs] = names.split(/(?:生成|导出|另存|保存)/u, 2)
  const namedInputs = !!inputs.match(extension)
  // Do not let a shorter basename match the suffix of a named file, e.g. a.txt in ba.txt.
  function named(path: string, namesIn = names) {
    const value = path.normalize().toLowerCase()
    if (!value) return false
    for (let from = namesIn.indexOf(value); from !== -1; from = namesIn.indexOf(value, from + 1)) {
      const before = namesIn.slice(0, from), after = namesIn.slice(from + value.length)
      if (/[\w./-]$/u.test(before) || /^[\w.-]/u.test(after)) continue
      if (/[\p{Script=Han}]$/u.test(before) && !/(?:把|将|到|为|进|在|向|从|和|与|或|及|下|的|里|中|个|份|叫|名|名为|选择|目录|文件|创建|新建|建立|新增|生成|保存|导出|读取|查看|看看|打开|检索|查找|搜索|编辑|修改|更新|补充|追加|写入|替换|覆盖|复制|移动|重命名|删除|恢复|还原|汇总|统计|分析|总结|整理|解读|检查|请|给我|帮我)$/u.test(before)) continue
      return true
    }
    return false
  }

  function checkPath(path: string, chosen?: FolderEntry) {
    if (chosen?.path && path !== chosen.path && !(chosen.directory && path.startsWith(chosen.path + "/")))
      throw new TurnError("请只操作所选文件或目录。")
  }

  // An explicit directory grants a range only for the requested types.
  function range(entry: FolderEntry, chosen?: FolderEntry) {
    if (entry.directory || namedInputs) return false
    const parent = parentOf(entry.path)
    const requested = chosen?.directory || named(parent) || (!parent && /根目录|个人目录|个人工作空间/u.test(words))
    if (!requested) return false
    const suffix = nameOf(entry.path).toLowerCase().split(".").at(-1)!
    if (summary && (suffix === "csv" || suffix === "tsv"))
      return /csv|tsv/iu.test(inputs) ? inputs.includes(suffix) : !namedInputs
    return /所有|全部|全部的|每个|逐个|批量|每份|逐一/u.test(words)
      && (words.toLowerCase().includes(suffix) || /所有文件|全部文件|每个文件|每份文件|所有文本|全部文本/u.test(words))
  }

  function authorize(entry: FolderEntry, chosen: FolderEntry | undefined, unique: () => boolean, change = false) {
    if (change && entry.directory && (namedInputs || /(?:目录|文件夹)(?:里|内|中|下)|所有文件|每个文件/u.test(words)))
      throw new TurnError("本轮只处理目录中的文件，不能操作整个目录。")
    if (chosen?.path === entry.path || !entry.path || range(entry, chosen)) return
    const requested = outputs === undefined ? names : inputs
    if (entry.path.includes("/") && named(entry.path, requested)) return
    if (named(nameOf(entry.path), requested)) {
      if (named(parentOf(entry.path)) || unique()) return
      throw new TurnError("找到多个同名目标，请先选择具体文件或说明完整相对路径。")
    }
    throw new TurnError("请先选择或明确指定本轮要处理的文件或目录。")
  }

  function destination(path: string, chosen?: FolderEntry, source?: string, isDirectory = false) {
    const dir = parentOf(path)
    const home = chosen ? chosen.directory && chosen.path !== source ? chosen.path : parentOf(chosen.path) : ""
    const explicit = named(path)
    if (dir !== home && dir !== parentOf(source ?? "") && !named(dir) && !explicit)
      throw new TurnError("请明确指定目标目录。")
    if (home && dir !== home && !dir && !/根目录/u.test(words))
      throw new TurnError("请在所选目录内保存，或明确指定根目录。")
    const copiedName = source && nameOf(path) === nameOf(source)
    const targets = outputs ?? names
    const specified = named(path, targets) || named(nameOf(path), targets)
    if (!specified && !copiedName && (source || isDirectory || targets.match(extension)))
      throw new TurnError("请明确指定目标文件名。")
    return specified
  }

  const table = summary && (/金额|表格|[ct]sv|分组|合计|求和|按列筛选|加总/iu.test(names) || /\.[ct]sv$/i.test(selectedPath ?? ""))
  const report = /markdown|文本|\.(?:md|txt|json)\b/iu.test(outputs ?? names)
  return {
    enabled: scope !== "none", read, summary: summary && !noRead, save, table,
    mkdir: write && directory, create: save && !directory && (!table || (report && !noRead)),
    edit: edit && !noRead, preview, copy: write && /复制|拷贝/u.test(words),
    move: write && /移动|移到|移至|挪到|搬到|迁移/u.test(words),
    rename: write && /重命名|改名|更名|修改文件名/u.test(words),
    trash: write && !removeText && /删除|移除|删掉|移入回收站/u.test(words),
    restore: write && /恢复|还原|找回/u.test(words),
    checkPath, authorize, destination, namesInput: (path: string) => named(path, inputs),
  }
}
