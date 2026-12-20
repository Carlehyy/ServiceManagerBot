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
  for (const match of text.matchAll(/\[[^\]\n]+\]\(([^)\n]+)\)/g)) {
    let path: string
    try { path = decodeURIComponent(match[1]!.trim()).replace(/^\.\//, '') } catch { continue }
    if (path.length > 4096 || /[\\:\x00-\x1f?#]/.test(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..')) continue
    paths.add(path)
  }
  return [...paths]
}
