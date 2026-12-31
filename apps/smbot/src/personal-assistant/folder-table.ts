import Papa from "papaparse"
import { TurnError } from "./registry.js"

type Source = { path: string; text: string }
export interface TableOptions {
  groupBy?: string
  sum: string
  filter?: { column: string; value: string; match?: "exact" | "prefix" }
}

function parseTable({ path, text }: Source) {
  if (!/\.[ct]sv$/i.test(path) || text.includes("\0")) throw new TurnError("请选择 CSV 或 TSV 文本文件。")
  const parsed = Papa.parse<string[]>(text, { delimiter: /\.tsv$/i.test(path) ? "\t" : "," })
  if (parsed.errors.length) throw new TurnError("表格存在无法解析的引号或分隔符，请检查后再试。")
  const rows = parsed.data
  // Ignore only the record separator at EOF. Never silently drop an interior row.
  if (/[\r\n]$/.test(text) && rows.at(-1)?.length === 1 && rows.at(-1)?.[0] === "") rows.pop()
  return rows
}

// Quoting protects delimiters. Spreadsheet applications also need formula-like
// text escaped, including when the marker follows whitespace or an invisible character.
function literal(value: string) {
  return /^[\s\p{Cf}]*[=+@＝＋＠－-]/u.test(value) && !/^[+-]?\d+(?:\.\d+)?$/.test(value) ? "'" + value : value
}

function serialize(rows: string[][], delimiter: string) {
  return "\ufeff" + Papa.unparse(rows.map(row => row.map(literal)), { delimiter, newline: "\r\n" })
}

export function safeSpreadsheet(path: string, text: string) {
  if (!/\.[ct]sv$/i.test(path)) return text
  const rows = parseTable({ path, text })
  if (!rows.some(row => row.some(value => literal(value) !== value))) return text
  return serialize(rows, /\.tsv$/i.test(path) ? "\t" : ",")
}

// Add signed decimal strings exactly. The result is returned as a string to
// avoid rounding monetary figures when serializing the tool response.
function amount(raw: string, file: number, line: number) {
  const value = raw.trim()
  if (!/^[+-]?(?:\d{1,30}|\d{1,3}(?:,\d{3}){1,9})(?:\.\d{1,12})?$/.test(value))
    throw new TurnError(`第 ${file} 份表格第 ${line} 行数值为空、格式不明或精度超限，请核对数值列。`)
  const [whole, fraction = ""] = value.replaceAll(",", "").split(".")
  return BigInt(whole + fraction.padEnd(12, "0"))
}

function decimal(value: bigint) {
  const digits = (value < 0n ? -value : value).toString().padStart(13, "0")
  const fraction = digits.slice(-12).replace(/0+$/, "")
  return (value < 0n ? "-" : "") + digits.slice(0, -12) + (fraction ? "." + fraction : "")
}

export function summarizeTable(sources: Source[], options: TableOptions) {
  if (!sources.length) throw new TurnError("请至少选择一份表格。")
  const groups = new Map<string, { count: number; sum: bigint }>()
  let scanned = 0, count = 0, total = 0n
  for (const [i, source] of sources.entries()) {
    const [header, ...rows] = parseTable(source)
    const names = header?.map(value => value.trim())
    if (!names?.length || names.some(h => !h) || new Set(names).size !== names.length)
      throw new TurnError(`第 ${i + 1} 份表格的列名为空或重复，请先整理表头。`)
    function column(name: string) {
      const index = names!.indexOf(name.trim())
      if (index < 0) throw new TurnError(`第 ${i + 1} 份表格缺少指定列，请核对表头。`)
      return index
    }
    const field = column(options.sum)
    const by = options.groupBy === undefined ? undefined : column(options.groupBy)
    const test = options.filter ? column(options.filter.column) : undefined
    for (const [r, row] of rows.entries()) {
      const line = r + 2
      if (row.length !== names.length) throw new TurnError(`第 ${i + 1} 份表格第 ${line} 行列数与表头不符。`)
      scanned++
      if (test !== undefined && options.filter) {
        const { value, match } = options.filter
        if (match === "prefix" ? !row[test]!.startsWith(value) : row[test] !== value) continue
      }
      const key = by === undefined ? "合计" : row[by]!
      const n = amount(row[field]!, i + 1, line)
      const group = groups.get(key) ?? { count: 0, sum: 0n }
      group.count++
      group.sum += n
      groups.set(key, group)
      count++
      total += n
    }
  }
  if (!count) throw new TurnError("没有符合条件的数据行，未生成汇总。")
  const items = Array.from(groups, ([key, group]) => ({ key, count: group.count, sum: decimal(group.sum) }))
  const csv = serialize([
    [options.groupBy ?? "范围", "行数", options.sum + "合计"],
    ...items.map(row => [row.key, String(row.count), row.sum]),
  ], ",")
  return { scanned, count, total: decimal(total), items, csv }
}
