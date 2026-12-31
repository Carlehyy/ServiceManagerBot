import { z } from "zod"

export const chunkSize = 256 * 1024
export const fileLimit = 32 * 1024 * 1024
export const location = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u)
export const exclusionList = z.array(location).max(64)
const id = z.uuid()
const file = { path: location, exclude: exclusionList }
const offset = z.int().min(0).max(fileLimit)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
export const commandLine = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[^\p{Cc}\p{Cf}\u2028\u2029]+$/u)
  .refine((s) => !!s.trim())
export const computerRequest = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("start"), id, command: commandLine, cwd: location }),
  z.strictObject({ op: z.literal("status"), id }),
  z.strictObject({ op: z.literal("cancel"), id }),
  z.strictObject({ op: z.literal("system") }),
  z.strictObject({ op: z.literal("list"), ...file, offset }),
  z.strictObject({ op: z.literal("stat"), ...file }),
  z.strictObject({ op: z.literal("read"), ...file, offset, version: z.string().max(256) }),
  z.strictObject({ op: z.literal("put"), ...file, id, offset, size: offset, data: z.base64().max(349528), digest }),
  z.strictObject({ op: z.literal("abort"), id }),
])
export const computerResult = z.strictObject({
  state: z.enum([
    "running",
    "succeeded",
    "failed",
    "cancelled",
    "timeout",
    "unknown",
    "conflict",
    "denied",
    "busy",
    "changed",
  ]),
  code: z.int().nullable().optional(),
  output: z.string().max(65536).optional(),
  truncated: z.boolean().optional(),
  data: z.base64().max(349528).optional(),
  size: offset.optional(),
  version: z.string().max(256).optional(),
  digest: digest.optional(),
  more: z.boolean().optional(),
  entries: z
    .array(
      z.strictObject({ name: location, directory: z.boolean(), size: z.int().nonnegative(), modified: z.number() }),
    )
    .max(100)
    .optional(),
})
export type ComputerRequest = z.infer<typeof computerRequest>
export type ComputerResult = z.infer<typeof computerResult>
