import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { APP_CATEGORIES, isAppCategory, type AppCategory } from '../../../../../smbot/src/admin/shared-app-categories'

export function AppCategorySelect({ id, label, value, disabled, compact, onChange }: {
  id?: string
  label: string
  value: AppCategory
  disabled?: boolean
  compact?: boolean
  onChange: (category: AppCategory) => void
}) {
  return <Select disabled={disabled} value={value} onValueChange={next => { if (isAppCategory(next)) onChange(next) }}>
    <SelectTrigger id={id} aria-label={label} size={compact ? 'sm' : 'default'}><SelectValue /></SelectTrigger>
    <SelectContent><SelectGroup><CategoryOptions /></SelectGroup></SelectContent>
  </Select>
}

export function CategoryOptions() {
  return Object.entries(APP_CATEGORIES).map(([key, label]) => <SelectItem key={key} value={key}>{label}</SelectItem>)
}
