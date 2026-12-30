import type { UniqueIdentifier } from '@dnd-kit/core'
import { arrayMove } from '@dnd-kit/sortable'
import type { EmployeeQuickInput } from '../../../../../smbot/src/admin/employee-quick-input-contract'

export function reorderEmployeeQuickInputs(items: EmployeeQuickInput[], source: UniqueIdentifier, target?: UniqueIdentifier) {
  const from = items.findIndex(item => item.id === source)
  const to = items.findIndex(item => item.id === target)
  if (from < 0 || to < 0 || from === to) return null
  return arrayMove(items, from, to)
}
