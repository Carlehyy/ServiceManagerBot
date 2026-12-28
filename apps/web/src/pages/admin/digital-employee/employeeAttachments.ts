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

// Presentation only. Copy, quotes, exports and stored messages keep the original text.
export function displayDeliveryText(text: string, cwd: string | undefined, paths: string[]) {
  if (!cwd || !paths.length || !text.includes(cwd)) return text
  const separator = cwd.startsWith('/') ? '/' : '\\'
  const base = cwd.replace(/[\\/]$/, '') + separator
  let fence = ''
  return text.split('\n').map(line => {
    const marker = line.trimStart().match(/^(`{3,}|~{3,})/)?.[1]
    if (marker) {
      if (!fence) fence = marker
      else if (marker.startsWith(fence) && line.trim() === marker) fence = ''
      return line
    }
    if (fence || !line.includes(base)) return line
    for (const path of paths) {
      const full = base + path.split('/').join(separator)
      line = line.replaceAll(full, (value, index: number, source: string) => {
        if (index && !/[\s，。：“"'（(`【]/.test(source[index - 1]!)) return value
        if (/[a-zA-Z0-9_\\/.-]/.test(source[index + value.length] ?? '')) return value
        return path.split('/').at(-1)!
      })
    }
    return line
  }).join('\n')
}
