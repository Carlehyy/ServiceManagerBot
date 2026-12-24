import { useState, type FormEvent } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { RequiredMark } from '@/components/required-mark'
import { DialogContent } from '@/components/dialog-content'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { sharedAppsErrorMessage, updateSharedApp, type SharedApp, type SharedAppField, type SharedAppFieldType } from './sharedAppsApi'
import { FIELD_TYPE_LABELS, formFieldOptions, newFormField } from './sharedAppsFlow'

type FieldDraft = SharedAppField & { optionsText: string }

export function SharedAppBuilderDialog({ app, close, saved }: {
  app: SharedApp
  close: () => void
  saved: (next: SharedApp) => void
}) {
  const [fields, setFields] = useState<FieldDraft[]>(() =>
    app.fields.map(field => ({ ...field, optionsText: field.options?.join('、') ?? '' })))
  const [submitted, setSubmitted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const updateField = (index: number, update: Partial<FieldDraft>) => {
    setFields(current => current.map((field, at) => at === index ? { ...field, ...update } : field))
  }
  const addField = () => {
    setFields(current => [...current, { ...newFormField(app, current), optionsText: '' }])
  }

  const parsed = fields.map(field => formFieldOptions(field.options, field.optionsText))
  const optionErrors = fields.map((field, i) => field.type === 'select' ? parsed[i]!.error : '')
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    setSubmitted(true)
    setError('')
    if (!fields.length || fields.length > 12 || fields.some((field, i) => !field.label.trim() || optionErrors[i])) {
      const target = event.currentTarget
      requestAnimationFrame(() => target.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus())
      return
    }
    setBusy(true)
    try {
      const next = await updateSharedApp({ ...app, fields: fields.map(({ id, label, type, required }, i) => ({
        id, label: label.trim(), type, required, ...(type === 'select' ? { options: parsed[i]!.options } : {}),
      })) })
      saved(next)
      toast.success('表单字段已保存')
    } catch (cause) {
      setError(sharedAppsErrorMessage(cause, '保存失败，请重试'))
    } finally { setBusy(false) }
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) close() }}>
    <DialogContent showCloseButton={!busy} className="flex flex-col overflow-hidden sm:max-w-xl">
      <DialogHeader>
        <DialogTitle className="wrap-anywhere">编辑表单字段 · {app.name}</DialogTitle>
        <DialogDescription>修改字段只影响后续填写，已提交的记录保留原样。</DialogDescription>
      </DialogHeader>
      <form className="flex min-h-0 flex-col gap-4" onSubmit={submit}>
        <FieldGroup className="min-h-0 gap-3 overflow-y-auto p-1" aria-label="应用字段">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium">要收集的信息</p>
            <Button type="button" variant="outline" disabled={busy || fields.length >= 12} onClick={addField}><Plus data-icon="inline-start" />添加字段</Button>
          </div>
          {fields.map((field, index) => <div key={field.id} className="flex min-w-0 flex-col gap-3 border-b pb-3 last:border-0">
            <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-end">
              <Field className="min-w-0 flex-1" data-invalid={submitted && !field.label.trim()}>
                <FieldLabel htmlFor={`shared-app-field-${index}`}>字段名称<RequiredMark /></FieldLabel>
                <Input id={`shared-app-field-${index}`} value={field.label} maxLength={60} disabled={busy}
                  aria-invalid={submitted && !field.label.trim()} aria-describedby={submitted && !field.label.trim() ? `field-error-${index}` : undefined}
                  placeholder="例如：事项内容" onChange={event => updateField(index, { label: event.target.value })} />
                {submitted && !field.label.trim() && <FieldError id={`field-error-${index}`}>请输入字段名称</FieldError>}
              </Field>
              <Field className="sm:w-40">
                <FieldLabel htmlFor={`shared-app-type-${index}`}>回答类型</FieldLabel>
                <Select value={field.type} disabled={busy} onValueChange={value => updateField(index, { type: value as SharedAppFieldType })}>
                  <SelectTrigger id={`shared-app-type-${index}`} className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent position="popper"><SelectGroup>{Object.entries(FIELD_TYPE_LABELS).map(([value, label]) =>
                    <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectGroup></SelectContent>
                </Select>
              </Field>
              <Button type="button" variant="ghost" size="icon-sm" aria-label={`移除字段 ${field.label || index + 1}`}
                disabled={busy || fields.length <= 1} onClick={() => setFields(current => current.filter(item => item.id !== field.id))}><Trash2 aria-hidden /></Button>
            </div>
            {field.type === 'select' && <Field data-invalid={submitted && Boolean(optionErrors[index])}>
              <FieldLabel htmlFor={`shared-app-options-${index}`}>可选内容<RequiredMark /></FieldLabel>
              <Input id={`shared-app-options-${index}`} value={field.optionsText} maxLength={1200} disabled={busy}
                aria-invalid={submitted && Boolean(optionErrors[index])}
                aria-describedby={submitted && optionErrors[index] ? `options-error-${index}` : undefined}
                placeholder="例如：进行中、已完成" onChange={event => updateField(index, { optionsText: event.target.value })} />
              {submitted && optionErrors[index] && <FieldError id={`options-error-${index}`}>{optionErrors[index]}</FieldError>}
              <FieldDescription>用顿号或逗号分隔，填写 2 至 20 个不同选项</FieldDescription>
            </Field>}
            <Field orientation="horizontal" className="items-center">
              <Checkbox id={`shared-app-required-${index}`} checked={field.required} disabled={busy}
                onCheckedChange={checked => updateField(index, { required: checked === true })} />
              <FieldLabel htmlFor={`shared-app-required-${index}`}>必填</FieldLabel>
            </Field>
          </div>)}
        </FieldGroup>
        {error && <Alert variant="destructive"><AlertTitle>保存失败</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={close}>取消</Button>
          <Button type="submit" disabled={busy}>{busy && <Spinner data-icon="inline-start" />}{busy ? '正在保存…' : '保存修改'}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
