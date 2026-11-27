
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { DATA_FILE_DEFAULTS } from "../paths.js"

export function faqPath(baseDir: string, configured: string = DATA_FILE_DEFAULTS.faq): string {
  return path.isAbsolute(configured) ? configured : path.join(baseDir, configured)
}

export function loadFaq(baseDir: string, configured: string = DATA_FILE_DEFAULTS.faq): string {
  const p = faqPath(baseDir, configured)
  return existsSync(p) ? readFileSync(p, "utf8") : ""
}

/** 简单按标题/正文关键词抽取 FAQ 段落，供答疑优先检索。 */
export function lookupFaq(markdown: string, question: string, limit = 4): string[] {
  const q = question.trim().toLowerCase()
  if (!q || !markdown.trim()) return []
  const tokens = q.split(/[\s,，。？?、]+/).filter((t) => t.length >= 2)
  const sections = markdown.split(/^#{1,3}\s+/m).map((s) => s.trim()).filter(Boolean)
  const scored = sections.map((sec) => {
    const low = sec.toLowerCase()
    let score = 0
    for (const t of tokens) if (low.includes(t)) score += 1
    return { sec, score }
  }).filter((x) => x.score > 0)
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map((x) => x.sec)
}
