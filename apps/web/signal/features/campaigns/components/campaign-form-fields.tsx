import { type ReactNode } from "react"
import {
  Controller,
  useWatch,
  type RefCallBack,
  type UseFormReturn,
} from "react-hook-form"

import { Button } from "../../../components/ui/button"
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "../../../components/ui/field"
import { Input } from "../../../components/ui/input"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "../../../components/ui/input-group"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../../components/ui/select"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../../../components/ui/tooltip"

import {
  BUDGET_MIN,
  TARGET_MIN,
  type CampaignFormValues,
} from "./campaign-form-schema"
import { formatRoas } from "./campaign-metrics"
import { isConnected, useChannelAccounts } from "./channel-accounts"
import {
  TYPE_LABEL,
  CHANNEL_ORDER,
  CHANNEL_TYPES,
  COUNTRY_ORDER,
  OWNERS,
  STATUS_ORDER,
  typeDefaults,
  type CampaignStatus,
  type CampaignType,
  type Channel,
  type CountryCode,
} from "./data"
import { UI_ICONS } from "./icons"
import { ChannelFace, CountryFace, OwnerFace, StatusFace } from "./value-faces"

/** One Select recipe for every enum: the trigger and rows draw the value face. */
function FaceSelect<T extends string>({
  id,
  label,
  value,
  options,
  face,
  invalid,
  errorId,
  ref,
  onChange,
  onBlur,
}: {
  id: string
  label: string
  value: T
  options: readonly T[]
  face: (value: T) => ReactNode
  invalid: boolean
  /** The message's id, described by the trigger while it shows. */
  errorId: string
  /** The form's handle on the trigger, so a refused save can focus it. */
  ref: RefCallBack
  onChange: (next: T) => void
  onBlur: () => void
}) {
  return (
    <Select
      value={value}
      items={options.map((option) => ({ value: option, label: option }))}
      onValueChange={(next) => {
        const match = options.find((option) => option === next)
        if (match) onChange(match)
      }}
    >
      <SelectTrigger
        ref={ref}
        id={id}
        aria-label={label}
        aria-invalid={invalid}
        aria-describedby={invalid ? errorId : undefined}
        className="w-full"
        onBlur={onBlur}
      >
        <SelectValue>{(current: T) => face(current)}</SelectValue>
      </SelectTrigger>
      <SelectContent align="start" alignItemWithTrigger={false}>
        <SelectGroup>
          {options.map((option) => (
            <SelectItem key={option} value={option}>
              {face(option)}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  )
}

export function CampaignFormFields({
  idPrefix,
  form,
}: {
  idPrefix: string
  form: UseFormReturn<CampaignFormValues>
}) {
  const { control } = form
  const [channel, type] = useWatch({ control, name: ["channel", "type"] })
  const types = CHANNEL_TYPES[channel]
  const defaultTarget = typeDefaults(type).targetRoas
  // A campaign only runs where an ad account is connected, when the page says.
  const accounts = useChannelAccounts()
  const channels = CHANNEL_ORDER.filter((option) =>
    isConnected(accounts, option)
  )

  return (
    <FieldGroup className="gap-5">
      <Controller
        name="name"
        control={control}
        render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid}>
            <FieldLabel htmlFor={`${idPrefix}-name`}>名称</FieldLabel>
            <Input
              {...field}
              id={`${idPrefix}-name`}
              placeholder="转化漏斗 春季发布"
              autoComplete="off"
              aria-invalid={fieldState.invalid}
              aria-describedby={
                fieldState.invalid ? `${idPrefix}-name-error` : undefined
              }
            />
            {fieldState.invalid && (
              <FieldError
                id={`${idPrefix}-name-error`}
                errors={[fieldState.error]}
              />
            )}
          </Field>
        )}
      />

      <div className="grid gap-5 sm:grid-cols-2">
        <Controller
          name="channel"
          control={control}
          render={({ field, fieldState }) => (
            <Field data-invalid={fieldState.invalid}>
              <FieldLabel htmlFor={`${idPrefix}-channel`}>渠道</FieldLabel>
              <FaceSelect<Channel>
                id={`${idPrefix}-channel`}
                label="渠道"
                value={field.value}
                options={channels}
                face={(option) => <ChannelFace channel={option} />}
                invalid={fieldState.invalid}
                errorId={`${idPrefix}-channel-error`}
                ref={field.ref}
                onBlur={field.onBlur}
                onChange={(next) => {
                  field.onChange(next)
                  // A network sells only some audiences; keep the type valid.
                  const allowed = CHANNEL_TYPES[next]
                  if (!allowed.includes(type)) {
                    form.setValue("type", allowed[0], { shouldDirty: true })
                  }
                }}
              />
              {fieldState.invalid && (
                <FieldError
                  id={`${idPrefix}-channel-error`}
                  errors={[fieldState.error]}
                />
              )}
            </Field>
          )}
        />
        <Controller
          name="type"
          control={control}
          render={({ field, fieldState }) => (
            <Field data-invalid={fieldState.invalid}>
              <FieldLabel htmlFor={`${idPrefix}-type`}>类型</FieldLabel>
              <FaceSelect<CampaignType>
                id={`${idPrefix}-type`}
                label="类型"
                value={field.value}
                options={types}
                face={(option) => <span className="truncate">{TYPE_LABEL[option]}</span>}
                invalid={fieldState.invalid}
                errorId={`${idPrefix}-type-error`}
                ref={field.ref}
                onBlur={field.onBlur}
                onChange={field.onChange}
              />
              {fieldState.invalid && (
                <FieldError
                  id={`${idPrefix}-type-error`}
                  errors={[fieldState.error]}
                />
              )}
            </Field>
          )}
        />
      </div>

      <div className="grid gap-5 sm:grid-cols-2">
        <Controller
          name="market"
          control={control}
          render={({ field, fieldState }) => (
            <Field data-invalid={fieldState.invalid}>
              <FieldLabel htmlFor={`${idPrefix}-market`}>市场</FieldLabel>
              <FaceSelect<CountryCode>
                id={`${idPrefix}-market`}
                label="市场"
                value={field.value}
                options={COUNTRY_ORDER}
                face={(code) => <CountryFace code={code} />}
                invalid={fieldState.invalid}
                errorId={`${idPrefix}-market-error`}
                ref={field.ref}
                onBlur={field.onBlur}
                onChange={field.onChange}
              />
              {fieldState.invalid && (
                <FieldError
                  id={`${idPrefix}-market-error`}
                  errors={[fieldState.error]}
                />
              )}
            </Field>
          )}
        />
        <Controller
          name="ownerId"
          control={control}
          render={({ field, fieldState }) => (
            <Field data-invalid={fieldState.invalid}>
              <FieldLabel htmlFor={`${idPrefix}-owner`}>负责人</FieldLabel>
              <FaceSelect<string>
                id={`${idPrefix}-owner`}
                label="负责人"
                value={field.value}
                options={OWNERS.map((owner) => owner.id)}
                face={(ownerId) => <OwnerFace ownerId={ownerId} />}
                invalid={fieldState.invalid}
                errorId={`${idPrefix}-owner-error`}
                ref={field.ref}
                onBlur={field.onBlur}
                onChange={field.onChange}
              />
              {fieldState.invalid && (
                <FieldError
                  id={`${idPrefix}-owner-error`}
                  errors={[fieldState.error]}
                />
              )}
            </Field>
          )}
        />
      </div>

      <Controller
        name="status"
        control={control}
        render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid}>
            <FieldLabel htmlFor={`${idPrefix}-status`}>状态</FieldLabel>
            <FaceSelect<CampaignStatus>
              id={`${idPrefix}-status`}
              label="状态"
              value={field.value}
              options={STATUS_ORDER}
              face={(status) => <StatusFace status={status} />}
              invalid={fieldState.invalid}
              errorId={`${idPrefix}-status-error`}
              ref={field.ref}
              onBlur={field.onBlur}
              onChange={field.onChange}
            />
            {fieldState.invalid ? (
              <FieldError
                id={`${idPrefix}-status-error`}
                errors={[fieldState.error]}
              />
            ) : (
              <FieldDescription>
                学习期内的活动通常需要约五天才能进入稳定投放。
              </FieldDescription>
            )}
          </Field>
        )}
      />

      <div className="grid gap-5 sm:grid-cols-2">
        <Controller
          name="budget"
          control={control}
          render={({ field, fieldState }) => (
            <Field data-invalid={fieldState.invalid}>
              <FieldLabel htmlFor={`${idPrefix}-budget`}>
                30 天预算
              </FieldLabel>
              <InputGroup>
                <InputGroupAddon align="inline-start">
                  <InputGroupText>$</InputGroupText>
                </InputGroupAddon>
                <InputGroupInput
                  {...field}
                  id={`${idPrefix}-budget`}
                  type="number"
                  inputMode="numeric"
                  min={BUDGET_MIN}
                  step={500}
                  aria-invalid={fieldState.invalid}
                  aria-describedby={
                    fieldState.invalid ? `${idPrefix}-budget-error` : undefined
                  }
                  className="tabular-nums"
                />
                <InputGroupAddon align="inline-end">
                  <InputGroupText>USD</InputGroupText>
                </InputGroupAddon>
              </InputGroup>
              {fieldState.invalid && (
                <FieldError
                  id={`${idPrefix}-budget-error`}
                  errors={[fieldState.error]}
                />
              )}
            </Field>
          )}
        />
        <Controller
          name="targetRoas"
          control={control}
          render={({ field, fieldState }) => (
            <Field data-invalid={fieldState.invalid}>
              <div className="flex items-center gap-1">
                <FieldLabel htmlFor={`${idPrefix}-target`}>
                  目标 ROAS
                </FieldLabel>
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label="关于目标 ROAS"
                          // Negative margin: the 24px hit area never grows the label row.
                          className="-my-2 text-muted-foreground"
                        />
                      }
                    >
                      {UI_ICONS.info}
                    </TooltipTrigger>
                    <TooltipContent>
                      留空将使用{TYPE_LABEL[type]}的默认值 {formatRoas(defaultTarget)}
                      .
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </div>
              <InputGroup>
                <InputGroupInput
                  {...field}
                  id={`${idPrefix}-target`}
                  type="number"
                  inputMode="decimal"
                  min={TARGET_MIN}
                  step={0.5}
                  placeholder={String(defaultTarget)}
                  aria-invalid={fieldState.invalid}
                  aria-describedby={
                    fieldState.invalid ? `${idPrefix}-target-error` : undefined
                  }
                  className="tabular-nums"
                />
                <InputGroupAddon align="inline-end">
                  <InputGroupText>x</InputGroupText>
                </InputGroupAddon>
              </InputGroup>
              {fieldState.invalid && (
                <FieldError
                  id={`${idPrefix}-target-error`}
                  errors={[fieldState.error]}
                />
              )}
            </Field>
          )}
        />
      </div>
    </FieldGroup>
  )
}
