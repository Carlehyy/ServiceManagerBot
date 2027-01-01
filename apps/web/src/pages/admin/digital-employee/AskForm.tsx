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
import type { DigitalEmployeeAsk, DigitalEmployeeAskOption, DigitalEmployeeAskQuestion } from './digitalEmployeeApi'
import { employeeAskAnswers, employeeAskFieldErrors, employeeCompanionOf, employeeQuestionLabel, employeeAskRequirements, toggleEmployeeOption } from './digitalEmployeeFlow'

const BOOLEAN_OPTIONS: DigitalEmployeeAskOption[] = [
  { value: 'true', label: '是' },
  { value: 'false', label: '否' },
]

/** 多选题组本身不可聚焦，定位题组后把键盘焦点交给第一个真实复选框。 */
export function resolveAskInvalidFocusTarget(questions: DigitalEmployeeAskQuestion[], fieldErrors: Record<number, string>, id: string) {
  const index = questions.findIndex((_, questionIndex) => fieldErrors[questionIndex] !== undefined)
  if (index < 0) return null
  const question = questions[index]!
  const inputId = `${id}-question-${index}`
  const multiple = (!question.type || question.type === 'string') && question.multiSelect === true && (question.options?.length ?? 0) > 0
  return { scrollTargetId: inputId, focusTargetId: multiple ? `${inputId}-option-0` : inputId }
}

export function AskForm({ ask, busy, error, onSubmit }: {
  ask: DigitalEmployeeAsk
  busy: boolean
  error?: string | null
  onSubmit: (answers: string[][], action?: 'decline' | 'cancel') => void
}) {
  const id = useId()
  const [drafts, setDrafts] = useState<string[][]>(() => ask.questions.map(() => []))
  const [fieldErrors, setFieldErrors] = useState<Record<number, string>>({})

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    const nextErrors = employeeAskFieldErrors(ask.questions, drafts, ask.codexAsync)
    setFieldErrors(nextErrors)
    const invalidTarget = resolveAskInvalidFocusTarget(ask.questions, nextErrors, id)
    if (invalidTarget) {
      // 第一个错误之前的布局不变，可在本次提交中直接定位；聚焦不再二次滚动。
      document.getElementById(invalidTarget.scrollTargetId)?.scrollIntoView({ block: 'center', inline: 'nearest' })
      document.getElementById(invalidTarget.focusTargetId)?.focus({ preventScroll: true })
      return
    }
    onSubmit(employeeAskAnswers(ask.questions, drafts))
  }

  return <form className="flex flex-col gap-4" aria-label="回答助手问题" aria-busy={busy} noValidate onSubmit={submit}>
    <div className="flex flex-col gap-0.5">
      <h3 className="text-sm font-medium">需要补充信息</h3>
      {/* 助手随提问附带的说明原样保留，但作为次要文字：不少助手在这里写的是一句固定的英文提示。 */}
      {ask.message && !ask.codexAsync && <p className="text-sm whitespace-pre-wrap break-words text-muted-foreground">{ask.message}</p>}
      <p className="text-sm text-muted-foreground">{ask.codexAsync
        ? '助手仍在工作。可只回答部分问题，请在本轮结束前提交。'
        : `回答以下 ${ask.questions.filter((_, index) => employeeCompanionOf(ask.questions, index) === null).length} 个问题后，助手会继续当前任务`}</p>
    </div>
    {ask.questions.length === 0 ? <Alert variant="warning">
      <AlertTitle>问题内容为空</AlertTitle>
      <AlertDescription>请稍后重试，或停止当前任务后重新发送消息</AlertDescription>
    </Alert> : <FieldGroup>
      {ask.questions.map((question, index) => {
        // 「自定义回答」输入框紧跟在所属的选择题下面，不单独占一个问题。
        if (employeeCompanionOf(ask.questions, index) !== null) return null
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
        const label = employeeQuestionLabel(question)
        const companionIndex = ask.questions.findIndex((_, candidateIndex) => employeeCompanionOf(ask.questions, candidateIndex) === index)
        // minItems=0 不构成有效约束；其余协议说明原样保留。
        const requirements = employeeAskRequirements(question).filter(requirement => requirement !== '至少选择 0 项')
        const details = [question.description, ...requirements].filter(Boolean)
        const describedBy = [details.length > 0 ? descriptionId : '', fieldError ? errorId : ''].filter(Boolean).join(' ') || undefined
        // 改写任意一题的答案：本题用 update，所属的「自定义回答」输入框用 setAnswers(companionIndex, …)。
        const setAnswers = (target: number, values: string[]) => {
          setDrafts(current => current.map((value, itemIndex) => itemIndex === target ? values : value))
          setFieldErrors(current => {
            if (current[target] === undefined) return current
            const next = { ...current }
            delete next[target]
            return next
          })
        }
        const update = (values: string[]) => setAnswers(index, values)
        const common = {
          id: inputId,
          disabled: busy,
          'aria-required': question.required,
          'aria-invalid': fieldError ? true : undefined,
          'aria-describedby': describedBy,
        }

        return <Field key={question.id} data-invalid={fieldError ? true : undefined}>
          {multiple
            ? <FieldTitle id={`${inputId}-label`}>{label}{question.required && <RequiredMark />}</FieldTitle>
            : <FieldLabel className="min-w-0 break-words [overflow-wrap:anywhere]" htmlFor={inputId}>{label}{question.required && <RequiredMark />}</FieldLabel>}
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
            onValueChange={value => {
              update([value])
              // 选了选项就清掉自定义内容：助手规定两者同时有值时只认自定义内容。
              if (companionIndex >= 0 && value) setAnswers(companionIndex, [])
            }}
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
          {companionIndex >= 0 && <Input
            id={`${id}-question-${companionIndex}`}
            disabled={busy}
            aria-label="自定义回答"
            placeholder="其他：自定义回答（优先于选项）"
            maxLength={ask.questions[companionIndex]?.maxLength ?? 4000}
            value={drafts[companionIndex]?.[0] ?? ''}
            onChange={event => {
              const value = event.target.value
              setAnswers(companionIndex, value ? [value] : [])
              if (value) update([])
            }}
          />}
          {fieldError && <FieldError id={errorId}>{fieldError}</FieldError>}
          {details.length > 0 && <FieldDescription id={descriptionId}>{details.join('；')}</FieldDescription>}
        </Field>
      })}
    </FieldGroup>}
    {error && <Alert variant="destructive"><AlertTitle>回答提交失败</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
    {ask.questions.length > 0 && <div className="flex flex-wrap justify-end gap-2">
      {ask.codexAsync && <>
        <Button type="button" variant="ghost" disabled={busy} onClick={() => onSubmit([], 'cancel')}>取消表单</Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => onSubmit([], 'decline')}>拒绝回答</Button>
      </>}
      <Button type="submit" disabled={busy}>
        {busy ? <Spinner data-icon="inline-start" /> : <Send data-icon="inline-start" aria-hidden />}
        提交回答
      </Button>
    </div>}
  </form>
}
