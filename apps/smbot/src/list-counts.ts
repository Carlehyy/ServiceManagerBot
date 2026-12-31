// Count only complete-looking enumerations. Never include the names in the check.
export function discrepancies(answer: string) {
  const text = answer.normalize("NFKC").trimEnd()
  if (
    /示例|举例|部分|节选|省略|其中|如下几|前\s*[一二两三四五六七八九十\d]+|仅列|只列|包括但不限|\.{3}|…|小计|分计|子项/.test(
      text,
    )
  )
    return undefined
  const lines = text.split(/\r?\n/)
  const sections: { start: number; claim: number }[] = []
  let offset = 0
  for (const [start, line] of lines.entries()) {
    if (!/^\s*(?:\||\d{1,4}[.)、]|[-*+]\s)/.test(line)) {
      const matches = [
        ...line.matchAll(
          /(?:共计?|合计|总计|总共|一共|有|加载了|提供了|包含)\s*(\d{1,4})\s*(?:项|种|个|条|款|名)/g,
        ),
      ]
      if (matches.length > 1) return undefined
      if (matches.length) {
        if (sections.length >= 12 || (!sections.length && offset + matches[0]!.index! >= 200))
          return undefined
        sections.push({ start, claim: Number(matches[0]![1]) })
      }
    }
    offset += line.length + 1
  }
  const errors: { claim: number; actual: number; section: string; start: number }[] = []
  for (const [index, { start, claim }] of sections.entries()) {
    const actual = countRows(lines.slice(start, sections[index + 1]?.start))
    if (!actual) return undefined // An outer total or ambiguous section invalidates the partition.
    if (actual !== claim)
      errors.push({ start, claim, actual, section: sections.length > 1 ? "第 " + (index + 1) + " 段" : "" })
  }
  return sections.length ? errors : undefined
}

function countRows(lines: string[]) {
  const items: string[] = []
  // A list of source records and a table of facts extracted from them
  // describe different populations. Only combine groups with the same header.
  let header: string | undefined
  let table = false
  const divider = /^\|(?:\s*:?-{2,}:?\s*\|)+$/
  if (lines.some((line) => /^\s*[-*+]\s+\S/.test(line))) return
  for (const [index, line] of lines.entries()) {
    const row = line.trim()
    if (row.startsWith("|") && divider.test(lines[index + 1]?.trim() ?? "")) {
      const group = row.replace(/\s/g, "")
      if (header && header !== group) return
      header = group
      table = true
      continue
    }
    if (table && divider.test(row)) continue
    if (!row.startsWith("|")) table = false
    if (table) {
      const first = row.split("|")[1]?.trim()
      if (!first) return
      items.push(first)
    }
  }
  const numbered = lines.flatMap((line) => line.match(/^(\d{1,4})[.)、]\s*\S/)?.[1] ?? [])
  if (header && numbered.length) return
  if (!header) {
    if (numbered.some((n, i) => Number(n) !== i + 1)) return
    items.push(...numbered)
  }
  if (items.length < 2 || new Set(items).size !== items.length) return
  return items.length
}
