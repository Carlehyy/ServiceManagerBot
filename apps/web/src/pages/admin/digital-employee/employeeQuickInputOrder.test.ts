import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EmployeeQuickInputTable } from './EmployeeQuickInputTable'
import { describe, expect, it } from 'vitest'
import { reorderEmployeeQuickInputs } from './employeeQuickInputOrder'

const items = [
  { id: 'a', title: '同名条目', content: '第一份正文' },
  { id: 'b', title: '变更验收', content: '第二份正文' },
  { id: 'c', title: '同名条目', content: '第三份正文' },
  { id: 'd', title: '工单交接', content: '第四份正文' },
]

describe('个人快捷内容排序', () => {
  it('按条目 ID 跨行移动，保留其余条目的相对顺序和原快照', () => {
    expect(reorderEmployeeQuickInputs(items, 'a', 'd')).toEqual([items[1], items[2], items[3], items[0]])
    expect(reorderEmployeeQuickInputs(items, 'c', 'a')).toEqual([items[2], items[0], items[1], items[3]])
    expect(items.map(item => item.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('放回原位、移出列表或条目已不存在时不产生待保存的顺序', () => {
    expect(reorderEmployeeQuickInputs(items, 'a', 'a')).toBeNull()
    expect(reorderEmployeeQuickInputs(items, 'a')).toBeNull()
    expect(reorderEmployeeQuickInputs(items, 'removed', 'b')).toBeNull()
    expect(reorderEmployeeQuickInputs(items, 'a', 'removed')).toBeNull()
  })
})

describe('桌面快捷内容表格', () => {
  it('跨过默认分页长度仍按保存顺序显示全部条目，序号与同名条目的操作目标一致', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ id: 'id-' + i, title: '同名', content: '正文-' + i }))
    const ordered = reorderEmployeeQuickInputs(rows, 'id-11', 'id-0')!
    const html = renderTable(ordered)
    const rendered = html.match(/<tr [^>]*data-row-id=.*?<\/tr>/gs) ?? []
    expect(rendered).toHaveLength(12)
    for (const [index, item] of ordered.entries()) {
      expect(rendered[index]).toContain('data-row-id="' + item.id + '"')
      expect(rendered[index]).toContain('>#' + (index + 1) + '<')
      expect(rendered[index]).toContain('>' + item.content + '<')
      expect(rendered[index]).toContain('操作-' + item.id + '-' + index)
    }
  })

  it('单条和保存期间都不允许重新拖动', () => {
    expect(renderTable(items.slice(0, 1))).toContain('只有一条快捷内容')
    expect(renderTable(items, true)).toMatch(/<button[^>]*aria-label="正在保存"[^>]*disabled/)
    expect(renderTable(items)).toContain('aria-label="拖拽排序"')
  })
})

function renderTable(rows: typeof items, saving = false) {
  return renderToStaticMarkup(createElement(EmployeeQuickInputTable, {
    items: rows, saving, sorting: { handleDragEnd: () => {} },
    actions: (item, index) => '操作-' + item.id + '-' + index,
  }))
}
