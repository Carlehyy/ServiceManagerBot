import { Badge } from "../../../components/reui/badge"
import { Controller, type Control } from "react-hook-form"

import { Button } from "../../../components/ui/button"
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from "../../../components/ui/field"
import { Input } from "../../../components/ui/input"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../../components/ui/select"
import { Switch } from "../../../components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "../../../components/ui/toggle-group"

import { GRANTED, type ConnectionFormValues } from "./connection-form-schema"
import {
  ALERT_CHANNEL,
  AUTH_KINDS,
  ENVIRONMENT_OPTIONS,
  FREQUENCY_OPTIONS,
  INTEGRATIONS,
  PERSON_OPTIONS,
  RENEW_DAYS,
  VAULT_NAME,
  type IntegrationId,
} from "./data"
import { UI_ICONS } from "./icons"
import { OwnerFace } from "./value-faces"

type FieldsProps = {
  idPrefix: string
  integration: IntegrationId
  control: Control<ConnectionFormValues>
}

function SecretField({ idPrefix, integration, control }: FieldsProps) {
  const config = INTEGRATIONS[integration]
  const auth = AUTH_KINDS[config.auth]
  const errorId = `${idPrefix}-secret-error`

  return (
    <Controller
      name="secret"
      control={control}
      render={({ field, fieldState }) =>
        auth.renewable ? (
          <Field data-invalid={fieldState.invalid}>
            <FieldTitle>授权</FieldTitle>
            <div className="flex flex-wrap items-center gap-2">
              {/* A refused submit lands here; aria-invalid is not a button
                  state, so the message is tied on by description only. */}
              <Button
                ref={field.ref}
                type="button"
                variant="outline"
                onClick={() =>
                  field.onChange(field.value === GRANTED ? "" : GRANTED)
                }
                onBlur={field.onBlur}
                aria-describedby={fieldState.invalid ? errorId : undefined}
              >
                {field.value === GRANTED ? UI_ICONS.unlink : UI_ICONS.link}
                {field.value === GRANTED ? "撤销" : "授权"}
              </Button>
              {field.value === GRANTED ? (
                <Badge variant="success-light">
                  授权给 {config.principal}
                </Badge>
              ) : null}
            </div>
            {fieldState.invalid ? (
              <FieldError id={errorId} errors={[fieldState.error]} />
            ) : (
              <FieldDescription>
                只读 {config.label} 权限，每 {RENEW_DAYS} 天续期。
              </FieldDescription>
            )}
          </Field>
        ) : (
          <Field data-invalid={fieldState.invalid}>
            <FieldLabel htmlFor={`${idPrefix}-secret`}>
              {auth.secret}
            </FieldLabel>
            <Input
              {...field}
              id={`${idPrefix}-secret`}
              type="password"
              aria-invalid={fieldState.invalid}
              aria-describedby={fieldState.invalid ? errorId : undefined}
              autoComplete="new-password"
              spellCheck={false}
              className="font-mono"
            />
            {fieldState.invalid ? (
              <FieldError id={errorId} errors={[fieldState.error]} />
            ) : (
              <FieldDescription>
                登录身份 {config.principal}，保存在 {VAULT_NAME}。
              </FieldDescription>
            )}
          </Field>
        )
      }
    />
  )
}

/** The connection form, shared by the New Connection sheet and the Settings
 *  tab. Create asks for the secret; edit leaves it to Rotate. */
export function ConnectionFormFields({
  idPrefix,
  integration,
  control,
  variant,
}: FieldsProps & { variant: "create" | "edit" }) {
  const config = INTEGRATIONS[integration]

  return (
    <>
      <FieldSet>
        <FieldLegend variant="label">连接</FieldLegend>
        <FieldGroup className="gap-3">
          <Controller
            name="name"
            control={control}
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid}>
                <FieldLabel htmlFor={`${idPrefix}-name`}>名称</FieldLabel>
                <Input
                  {...field}
                  id={`${idPrefix}-name`}
                  aria-invalid={fieldState.invalid}
                  aria-describedby={
                    fieldState.invalid ? `${idPrefix}-name-error` : undefined
                  }
                  placeholder={`${config.label.toLowerCase().replace(/\s+/g, "-")}-production`}
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono"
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
          <Controller
            name="environment"
            control={control}
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid}>
                <FieldLabel id={`${idPrefix}-environment-label`}>
                  环境
                </FieldLabel>
                <ToggleGroup
                  multiple={false}
                  value={[field.value]}
                  onValueChange={(value: string[]) => {
                    const match = ENVIRONMENT_OPTIONS.find(
                      (option) => option.value === value[0]
                    )
                    if (match) field.onChange(match.value)
                  }}
                  variant="outline"
                  size="sm"
                  spacing={0}
                  aria-labelledby={`${idPrefix}-environment-label`}
                  aria-describedby={
                    fieldState.invalid
                      ? `${idPrefix}-environment-error`
                      : undefined
                  }
                  className="w-full"
                >
                  {ENVIRONMENT_OPTIONS.map((option) => (
                    <ToggleGroupItem
                      key={option.value}
                      value={option.value}
                      className="flex-1 text-muted-foreground data-pressed:text-foreground"
                    >
                      {option.label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
                {fieldState.invalid && (
                  <FieldError
                    id={`${idPrefix}-environment-error`}
                    errors={[fieldState.error]}
                  />
                )}
              </Field>
            )}
          />
          <Controller
            name="endpoint"
            control={control}
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid}>
                <FieldLabel htmlFor={`${idPrefix}-endpoint`}>
                  {config.endpointLabel}
                </FieldLabel>
                <Input
                  {...field}
                  id={`${idPrefix}-endpoint`}
                  aria-invalid={fieldState.invalid}
                  aria-describedby={
                    fieldState.invalid
                      ? `${idPrefix}-endpoint-error`
                      : undefined
                  }
                  placeholder={config.endpointHint}
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono"
                />
                {fieldState.invalid && (
                  <FieldError
                    id={`${idPrefix}-endpoint-error`}
                    errors={[fieldState.error]}
                  />
                )}
              </Field>
            )}
          />
          {variant === "create" ? (
            <SecretField
              idPrefix={idPrefix}
              integration={integration}
              control={control}
            />
          ) : null}
        </FieldGroup>
      </FieldSet>

      <FieldSet>
        <FieldLegend variant="label">同步</FieldLegend>
        <FieldGroup className="gap-3">
          <div className="grid gap-3 min-[360px]:grid-cols-2">
            <Controller
              name="frequency"
              control={control}
              render={({ field, fieldState }) => (
                <Field data-invalid={fieldState.invalid}>
                  <FieldLabel htmlFor={`${idPrefix}-frequency`}>
                    频率
                  </FieldLabel>
                  <Select
                    value={field.value}
                    items={FREQUENCY_OPTIONS}
                    onValueChange={(next) => {
                      const match = FREQUENCY_OPTIONS.find(
                        (option) => option.value === next
                      )
                      if (match) field.onChange(match.value)
                    }}
                  >
                    <SelectTrigger
                      ref={field.ref}
                      id={`${idPrefix}-frequency`}
                      className="w-full"
                      onBlur={field.onBlur}
                      aria-invalid={fieldState.invalid}
                      aria-describedby={
                        fieldState.invalid
                          ? `${idPrefix}-frequency-error`
                          : undefined
                      }
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="start" alignItemWithTrigger={false}>
                      <SelectGroup>
                        {FREQUENCY_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                  {fieldState.invalid && (
                    <FieldError
                      id={`${idPrefix}-frequency-error`}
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
                  <Select
                    value={field.value}
                    items={PERSON_OPTIONS}
                    onValueChange={(next) => {
                      const match = PERSON_OPTIONS.find(
                        (option) => option.value === next
                      )
                      if (match) field.onChange(match.value)
                    }}
                  >
                    <SelectTrigger
                      ref={field.ref}
                      id={`${idPrefix}-owner`}
                      className="w-full"
                      onBlur={field.onBlur}
                      aria-invalid={fieldState.invalid}
                      aria-describedby={
                        fieldState.invalid
                          ? `${idPrefix}-owner-error`
                          : undefined
                      }
                    >
                      <SelectValue>
                        <OwnerFace ownerId={field.value} />
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent align="start" alignItemWithTrigger={false}>
                      <SelectGroup>
                        {PERSON_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            <OwnerFace ownerId={option.value} />
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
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
            name="alertOnFailure"
            control={control}
            render={({ field }) => (
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldLabel htmlFor={`${idPrefix}-alerts`}>
                    失败时告警
                  </FieldLabel>
                  <FieldDescription>
                    通知 {ALERT_CHANNEL} （连续三次运行失败后）。
                  </FieldDescription>
                </FieldContent>
                <Switch
                  ref={field.ref}
                  id={`${idPrefix}-alerts`}
                  size="sm"
                  checked={field.value}
                  onCheckedChange={(checked) => field.onChange(checked)}
                  onBlur={field.onBlur}
                />
              </Field>
            )}
          />
        </FieldGroup>
      </FieldSet>
    </>
  )
}
