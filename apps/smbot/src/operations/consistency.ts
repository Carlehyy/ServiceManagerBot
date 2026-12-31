import type { Observation } from "./checks.js"

// Count only complete-looking enumerations. Never include the names in the check.
function discrepancies(answer: string) {
  const text = answer.normalize("NFKC").trim()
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
  const errors: { claim: number; actual: number; section: string }[] = []
  for (const [index, { start, claim }] of sections.entries()) {
    const actual = countRows(lines.slice(start, sections[index + 1]?.start))
    if (!actual) return undefined // An outer total or ambiguous section invalidates the partition.
    if (actual !== claim)
      errors.push({ claim, actual, section: sections.length > 1 ? "第 " + (index + 1) + " 段" : "" })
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

export function consistency(
  question: string,
  answer: string,
  prior: string | undefined,
  checks: string[],
  flags: string[],
  observations: Observation[],
) {
  if (answer.length > 64000 || question.length > 32000) return
  const errors = /前\s*[一二两三四五六七八九十\d]+|只列|仅列|最多列|挑出|列举部分/.test(question)
    ? undefined
    : discrepancies(answer)
  if (errors?.length) {
    observations.push({
      kind: "清单数量",
      result: errors
        .map(
          (size) =>
            size.section + "答复声称共 " + size.claim + " 项，实际列出 " + size.actual + " 项，数量不一致",
        )
        .join("。"),
    })
  }
  if (prior && prior.length <= 64000 && /更正|纠正|数错|漏算|算错|说错/.test(answer)) {
    const matches = (discrepancies(prior) ?? []).filter((old) => {
      if (old.section && !answer.replace(/\s/g, "").includes(old.section.replace(/\s/g, ""))) return false
      return new RegExp("(^|\\D)" + old.actual + "(?!\\d)").test(answer.replace(/第\s*\d+\s*段/g, ""))
    })
    if (matches.length === 1) {
      flags.push("主动更正")
      checks.push(
        "本轮更正了同会话上轮" + matches[0]!.section + "的清单总数，保留上轮问题，勿按同一错误重复告警",
      )
    }
  }
  // A subgroup count does not establish the population size. Do not apply
  // simple ratios to weighted progress or assume the actual denominator.
  const q = question.normalize("NFKC")
  const a = answer.normalize("NFKC")
  const subset = q.match(
    /(\d{1,5})\s*(?:名|个|位|人)(?:学生|学员|孩子|儿童|用户|客户|同事|成员|员工|人)?\s*(?:没能|没通过|没有|未能|未完成|未达|未通过|不及格|失败)/,
  )
  if (
    subset &&
    /公平|对比|比较|前后|相比/.test(q) &&
    !/全班|总人数|共计?|全部|一共|仅跟踪|只(?:看|比较|跟踪)|这批|这组/.test(q) &&
    new RegExp("同(?:一)?(?:批|组|样本)\\s*" + subset[1] + "\\s*(?:名|个|位|人)").test(a) &&
    !/若|如果|假设|确认|总人数|全体|仅能|不代表|另行|新增/.test(a)
  ) {
    observations.push({
      kind: "统计口径",
      result: "问题提供的是未达标人数，答复将其用作固定比较组。总体人数未知，可能遗漏新增未达标者",
    })
  }
  return errors !== undefined
}
