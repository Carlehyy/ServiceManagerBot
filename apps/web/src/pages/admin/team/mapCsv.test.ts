import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { defaultMap, configuredRows } from '../map/configured'
import { parseMapAnchor } from '../map/anchors'
import { buildMapSearchEntries } from '../map/search'
import { DetailBody } from '../map/components/DetailDialog'
import { groupHits } from '../map/filter'
import { exportCsv, importCsv, readMapFile, csvLimit, mapEntryChanges } from './mapCsv'

describe('团队地图', () => {
  it('发布前按条目标识区分同规模地图的新增和移除，保留标识的改名不计入', () => {
    const before = defaultMap()
    const candidate = defaultMap()
    const [renamed, replaced] = candidate[0].modules[0].tiles
    renamed.label = '改名后的条目'
    replaced.id = 'new-review-entry'
    expect(mapEntryChanges(before, candidate)).toEqual({ added: 1, removed: 1 })
    expect(mapEntryChanges(before, importCsv(exportCsv(before)))).toEqual({ added: 0, removed: 0 })
  })

  it('模板新增行自动分配标识，重新上传导出的版本保留书签', async () => {
    const row = defaultMap()[0]
    const group = row.modules[0]
    const tile = group.tiles[0]
    const csv = exportCsv([{ ...row, id: '', modules: [{ ...group, id: '', tiles: [
      { ...tile, id: '', keepDetails: false }, { ...tile, id: '', label: '另一个条目', keepDetails: false },
    ] }] }])
    const map = await readMapFile(new File([csv], '新地图.CSV'))
    expect(map).toHaveLength(1)
    expect(map[0].modules).toHaveLength(1)
    const [a, b] = map[0].modules[0].tiles
    expect(a.id).toMatch(/^map-/)
    expect(b.id).not.toBe(a.id)
    expect(await readMapFile(new File([exportCsv(map)], '导出.csv'))).toEqual(map)
  })

  it('上传时拒绝非 CSV、超限文件、错误编码和无效表头', async () => {
    await expect(readMapFile(new File([exportCsv(defaultMap())], '改名.xlsx'))).rejects.toThrow('CSV')
    await expect(readMapFile(new File([new Uint8Array(csvLimit + 1)], '大文件.csv'))).rejects.toThrow('3 MB')
    await expect(readMapFile(new File([new Uint8Array([0xff])], '旧编码.csv'))).rejects.toThrow('UTF-8')
    await expect(readMapFile(new File(['错列'], '缺列.csv'))).rejects.toThrow('第 1 行')
  })

  it('现有 66 个条目导出再导入，保留顺序、详情和旧书签', () => {
    const map = defaultMap()
    const imported = importCsv(exportCsv(map))
    expect(imported).toEqual(map)
    const rows = configuredRows(imported)
    const tiles = rows.flatMap(r => r.lines.flat().flatMap(m => m.tiles))
    expect(tiles).toHaveLength(66)
    expect(tiles.every(t => t.ref.kind !== 'custom')).toBe(true)
    expect(parseMapAnchor('#work-s01', rows)).toEqual({ kind: 'tile', id: 'work-s01' })
  })

  it('改名与移动不改变条目标识，关闭内置详情后不再展示原清单', () => {
    const map = defaultMap()
    const work = map.find(row => row.id === 'work')!
    const tile = work.modules[0].tiles.shift()!
    tile.label = '新名称'
    tile.keepDetails = false
    work.modules[1].tiles.push(tile)
    const rows = configuredRows(importCsv(exportCsv(map)))
    const moved = groupHits('新名称', rows)[0].tiles[0]
    expect(moved.id).toBe('work-s01')
    expect(moved.detail?.path).toContain(work.modules[1].label)
    expect(moved.ref.kind).toBe('custom')
    expect(renderToStaticMarkup(createElement(DetailBody, { tile: moved, onJump: () => {} }))).not.toContain('工作内容（')
  })

  it('名称、路径、详情与两个搜索入口跟随同一个版本，表格转义后可回读', () => {
    const tile = { id: 'task-a', label: '=123', description: '第一段,"说明"\n第二段', keepDetails: false,
      links: [{ label: '手册', url: '/knowledge' }, { label: '网站', url: 'https://example.com/' }] }
    const map = [{ id: 'area', label: '上岗', modules: [{ id: 'group', label: '培训', note: '', tiles: [tile] }] }]
    const csv = exportCsv(map)
    expect(csv).toContain("'=123")
    expect(importCsv(csv)).toEqual(map)
    const rows = configuredRows(importCsv(csv))
    const match = groupHits('第二段', rows)[0].tiles[0]
    expect(match.detail?.path).toBe('上岗 › 培训')
    expect(buildMapSearchEntries(rows).map(e => e.hash)).toEqual(['area', 'task-a'])
    expect(parseMapAnchor('#work-s01', rows)).toBeNull()
    const html = renderToStaticMarkup(createElement(DetailBody, { tile: match, onJump: () => {} }))
    expect(html).toContain('第二段')
    expect(html).toContain('href="/knowledge"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(() => importCsv(csv.replace('/knowledge', 'javascript:alert(1)'))).toThrow('第 2 行')
    expect(() => importCsv(csv.replace('task-a', 'area'))).toThrow('标识重复')
    expect(() => importCsv(csv.replace('分区', '区域'))).toThrow('表头')
  })
})
