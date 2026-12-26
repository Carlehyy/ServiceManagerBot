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
      (!status || d.status === status),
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
  return text.replace(/!\[([^\]\r\n]{0,200})\]\(resource:\/\/[A-Za-z0-9_-]+\)/g,
    (_, alt: string) => alt ? '[图片 · ' + alt + ']' : '[图片]')
}
