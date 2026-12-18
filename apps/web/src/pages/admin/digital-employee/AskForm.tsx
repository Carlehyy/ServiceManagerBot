import { useId, useState, type FormEvent } from 'react'
import { Send } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { RequiredMark } from '@/components/required-mark'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldTitle } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import type { DigitalEmployeeAsk, DigitalEmployeeAskOption } from './digitalEmployeeApi'
import { employeeAskAnswers, employeeAskFieldErrors, employeeAskRequirements, toggleEmployeeOption } from './digitalEmployeeFlow'

const BOOLEAN_OPTIONS: DigitalEmployeeAskOption[] = [
  { value: 'true', label: '是' },
  { value: 'false', label: '否' },
]

export function AskForm({ ask, busy, error, onSubmit }: {
  ask: DigitalEmployeeAsk
  busy: boolean
  error?: string | null
  onSubmit: (answers: string[][]) => void
}) {
  const id = useId()
  const [drafts, setDrafts] = useState<string[][]>(() => ask.questions.map(() => []))
  const [fieldErrors, setFieldErrors] = useState<Record<number, string>>({})

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    const nextErrors = employeeAskFieldErrors(ask.questions, drafts)
    setFieldErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) return
    onSubmit(employeeAskAnswers(ask.questions, drafts))
  }

  return <form className="flex flex-col gap-4" aria-label="回答助手问题" aria-busy={busy} noValidate onSubmit={submit}>
    <div className="flex flex-col gap-0.5">
      <h3 className="text-sm font-medium">需要补充信息</h3>
      {ask.message && <p className="text-sm">{ask.message}</p>}
      <p className="text-xs text-muted-foreground">回答以下 {ask.questions.length} 个问题后，助手会继续当前任务</p>
    </div>
    {ask.questions.length === 0 ? <Alert variant="warning">
      <AlertTitle>问题内容为空</AlertTitle>
      <AlertDescription>请稍后重试，或停止当前任务后重新发送消息</AlertDescription>
    </Alert> : <FieldGroup>
      {ask.questions.map((question, index) => {
        const inputId = `${id}-question-${index}`
        const descriptionId = `${inputId}-description`
        const errorId = `${inputId}-error`
        const fieldError = fieldErrors[index]
        const selected = drafts[index] ?? []
        const options = question.type === 'boolean' ? BOOLEAN_OPTIONS : question.options ?? []
        const stringQuestion = !question.type || question.type === 'string'
        const numericQuestion = question.type === 'number' || question.type === 'integer'
        const multiple = stringQuestion && question.multiSelect === true && options.length > 0
        const singleChoice = question.type === 'boolean' || (stringQuestion && options.length > 0 && !multiple)
        const requirements = employeeAskRequirements(question)
        const details = [question.description, ...requirements].filter(Boolean)
        const describedBy = [details.length > 0 ? descriptionId : '', fieldError ? errorId : ''].filter(Boolean).join(' ') || undefined
        const update = (values: string[]) => {
          setDrafts(current => current.map((value, itemIndex) => itemIndex === index ? values : value))
          setFieldErrors(current => {
            if (current[index] === undefined) return current
            const next = { ...current }
            delete next[index]
            return next
          })
        }
        const common = {
          id: inputId,
          disabled: busy,
          'aria-required': question.required,
          'aria-invalid': fieldError ? true : undefined,
          'aria-describedby': describedBy,
        }

        return <Field key={question.id} data-invalid={fieldError ? true : undefined}>
          {multiple
            ? <FieldTitle id={`${inputId}-label`}>{question.label}{question.required && <RequiredMark />}</FieldTitle>
            : <FieldLabel htmlFor={inputId}>{question.label}{question.required && <RequiredMark />}</FieldLabel>}
          {multiple ? <div
            id={inputId}
            role="group"
            aria-labelledby={`${inputId}-label`}
            aria-required={question.required}
            aria-invalid={fieldError ? true : undefined}
            aria-describedby={describedBy}
            className="flex flex-col gap-3"
          >
            {options.map((option, optionIndex) => {
              const optionId = `${inputId}-option-${optionIndex}`
              const checked = selected.includes(option.value)
              return <Field key={option.value} orientation="horizontal">
                <Checkbox
                  id={optionId}
                  checked={checked}
                  disabled={busy}
                  onCheckedChange={nextChecked => update(toggleEmployeeOption(options, selected, option.value, nextChecked === true))}
                />
                <FieldContent>
                  <FieldLabel htmlFor={optionId}>{option.label}</FieldLabel>
                  {option.description && <FieldDescription>{option.description}</FieldDescription>}
                </FieldContent>
              </Field>
            })}
          </div> : singleChoice ? <Select
            value={selected[0] ?? ''}
            disabled={busy}
            required={question.required}
            onValueChange={value => update([value])}
          >
            <SelectTrigger {...common} className="w-full"><SelectValue placeholder="请选择" /></SelectTrigger>
            <SelectContent><SelectGroup>
              {options.map(option => <SelectItem key={option.value} value={option.value} title={option.description}>{option.label}</SelectItem>)}
            </SelectGroup></SelectContent>
          </Select> : question.type === 'text' ? <Textarea
            {...common}
            required={question.required}
            minLength={question.minLength}
            maxLength={question.maxLength ?? 4000}
            value={selected[0] ?? ''}
            onChange={event => update([event.target.value])}
          /> : <Input
            {...common}
            required={question.required}
            type={numericQuestion ? 'number' : 'text'}
            step={question.type === 'integer' ? 1 : numericQuestion ? 'any' : undefined}
            min={numericQuestion ? question.minimum : undefined}
            max={numericQuestion ? question.maximum : undefined}
            minLength={stringQuestion && !singleChoice ? question.minLength : undefined}
            maxLength={stringQuestion && !singleChoice ? question.maxLength ?? 4000 : undefined}
            inputMode={numericQuestion ? 'decimal' : undefined}
            value={selected[0] ?? ''}
            onChange={event => update([event.target.value])}
          />}
          {details.length > 0 && <FieldDescription id={descriptionId}>{details.join('；')}</FieldDescription>}
          {fieldError && <FieldError id={errorId}>{fieldError}</FieldError>}
        </Field>
      })}
    </FieldGroup>}
    {error && <Alert variant="destructive"><AlertTitle>回答提交失败</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
    {ask.questions.length > 0 && <div className="flex justify-end">
      <Button type="submit" disabled={busy}>
        {busy ? <Spinner data-icon="inline-start" /> : <Send data-icon="inline-start" aria-hidden />}
        提交回答
      </Button>
    </div>}
  </form>
}
