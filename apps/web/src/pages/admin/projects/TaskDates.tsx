import { RequiredMark } from '@/components/required-mark'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'

export function TaskDates({ start, due, milestone, setStart, setDue }: {
  start: string
  due: string
  milestone: boolean
  setStart: (day: string) => void
  setDue: (day: string) => void
}) {
  const required = milestone || !!start
  return (
    <div className="grid min-w-0 gap-3 min-[380px]:grid-cols-2">
      <Field className="min-w-0">
        <FieldLabel htmlFor="task-start">开始日期</FieldLabel>
        <Input id="task-start" type="date" min="1900-01-01" max="9999-12-31"
          value={start} onChange={(e) => setStart(e.target.value)} />
      </Field>
      <Field className="min-w-0">
        <FieldLabel htmlFor="task-due">截止日期{required && <RequiredMark />}</FieldLabel>
        <Input id="task-due" type="date" min={start || '1900-01-01'} max="9999-12-31"
          required={required} value={due} onChange={(e) => setDue(e.target.value)} />
      </Field>
    </div>
  )
}
