import { memo } from 'react'
import Papa from 'papaparse'
import { TableDialog } from '@/components/ai-content/TableView'
import { AIContent } from '@/components/ai-content/AIContent'
import { SourceCode } from '@/components/ai-content/SourceCode'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'

// Indent tokens without converting identifiers to floats or discarding duplicate keys.
export function formatJson(text: string) {
  if (text.length > 64000) return text
  try { JSON.parse(text) } catch { return text }
  let depth = 0
  let output = ''
  let previous = ''
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[^\s"\[\]{},:]+|\S/g)) {
    const close = token === ']' || token === '}'
    const opened = previous === '[' || previous === '{'
    if (close) depth--
    if ((opened && !close) || previous === ',' || (close && !opened)) output += '\n' + '  '.repeat(depth)
    output += token === ':' ? ': ' : token
    if (token === '[' || token === '{') depth++
    if (depth > 64 || output.length > 256000) return text
    previous = token
  }
  return output
}

export const DocumentText = memo(function DocumentText({ name, text, question }: { name: string; text: string; question?: string }) {
  if (!text) return <p className="text-sm text-muted-foreground">文件为空</p>
  if (text.length <= 131072 && /\.(md|markdown)$/i.test(name)) return <AIContent text={text} question={question} />
  if (/\.json$/i.test(name)) return <SourceCode source={formatJson(text)} language="json" />
  if (/\.(csv|tsv)$/i.test(name)) {
    const { data, errors } = Papa.parse<string[]>(text, {
      delimiter: /\.csv$/i.test(name) ? ',' : '\t', preview: 502, skipEmptyLines: true,
    })
    const [head, ...rows] = data
    if (head?.length && !errors.length) {
      const width = Math.max(...data.map(row => row.length))
      const limit = Math.min(500, Math.floor(5000 / Math.min(width, 80)))
      const limited = rows.length > limit || width > 80
      return <div className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap items-center justify-end gap-1">
          {limited && <span className="mr-auto text-xs text-muted-foreground">
            预览前 {Math.min(limit, rows.length)} 行、{Math.min(80, width)} 列，下载可查看全部数据
          </span>}
          {!!rows.length && <TableDialog rows={limited ? data.slice(0, limit + 1).map(r => r.slice(0, 80)) : data}
            limited={limited} label={limited ? '分析预览' : '分析表格'} />}
        </div>
        <Table>
          <TableHeader><TableRow>{Array.from({ length: Math.min(width, 80) }, (_, i) =>
            <TableHead key={i}>{head[i] || '列 ' + (i + 1)}</TableHead>)}</TableRow></TableHeader>
          <TableBody>{rows.slice(0, limit).map((row, i) => <TableRow key={i}>
            {row.slice(0, 80).map((value, j) => <TableCell key={j} className="whitespace-pre">{value}</TableCell>)}
          </TableRow>)}</TableBody>
        </Table>
      </div>
    }
  }
  return <pre className="whitespace-pre-wrap break-all text-sm">{text}</pre>
})
