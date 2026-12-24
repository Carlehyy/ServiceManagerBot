import * as z from "zod"

import { MIN_SECRET } from "./data"

/** Rotate Credential's one field, checked trimmed and kept as pasted.
 *  `secret` names the credential: "Password", "Restricted key". */
export function credentialSchema(secret: string) {
  return z.object({
    secret: z
      .string()
      .refine(
        (value) => value.trim().length >= MIN_SECRET,
        `请粘贴完整的 ${secret}，至少 ${MIN_SECRET} 个字符。`
      ),
  })
}

export type CredentialValues = z.infer<ReturnType<typeof credentialSchema>>
