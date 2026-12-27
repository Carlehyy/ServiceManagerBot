import type { KnowledgeDocument } from './memberApi'
import { knowledgeFileProblem } from './memberFlow'

export const sourceName = (doc: KnowledgeDocument) => (doc.manual ? '在线文章' : doc.web ? '网页' : '上传文件')
export const formatName = (doc: KnowledgeDocument) =>
  doc.manual ? 'Markdown' : doc.web ? 'HTML' : doc.name.split('.').pop()?.toUpperCase() || '文件'
export const underFolder = (doc: KnowledgeDocument, folder: string) =>
  !folder || doc.folder === folder || !!doc.folder?.startsWith(folder + '/')
/** 选中目录时显示下一层，并保留用户展开的其他分支。 */
export function expandedFolderPaths(folder: string) {
  const ancestors = ['']
  for (let i = folder.indexOf('/'); i >= 0; i = folder.indexOf('/', i + 1)) {
    ancestors.push(folder.slice(0, i))
  }
  if (folder) ancestors.push(folder)
  return ancestors
}
export function folderTree(docs: KnowledgeDocument[]) {
  const dirs = new Map<string, { name: string; count: number; children: string[] }>()
  dirs.set('', { name: '全部文档', count: docs.length, children: [] })
  for (const doc of docs) {
    let parent = ''
    for (const name of doc.folder?.split('/').filter(Boolean) ?? []) {
      const path = parent ? parent + '/' + name : name
      if (!dirs.has(path)) {
        dirs.set(path, { name, count: 0, children: [] })
        dirs.get(parent)!.children.push(path)
      }
      dirs.get(path)!.count++
      parent = path
    }
  }
  return dirs
}
export function uploadRows(files: File[], target: string, count: number) {
  let reserved = count
  return files.map((file) => {
    const relative = file.webkitRelativePath?.split('/').slice(0, -1) ?? []
    const folder = [...(target ? [target] : []), ...relative].join('/')
    const invalid =
      relative.some((s) => !s || s === '.' || s === '..' || s.trim() !== s || /[\\:*?"<>|\p{Cc}\p{Cf}]/u.test(s)) ||
      Array.from(folder).length > 240
    const problem = invalid ? '目录名称无效或路径过长' : knowledgeFileProblem(file, reserved)
    if (!problem) reserved++
    return { file, folder, problem, done: false, error: '' }
  })
}
export function visibleDocs(
  docs: KnowledgeDocument[],
  folder: string,
  query: string,
  source: string,
  format: string,
  status: string,
  sort: string,
) {
  const result = docs.filter(
    (d) =>
      underFolder(d, folder) &&
      d.name.toLowerCase().includes(query.trim().toLowerCase()) &&
      (!source || sourceName(d) === source) &&
      (!format || formatName(d) === format) &&
      (status === 'available' ? d.searchable : status === 'wiki' ? d.status === 'finalizing' && d.searchable && d.wikiProgress :
        status === 'attention' ? needsAttention(d) : status === 'interrupted' ? interrupted(d) : !status || d.status === status),
  )
  if (sort === 'name') result.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
  else if (sort === 'size') result.sort((a, b) => (b.size ?? 0) - (a.size ?? 0))
  else result.sort((a, b) => (sort === 'old' ? 1 : -1) * (a.updated ?? '').localeCompare(b.updated ?? ''))
  return result
}

/** 浏览时文件夹与文档各列一遍，搜索和筛选则覆盖当前目录的整个子树。 */
export function browseFolder(
  docs: KnowledgeDocument[], target: string, query: string, source: string, format: string, status: string, sort: string, tags: string[] = [],
) {
  const tree = folderTree(docs)
  const folder = tree.has(target) ? target : ''
  const filtering = !!(query.trim() || source || format || status || tags.length)
  const matches = visibleDocs(docs, folder, query, source, format, status, sort)
    .filter(d => !tags.length || (d.tags?.length ? d.tags.some(t => tags.includes(t.id)) : tags.includes('untagged')))
  return {
    tree, folder, filtering,
    children: filtering ? [] : tree.get(folder)!.children,
    visible: filtering ? matches : matches.filter(d => (d.folder ?? '') === folder),
  }
}

export function readableImages(text: string) {
  return text.replace(/!\[([^\]\r\n]{0,200})\]\((?:resource:\/\/[A-Za-z0-9_-]+|figure:[a-f0-9]{64})\)/g,
    (_, alt: string) => alt ? '[图片 · ' + alt + ']' : '[图片]')
}

export type ArticleBlock = { kind: 'text' | 'ocr' | 'caption'; text: string }

export function mergedText(blocks: ArticleBlock[]) {
  // Adjacent retrieval chunks overlap. Strip exact shared lines at the boundary
  // only, preserving repetitions elsewhere in the source.
  const lines: string[] = []
  for (const block of blocks) {
    if (block.kind !== 'text') continue
    const next = block.text.trim().split(/\r?\n/)
    let n = Math.min(60, lines.length, next.length)
    while (n && !next.slice(0, n).every((line, j) => lines[lines.length - n + j] === line)) n--
    if (n === 1 && !next[0]?.includes('](figure:')) n = 0
    if (lines.length && !n) lines.push('')
    lines.push(...next.slice(n))
  }
  return lines.join('\n')
}

export const interrupted = (d: KnowledgeDocument) => d.status === 'failed' || d.status === 'cancelled'
export const needsAttention = (d: KnowledgeDocument) =>
  interrupted(d) || (d.status === 'completed' && d.issue === 'summary' && !d.summaryBusy)

export function parseHint(d: KnowledgeDocument) {
  if (d.status === 'cancelled') return '解析已取消，文档尚未建立可用索引。'
  if (d.status === 'failed') {
    if (d.issue === 'empty') {
      if (d.web) return '未能提取网页正文。请检查网页是否公开、无需登录即可阅读，再重建知识。'
      if (d.manual) return '未能提取文章正文。请编辑文章，补充文字后重新发布。'
      return '未提取到可索引的内容。请检查原件是否有可选中文字。若只有扫描图或图形，请先识别文字或补充文字说明，再上传修订版。'
    }
    if (d.issue === 'file') return '文件可能已加密、损坏或格式不受支持。请检查原件，修复后重新上传。'
    if (d.issue === 'timeout') return '处理超时。请稍后重建，若多次失败，请联系管理员检查解析服务。'
    if (d.issue === 'limit') return '模型服务限流或额度不足。请等待额度恢复后重建，或联系管理员。'
    return d.web ? '请确认网页仍可公开访问，再重建知识。' : d.manual
      ? '文章索引未能建立。请检查已保存的正文后再重建。'
      : '本次未能建立索引。请检查原文件能否正常打开，再重建知识。'
  }
  if (d.status === 'pending') return '已进入解析队列。可以关闭此窗口，稍后在文档列表查看进度。'
  if (d.status === 'processing') return '正在解析内容并建立索引，关闭此窗口不会中断处理。'
  if (d.status === 'finalizing') {
    if (!d.searchable) return '后台任务仍在进行，请稍后查看。'
    if (d.wikiProgress) return '正文已可检索，无需等待 Wiki 生成。'
    return '正文已可检索。可在处理时间线查看后台进度。'
  }
  if (d.status === 'completed' && d.summaryBusy) return '正在生成摘要，正文仍可阅读。'
  if (d.status === 'completed') return d.issue === 'summary' ? '摘要生成失败，正文仍可阅读。编辑者可单独重试或手动修订摘要。' : ''
  return '暂时无法确认解析状态，请刷新文档列表。'
}

// Gallery references identify an image, not a chunk page. Bound the initial
// lookup, then leave manual pagination available for very long documents.
export async function locateFigure<T extends { content: string; more?: boolean }>(
  read: (page: number) => Promise<T>, anchor: string, signal: AbortSignal,
) {
  signal.throwIfAborted()
  const first = await read(1)
  let article = first
  for (let part = 1; ; part++) {
    signal.throwIfAborted()
    if (article.content.includes('](figure:' + anchor + ')')) return { ...article, part }
    if (part >= 6 || !article.more) return { ...first, part: 1 }
    article = await read(part + 1)
  }
}
