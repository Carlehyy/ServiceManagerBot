export type PageText = { page: number; text: string }

export function selectPages(input: string, pages: string[]): PageText[] {
  const numbers = new Set<number>()
  for (const segment of input.split(/[,，]/)) {
    const match = /^\s*(\d+)\s*(?:[-–]\s*(\d+))?\s*$/.exec(segment)
    if (!match) return []
    const start = Number(match[1])
    const end = Number(match[2] ?? start)
    if (!start || end < start || end > pages.length) return []
    for (let i = start; i <= end; i++) {
      if (!pages[i - 1]?.trim()) return []
      numbers.add(i)
    }
  }
  return Array.from(numbers).sort((a,b) => a - b).map(page => ({ page, text: pages[page - 1]! }))
}
