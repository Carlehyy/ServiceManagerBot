import type { KnowledgeDocument } from './memberApi'
import { knowledgeFileProblem } from './memberFlow'

export const sourceName = (doc: KnowledgeDocument) => (doc.manual ? '在线文章' : doc.web ? '网页' : '上传文件')
export const formatName = (doc: KnowledgeDocument) =>
  doc.manual ? 'Markdown' : doc.web ? 'HTML' : doc.name.split('.').pop()?.toUpperCase() || '文件'
export const underFolder = (doc: KnowledgeDocument, folder: string) =>
  !folder || doc.folder === folder || !!doc.folder?.startsWith(folder + '/')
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
