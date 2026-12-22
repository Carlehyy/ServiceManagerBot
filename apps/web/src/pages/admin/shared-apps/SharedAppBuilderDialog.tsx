import { useEffect, useState, type FormEvent } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Spinner } from '@/components/spinner'
import { RequiredMark } from '@/components/required-mark'
import { DialogContent } from '@/components/dialog-content'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import type { SharedApp, SharedAppField, SharedAppFieldType, SharedAppKind } from './sharedAppsApi'
import { FIELD_TYPE_LABELS, parseOptions, SHARED_APP_KIND_LABELS, sharedAppKindLabel } from './sharedAppsFlow'

interface FieldDraft { id: string; label: string; type: SharedAppFieldType; required: boolean; optionsText: string }
interface BuilderDraft { kind: SharedAppKind; name: string; description: string; fields: FieldDraft[] }

const DEFAULT_FIELD: FieldDraft = { id: 'field_1', label: '', type: 'text', required: true, optionsText: '' }
const EMPTY_DRAFT: BuilderDraft = { kind: 'form', name: '', description: '', fields: [DEFAULT_FIELD] }

function toDraft(app?: SharedApp): BuilderDraft {
  if (!app) return { ...EMPTY_DRAFT, fields: [{ ...DEFAULT_FIELD }] }
  return {
    kind: app.kind,
    name: app.name,
    description: app.description,
    fields: app.fields.map(field => ({ ...field, optionsText: field.options?.join('、') ?? '' })),
  }
}

function toFields(fields: FieldDraft[]): SharedAppField[] {
  return fields.map(field => ({
    id: field.id,
    label: field.label.trim(),
    type: field.type,
    required: field.required,
    ...(field.type === 'select' ? { options: parseOptions(field.optionsText).options } : {}),
  }))
}

export function SharedAppBuilderDialog({ open, busy, error, app, onOpenChange, onSave, returnFocusTo }: {
  open: boolean
  busy: boolean
  error: string
  app: SharedApp | null
  onOpenChange: (open: boolean) => void
  onSave: (input: Pick<SharedApp, 'kind' | 'name' | 'description' | 'fields'>) => Promise<void>
  returnFocusTo?: () => HTMLElement | null
}) {
  const [draft, setDraft] = useState<BuilderDraft>(() => toDraft(app ?? undefined))
  const [submitted, setSubmitted] = useState(false)

  useEffect(() => {
    if (!open) return
    setDraft(toDraft(app ?? undefined))
    setSubmitted(false)
  }, [open, app])

  const updateField = (index: number, update: Partial<FieldDraft>) => {
    setDraft(current => ({ ...current, fields: current.fields.map((field, at) => at === index ? { ...field, ...update } : field) }))
  }

  const optionErrors = draft.fields.map(field => field.type === 'select' ? parseOptions(field.optionsText).error : '')
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setSubmitted(true)
    if (busy) return
    const form = event.currentTarget
    const invalid = !draft.name.trim() || draft.name.trim().length > 60 || draft.description.length > 300 ||
      (draft.kind === 'form' && (!draft.fields.length || draft.fields.length > 12 ||
        draft.fields.some((field, i) => !field.label.trim() || field.label.trim().length > 60 || optionErrors[i])))
    if (invalid) {
      requestAnimationFrame(() => {
        const input = form.querySelector<HTMLElement>('[aria-invalid="true"]')
        input?.focus({ preventScroll: true })
        input?.closest('[data-slot="field"]')?.scrollIntoView({ block: 'center' })
      })
      return
    }
    await onSave({
      kind: draft.kind,
      name: draft.name.trim(),
      description: draft.description.trim(),
      fields: draft.kind === 'aihot' ? [] : toFields(draft.fields),
    })
  }

  return <Dialog open={open} onOpenChange={nextOpen => { if (!nextOpen && busy) return; onOpenChange(nextOpen) }}>
    <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col overflow-clip sm:max-w-2xl" showCloseButton={!busy} aria-busy={busy} returnFocusTo={returnFocusTo}>

      <DialogHeader>
        <DialogTitle>{app ? '编辑应用' : '创建轻量应用'}</DialogTitle>
        <DialogDescription>{app
          ? app.kind === 'aihot' ? '修改应用名称和用途说明；共享状态保持不变。' : '修改应用名称、用途和要收集的信息；已经提交的记录保持不变。'
          : '创建自己使用的小工具或资讯页；默认是私人应用，开启共享后平台成员都能使用。'}</DialogDescription>
      </DialogHeader>
      <form onSubmit={event => void submit(event)} noValidate className="flex min-h-0 flex-col gap-4">
        <FieldGroup className="-mx-1 min-h-0 overflow-y-auto overscroll-contain px-1 py-1">
          <Field>
            <FieldLabel>应用类型</FieldLabel>
            {app
              ? <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">{sharedAppKindLabel(app.kind)}</Badge>
                <span className="text-xs text-muted-foreground">应用类型创建后不能修改</span>
              </div>
              : <>
                <ToggleGroup type="single" value={draft.kind} variant="outline" spacing={0} disabled={busy} aria-label="应用类型"
                  onValueChange={value => { if (value === 'form' || value === 'aihot') setDraft(current => ({ ...current, kind: value })) }}>
                  <ToggleGroupItem value="form">{SHARED_APP_KIND_LABELS.form}</ToggleGroupItem>
                  <ToggleGroupItem value="aihot">{SHARED_APP_KIND_LABELS.aihot}</ToggleGroupItem>
                </ToggleGroup>
                <FieldDescription>{draft.kind === 'aihot'
                  ? '在应用内打开 AI Hot 热点资讯页面，不需要配置字段；同样可以开启共享给团队。'
                  : '配置要收集的信息，成员提交并共享记录。'}</FieldDescription>
              </>}
          </Field>
          <Field data-invalid={submitted && !draft.name.trim()}>
            <FieldLabel htmlFor="shared-app-name">应用名称<RequiredMark /></FieldLabel>
            <Input id="shared-app-name" autoFocus value={draft.name} aria-invalid={submitted && !draft.name.trim()}
              aria-describedby={submitted && !draft.name.trim() ? 'app-name-error' : undefined} maxLength={60} disabled={busy}
              placeholder={draft.kind === 'aihot' ? '例如：AI 热点资讯' : '例如：交接事项收集'}
              onChange={event => setDraft(current => ({ ...current, name: event.target.value }))} />
            {submitted && !draft.name.trim() && <FieldError id="app-name-error">请输入应用名称</FieldError>}
          </Field>
          <Field>
            <FieldLabel htmlFor="shared-app-description">用途说明</FieldLabel>
            <Textarea id="shared-app-description" value={draft.description} maxLength={300} disabled={busy}
              placeholder={draft.kind === 'aihot' ? '说明这个资讯页给谁看、什么时候打开' : '说明这个应用用来记录什么'}
              onChange={event => setDraft(current => ({ ...current, description: event.target.value }))} />
            <FieldDescription>用一句话说明什么时候使用</FieldDescription>
          </Field>
          {draft.kind === 'form' && <div className="flex flex-col gap-3" aria-label="应用字段">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-medium">要收集的信息</p>
              <Button type="button" variant="outline" disabled={busy || draft.fields.length >= 12} onClick={() => setDraft(current => ({
                ...current, fields: [...current.fields, { ...DEFAULT_FIELD, id: `field_${current.fields.length + 1}` }],
              }))}><Plus data-icon="inline-start" />添加字段</Button>
            </div>
            {draft.fields.map((field, index) => <div key={index} className="flex min-w-0 flex-col gap-3 border-b pb-3 last:border-0">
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
                  disabled={busy || draft.fields.length <= 1} onClick={() => setDraft(current => ({
                    ...current, fields: current.fields.filter((_, at) => at !== index).map((item, at) => ({ ...item, id: `field_${at + 1}` })),
                  }))}><Trash2 aria-hidden /></Button>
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
          </div>}
        </FieldGroup>
        {error && <Alert variant="destructive"><AlertTitle>保存失败</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>取消</Button>
          <Button type="submit" disabled={busy}>{busy && <Spinner data-icon="inline-start" />}{busy ? '正在保存…' : app ? '保存修改' : '创建应用'}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
