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
