import * as z from "zod"

import {
  AUTH_KINDS,
  ENVIRONMENT_OPTIONS,
  FREQUENCY_OPTIONS,
  INTEGRATIONS,
  MIN_SECRET,
  PERSON_OPTIONS,
  type IntegrationId,
} from "./data"

const NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/
/** What an OAuth or GitHub App grant leaves in the form. */
export const GRANTED = "granted"

/** An option list's values as the tuple z.enum takes, keeping their type. */
const valuesOf = <T extends string>(options: { value: T }[]) =>
  options.map((option) => option.value) as [T, ...T[]]

/** The connection form's fields, checked in the browser before a connection
 *  is made or saved. The name is held against every other connection's;
 *  create also asks for the credential, which edit leaves to Rotate. */
export function connectionFormSchema({
  integration,
  takenNames,
  needsSecret,
}: {
  integration: IntegrationId
  takenNames: string[]
  needsSecret: boolean
}) {
  const config = INTEGRATIONS[integration]
  const auth = AUTH_KINDS[config.auth]
  const secret = !needsSecret
    ? z.string()
    : auth.renewable
      ? z
          .string()
          .refine(
            (value) => value === GRANTED,
            `授权 ${config.label} 后再继续。`
          )
      : // Checked trimmed, kept as pasted.
        z
          .string()
          .refine(
            (value) => value.trim().length >= MIN_SECRET,
            `请粘贴完整的 ${auth.secret}，至少 ${MIN_SECRET} 个字符。`
          )

  return z.object({
    name: z
      .string()
      .trim()
      .min(1, "请输入连接名称。")
      .regex(NAME_PATTERN, "请使用小写字母、数字和连字符。")
      .refine(
        (name) => !takenNames.includes(name),
        "此名称已被其他连接使用。"
      ),
    environment: z.enum(
      valuesOf(ENVIRONMENT_OPTIONS),
      "请选择环境。"
    ),
    endpoint: z
      .string()
      .trim()
      .min(1, `请添加 ${config.endpointLabel}。`),
    frequency: z.enum(valuesOf(FREQUENCY_OPTIONS), "请选择频率。"),
    ownerId: z.enum(valuesOf(PERSON_OPTIONS), "请选择负责人。"),
    alertOnFailure: z.boolean(),
    secret,
  })
}

export type ConnectionFormValues = z.infer<
  ReturnType<typeof connectionFormSchema>
>
