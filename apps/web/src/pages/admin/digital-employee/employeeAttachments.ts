import { EMPLOYEE_MESSAGE_LIMIT } from '../../../../../smbot/src/admin/employee-quick-input-contract'

const prefix = '附件（工作目录相对路径）：'
const attachment = /^附件（工作目录相对路径）：(附件\/[a-f0-9-]{36}\/[^/\\\r\n]+)$/u

export function withAttachments(text: string, paths: string[]) {
  return paths.length ? [...paths.map(path => prefix + path), text].join('\n') : text
}

export function splitAttachments(value: string) {
  const paths: string[] = []
  const lines = value.split('\n')
  const plain = lines.filter(line => {
    const match = attachment.exec(line)
    if (!match?.[1]) return true
    paths.push(match[1])
    return false
  })
  return { paths, text: plain.join('\n') }
}

/** Only turn workspace-relative Markdown links into download actions. */
export function deliveredFiles(text: string) {
  const paths = new Set<string>()
  let fence = ''
  const prose = text.split('\n').filter(line => {
    const marker = line.trimStart().match(/^(`{3,}|~{3,})/)?.[1]
    if (!marker) return !fence
    if (!fence) fence = marker
    else if (marker.startsWith(fence) && line.trim() === marker) fence = ''
    return false
  }).join('\n').replace(/`+[^\n`]*`+/g, '')
  for (const match of prose.matchAll(/\[[^\]\n]+\]\(([^)\n]+)\)/g)) {
    let path: string
    try { path = decodeURIComponent(match[1]!.trim()).replace(/^\.\//, '') } catch { continue }
    if (path === '相对路径' || path.length > 4096 || /[\\:\x00-\x1f?#]/.test(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..')) continue
    paths.add(path)
  }
  return [...paths]
}

// Delivery paths are normalized to forward slashes on the server.
export function externalLocation(path: string) {
  const drive = /^[a-z]:\//i.test(path)
  if (!drive && !path.startsWith('/')) return
  const last = path.lastIndexOf('/')
  const directory = path.slice(0, Math.max(last, drive ? 3 : 1))
  return { directory: drive ? directory.replaceAll('/', '\\') : directory, name: path.slice(last + 1) }
}

// Preserve the excerpt in the plain-text draft, queue and exported transcript.
export function splitQuote(text: string) {
  const match = /^> 引用 · ([^\n]+?)(?: ⟦([a-f0-9-]{36})⟧)?\n((?:> [^\n]*\n)+)\n/.exec(text)
  return match
    ? { prefix: match[0], author: match[1], id: match[2], excerpt: match[3]!.replace(/^> /gm, '').trim(), body: text.slice(match[0].length) }
    : { prefix: '', body: text }
}

function wordBoundary(before: string, after: string): boolean {
  return /[a-z0-9]$/i.test(before) && /^[a-z0-9]/i.test(after)
}

/** 光标只定位到可见正文，草稿里已有的引用和附件随消息保留。 */
export function insertEmployeeQuickInput(draft: string, content: string, caret?: number) {
  const parts = splitAttachments(draft)
  const quoted = splitQuote(parts.text)
  const position = Math.max(0, Math.min(caret ?? quoted.body.length, quoted.body.length))
  const before = quoted.body.slice(0, position)
  const after = quoted.body.slice(position)
  const inserted = (wordBoundary(before, content) ? ' ' : '') + content + (wordBoundary(content, after) ? ' ' : '')
  const value = withAttachments(quoted.prefix + before + inserted + after, parts.paths)
  const submitted = value.trim()
  if (submitted.length > EMPLOYEE_MESSAGE_LIMIT) return null
  // 编辑器读取原草稿，提交消息则读取去掉首尾空白的版本。
  const metadataChanged = [value, submitted].some(text => {
    const parsed = splitAttachments(text)
    return parsed.paths.length !== parts.paths.length || splitQuote(parsed.text).prefix !== quoted.prefix
  })
  if (metadataChanged) return { error: 'metadata' } as const
  return { value, caret: position + inserted.length }
}

// Presentation only. Copy, quotes, exports and stored messages keep the original text.
export function displayDeliveryText(text: string, cwd: string | undefined, paths: string[], images?: string[]) {
  if (!paths.length || (!images?.length && (!cwd || !text.includes(cwd)))) return text
  const separator = cwd?.startsWith('/') ? '/' : '\\'
  const base = cwd ? cwd.replace(/[\\/]$/, '') + separator : ''
  // 只省略已有同一条回复的图片卡片承接的独立下载行。正文链接、示例与未识别路径原样保留。
  const pictures = new Set(images?.flatMap(path => base && !externalLocation(path)
    ? [path, base.replaceAll('\\', '/') + path] : [path]))
  let fence = ''
  return text.split('\n').map(line => {
    const marker = line.trimStart().match(/^(`{3,}|~{3,})/)?.[1]
    if (marker) {
      if (!fence) fence = marker
      else if (marker.startsWith(fence) && line.trim() === marker) fence = ''
      return line
    }
    if (fence) return line
    const link = pictures.size && /^ {0,3}!?\[下载文件\]\(([^)\n]+)\)\s*$/.exec(line)
    if (link) {
      try {
        const target = decodeURIComponent(link[1]!.trim()).replaceAll('\\', '/').replace(/^\.\//, '')
        if (pictures.has(target)) return undefined
      } catch { return line }
    }
    if (!base || !line.includes(base)) return line
    for (const path of paths) {
      const full = base + path.split('/').join(separator)
      line = line.replaceAll(full, (value, index: number, source: string) => {
        if (index && !/[\s，。：“"'（(`【]/.test(source[index - 1]!)) return value
        if (/[a-zA-Z0-9_\\/.-]/.test(source[index + value.length] ?? '')) return value
        return path.split('/').at(-1)!
      })
    }
    return line
  }).filter(line => line !== undefined).join('\n')
}
