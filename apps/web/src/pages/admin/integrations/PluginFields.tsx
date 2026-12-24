import { RequiredMark } from '@/components/required-mark'
import { Field, FieldLabel, FieldDescription, FieldError } from '@/components/ui/field'
import { Checkbox } from '@/components/ui/checkbox'
import { Switch } from '@/components/ui/switch'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import {
  validator,
  type Values,
  type Field as Descriptor,
} from '../../../../../smbot/src/integrations/plugins/http-contract'

export function initialFields(fields: Descriptor[], saved: Values = {}) {
  const values: Values = {}
  for (const f of fields) {
    if (f.type === 'secret') continue
    const v = saved[f.key] ?? f.default ?? (f.type === 'boolean' ? false : undefined)
    if (v !== undefined) values[f.key] = v
  }
  return values
}
function visible(f: Descriptor, values: Values) {
  return !f.visibleWhen || values[f.visibleWhen.key] === f.visibleWhen.equals
}
function problem(f: Descriptor, v: Values[string] | undefined) {
  if (v === undefined) return f.required ? '请填写' + f.label : ''
  if (validator(f).safeParse(v).success) return ''
  if (f.type === 'integer' || f.type === 'number')
    return (
      '请输入' +
      (f.min === undefined ? '' : '不小于 ' + f.min + ' ') +
      (f.max === undefined ? '' : '不大于 ' + f.max + ' ') +
      '的' +
      (f.type === 'integer' ? '整数' : '数值')
    )
  if (f.type === 'multiSelect') return '请选择 1 至 ' + (f.maxItems ?? f.options?.length) + ' 项'
  return '请检查格式和长度，最多 ' + (f.maxLength ?? 2048) + ' 个字符'
}
export function validFields(fields: Descriptor[], values: Values) {
  return fields.every((f) => f.type === 'secret' || !visible(f, values) || !problem(f, values[f.key]))
}
export function PluginFields({
  fields,
  values,
  change,
  busy,
}: {
  fields: Descriptor[]
  values: Values
  change: (v: Values) => void
  busy: boolean
}) {
  return fields.map((f) => {
    if (f.type === 'secret' || !visible(f, values)) return null
    const id = 'config-' + f.key,
      v = values[f.key],
      error = problem(f, v),
      numeric = f.type === 'integer' || f.type === 'number'
    const update = (value: Values[string]) => {
      const next = { ...values, [f.key]: value }
      if (value === '') delete next[f.key]
      change(next)
    }
    const common = { id, disabled: busy, 'aria-invalid': !!error }
    const checked = Array.isArray(v) ? v : []
    return (
      <Field key={f.key} className="min-w-0 wrap-anywhere">
        <FieldLabel htmlFor={id}>
          {f.label}
          {f.required && <RequiredMark />}
        </FieldLabel>
        {f.type === 'select' ? (
          <Select disabled={busy} value={String(v ?? '')} onValueChange={update}>
            <SelectTrigger {...common}>
              <SelectValue placeholder="请选择" />
            </SelectTrigger>
            <SelectContent>
              {f.options?.map((s) => (
                <SelectItem key={s} value={s}>
                  {s}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : f.type === 'multiSelect' ? (
          f.options?.map((s, i) => (
            <div key={s} className="flex items-center gap-2">
              <Checkbox
                id={id + i}
                checked={checked.includes(s)}
                disabled={busy}
                onCheckedChange={(on) => update(on ? [...checked, s] : checked.filter((x) => x !== s))}
              />
              <FieldLabel htmlFor={id + i}>{s}</FieldLabel>
            </div>
          ))
        ) : f.type === 'boolean' ? (
          <Switch {...common} checked={v === true} onCheckedChange={update} />
        ) : f.type === 'textarea' ? (
          <Textarea
            {...common}
            maxLength={f.maxLength ?? 2048}
            value={String(v ?? '')}
            onChange={(e) => update(e.target.value)}
          />
        ) : (
          <Input
            {...common}
            autoComplete="off"
            type={numeric ? 'number' : 'text'}
            min={f.min}
            max={f.max}
            step={f.type === 'integer' ? 1 : 'any'}
            maxLength={f.maxLength ?? 2048}
            value={String(v ?? '')}
            onChange={(e) => update(numeric && e.target.value !== '' ? Number(e.target.value) : e.target.value)}
          />
        )}
        {f.help && <FieldDescription>{f.help}</FieldDescription>}
        {error && <FieldError>{error}</FieldError>}
      </Field>
    )
  })
}
