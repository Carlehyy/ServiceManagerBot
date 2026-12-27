import Papa from 'papaparse'
import { MAP_BYTES, mapSchema, type TeamMap, type TeamModule } from '../../../../../smbot/src/admin/team-contract'

const header = ['分区', '模块', '条目', '版块介绍', '链接名称', '跳转链接', '模块说明', '保留内置详情', '分区标识', '模块标识', '条目标识']
export const csvLimit = 3 * MAP_BYTES
const newId = () => 'map-' + Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('')

export function mapEntryChanges(current: TeamMap, candidate: TeamMap) {
  const entryIds = (map: TeamMap) => map.flatMap(row => row.modules.flatMap(module => module.tiles.map(tile => tile.id)))
  const before = new Set(entryIds(current))
  const after = new Set(entryIds(candidate))
  return {
    added: [...after].filter(id => !before.has(id)).length,
    removed: [...before].filter(id => !after.has(id)).length,
  }
}

const formula = /^['=+@-]/
export function exportCsv(map: TeamMap): string {
  const rows = map.flatMap(row => row.modules.flatMap(module => module.tiles.map(tile => [
    row.label, module.label, tile.label, tile.description, tile.links.map(link => link.label).join('\n'),
    tile.links.map(link => link.url).join('\n'), module.note, tile.keepDetails ? '是' : '否', row.id, module.id, tile.id,
  ].map(value => formula.test(value) ? "'" + value : value))))
  return '\uFEFF' + Papa.unparse([header, ...rows], { quotes: true })
}

export function downloadCsv(map: TeamMap, filename: string) {
  const url = URL.createObjectURL(new Blob([exportCsv(map)], { type: 'text/csv;charset=utf-8' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename + '.csv'
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function issueText(path: PropertyKey[]): string {
  if (path.includes('links')) return '最多 8 个链接，请填写名称和有效的 HTTP、HTTPS 或站内路径'
  if (path.includes('description')) return '请填写版块介绍，最多 4000 字'
  if (path.includes('note')) return '模块说明最多 120 字'
  if (path.includes('id')) return '标识重复或格式错误，请保留原标识或为新增项留空'
  if (path.at(-1) === 'modules') return '每个分区需要 1 至 40 个模块'
  if (path.at(-1) === 'tiles') return '每个模块需要 1 至 200 个条目'
  if (path.includes('label')) return '请填写名称，最多 80 字'
  return '地图需要 1 至 40 个分区，最多 1000 个条目、1 MB'
}

export async function readMapFile(file: File): Promise<TeamMap> {
  if (!/\.csv$/i.test(file.name)) throw new Error('请选择 CSV 文件')
  if (file.size > csvLimit) throw new Error('CSV 文件不能超过 3 MB')
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  } catch {
    throw new Error('无法读取文件，请另存为 CSV UTF-8 后重试')
  }
  return importCsv(text)
}

export function importCsv(text: string): TeamMap {
  const result = Papa.parse<string[]>(text, { delimiter: ',', skipEmptyLines: true, preview: 1002 })
  const error = result.errors[0]
  if (error) throw new Error('第 ' + ((error.row ?? 0) + 1) + ' 行格式有误，请检查引号和分隔符')
  const [fields, ...records] = result.data
  if (fields?.length !== header.length || fields.some((field, i) => field !== header[i])) throw new Error('第 1 行表头不匹配，请下载 CSV 模板')
  if (!records.length || records.length > 1000) throw new Error('请填写 1 至 1000 个条目')
  const map: TeamMap = []
  const lines = new Map<string, number>()
  const split = (value: string) => value ? value.split(/\r?\n/).map(s => s.trim()) : []
  records.forEach((record, index) => {
    const fail = (reason: string) => { throw new Error('第 ' + (index + 2) + ' 行，' + reason) }
    if (record.length !== header.length) fail('列数与模板不符')
    const [section, group, label, description, names, urls, note, keep, sectionId, moduleId, tileId] =
      record.map(s => s.trim().replace(/^'(?=['=+@-])/, ''))
    if (keep && keep !== '是' && keep !== '否') fail('保留内置详情请填是或否')
    const linkLabels = split(names)
    const addresses = split(urls)
    if (linkLabels.length !== addresses.length) fail('链接名称与地址需要逐行对应')
    const links = addresses.map((url, i) => ({ label: linkLabels[i], url }))
    let row = map.find(r => sectionId ? r.id === sectionId : r.label === section)
    if (!row) {
      row = { id: sectionId || newId(), label: section, modules: [] }
      map.push(row)
    }
    if (row.label !== section) fail('同一分区标识对应多个名称')
    let module: TeamModule | undefined = row.modules.find(m => moduleId ? m.id === moduleId : m.label === group)
    if (!module) {
      module = { id: moduleId || newId(), label: group, note, tiles: [] }
      row.modules.push(module)
    }
    if (module.label !== group || module.note !== note) fail('同一模块的名称或说明不一致')
    lines.set([map.indexOf(row), row.modules.indexOf(module), module.tiles.length].join('/'), index + 2)
    module.tiles.push({ id: tileId || newId(), label, description, links, keepDetails: keep === '是' })
  })
  const parsed = mapSchema.safeParse(map)
  if (parsed.success) return parsed.data
  const path = parsed.error.issues[0].path
  const line = lines.get([path[0], path[2] ?? 0, path[4] ?? 0].join('/'))
  throw new Error((line ? '第 ' + line + ' 行，' : '') + issueText(path))
}
