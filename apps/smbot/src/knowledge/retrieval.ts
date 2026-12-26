export const normalizeQuery = (text: string) => text.normalize("NFKC").replace(/[‐‑‒–—−]/g, "-").replace(/\s+/g, " ").trim()

// Pure identifiers must match a whole token. Free-form questions still use semantic ranking.
export function matcher(query: string) {
  const text = normalizeQuery(query).toLowerCase()
  const series = /^([a-z]{2,24}) 0*(\d{1,16})$/.exec(text)
  const code = /^(?=.*[a-z])(?=.*\d)[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(text)
  const pattern = series ? series[1] + " +0*" + series[2] : code ? text : undefined
  const exact = pattern ? new RegExp("(?<![a-z0-9_-])" + pattern + "(?![a-z0-9_-])", "i") : undefined
  return { strict: !!exact, index: (s: string) => {
    const candidate = normalizeQuery(s).toLowerCase()
    return exact ? candidate.search(exact) : candidate.indexOf(text)
  } }
}
