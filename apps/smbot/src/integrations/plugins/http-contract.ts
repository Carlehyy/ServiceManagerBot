import { z } from "zod"
import { pluginGroups } from "./groups.js"
export class PluginError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly path?: string,
    readonly code = "plugin_invalid",
  ) {
    super(message)
  }
}
export const common = {
  schemaVersion: z.literal(1),
  group: z.enum(pluginGroups).optional(),
  id: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,47}$/)
    .refine((id) => !["projects", "local", "history", "memory", "xiaoluban"].includes(id)),
  name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u)
    .refine((name) => name !== "小鲁班"),
  description: z.string().trim().min(1).max(240),
  version: z
    .string()
    .regex(/^\d+\.\d+\.\d+$/)
    .max(32),
}
export const names = z
  .array(z.string().regex(/^[a-z][a-z0-9_]{0,23}$/))
  .max(16)
  .refine((items) => new Set(items).size === items.length)
export const skill = z.strictObject({ file: z.literal("SKILL.md"), requires: names })
// JSON.parse validates the grammar. Inspect raw member names as well, before
// duplicate keys (including escape-equivalent spellings) can be collapsed.
export function strictJson(text: string) {
  const parsed = JSON.parse(text)
  const stack: Set<string>[] = []
  for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}\[\]]/g)) {
    if (token === "{" || token === "[") {
      if (stack.push(new Set()) > 24) throw new PluginError("JSON 嵌套过深")
    } else if (token === "}" || token === "]") stack.pop()
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1)),
        keys = stack.at(-1)!
      if (keys.has(key) || ["__proto__", "constructor", "prototype"].includes(key))
        throw new PluginError("JSON 键重复或受限", 400, "plugin.json", "duplicate_key")
      keys.add(key)
    }
  }
  return parsed
}
export const safeKey = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/)
  .refine(
    (k) =>
      !(k in Object.prototype) &&
      !/^(?:host|url|endpoint|authorization|cookie|memberid|userid|owner|tenant|subject|principal|account|installationid|apikey|password|token|accesstoken|secret)$/i.test(
        k.replaceAll("_", ""),
      ),
  )
export const targetKey = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,39}$/)
  .refine((k) => !(k in Object.prototype))
const short = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u)
const scalar = z.union([z.string().max(2048), z.number(), z.boolean()])
export const value = z.union([scalar, z.array(short).max(50)])
export type Values = Record<string, z.infer<typeof value>>
const field = z.strictObject({
  key: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/)
    .refine((k) => !(k in Object.prototype)),
  type: z.enum(["string", "textarea", "secret", "integer", "number", "boolean", "select", "multiSelect"]),
  label: short,
  help: z.string().max(180).optional(),
  required: z.boolean().optional(),
  default: value.optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  minLength: z.int().nonnegative().optional(),
  maxLength: z.int().positive().max(2048).optional(),
  format: z.enum(["identifier", "email", "date"]).optional(),
  options: z.array(short).min(1).max(50).optional(),
  maxItems: z.int().min(1).max(50).optional(),
  visibleWhen: z.strictObject({ key: safeKey, equals: scalar }).optional(),
  verbatim: z.boolean().optional(),
  literalRole: z.enum(["title", "body"]).optional(),
})
export type Field = z.infer<typeof field>
export const identifier = /^[A-Za-z0-9_-]{1,128}$/
export function validator(f: Field): z.ZodType {
  switch (f.type) {
    case "boolean":
      return z.boolean()
    case "number":
    case "integer":
      return (f.type === "integer" ? z.int() : z.number())
        .min(f.min ?? Number.MIN_SAFE_INTEGER)
        .max(f.max ?? Number.MAX_SAFE_INTEGER)
    case "select":
      return z.enum(f.options!)
    case "multiSelect":
      return z
        .array(z.enum(f.options!))
        .min(f.required ? 1 : 0)
        .max(f.maxItems ?? 50)
        .refine((v) => new Set(v).size === v.length)
    case "secret":
      return z.string().regex(/^[!-~]{1,4096}$/)
    default: {
      let s = z
        .string()
        .min(Math.max(1, f.minLength ?? 1))
        .max(f.maxLength ?? 2048)
        .regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\p{Cf}]+$/u)
      if (f.format === "identifier") s = s.regex(identifier)
      if (f.format === "email") s = s.email()
      if (f.format === "date") s = s.date()
      return s
    }
  }
}
export function valuesFor(fields: Field[], input: Record<string, unknown>, config = false) {
  const out: Values = {}
  const fail = (k: string): never => {
    throw new PluginError("请检查字段 " + k, 400, k, "field_invalid")
  }
  if (Object.keys(input).some((k) => !fields.some((f) => f.key === k && f.type !== "secret")))
    fail(config ? "values" : "inputs")
  for (const f of fields) {
    if (f.type === "secret" || (f.visibleWhen && out[f.visibleWhen.key] !== f.visibleWhen.equals)) continue
    const v = Object.hasOwn(input, f.key) ? input[f.key] : f.default
    if (v === undefined && !f.required) continue
    if (!validator(f).safeParse(v).success) fail(f.key)
    out[f.key] = v as Values[string]
  }
  return out
}
function validFields(fs: Field[], args: boolean) {
  const seen = new Map<string, Field>()
  for (const f of fs) {
    if (
      seen.has(f.key) ||
      (f.literalRole && (!args || (f.type !== "string" && f.type !== "textarea") || f.verbatim !== undefined))
    )
      return false
    const text = f.type === "string" || f.type === "textarea",
      multi = f.type === "multiSelect"
    if (f.type === "secret") {
      if (args || !f.required || Object.keys(f).some((k) => !["type", "key", "label", "required"].includes(k)))
        return false
    } else if (!safeKey.safeParse(f.key).success) return false
    if (
      (args && (f.default !== undefined || f.visibleWhen)) ||
      (f.verbatim !== undefined && (!args || !text || !f.required))
    )
      return false
    if (
      (!text && (f.maxLength !== undefined || f.minLength !== undefined || f.format)) ||
      (f.minLength ?? 0) > (f.maxLength ?? 2048)
    )
      return false
    if (
      ((f.min !== undefined || f.max !== undefined) && !["integer", "number"].includes(f.type)) ||
      (f.min ?? -Infinity) > (f.max ?? Infinity)
    )
      return false
    if (
      (multi || f.type === "select") !== !!f.options ||
      (f.options && new Set(f.options).size !== f.options.length) ||
      (!multi && f.maxItems !== undefined)
    )
      return false
    if (f.visibleWhen) {
      const ref = seen.get(f.visibleWhen.key)
      if (!ref || ref.type === "secret" || ref.visibleWhen || !validator(ref).safeParse(f.visibleWhen.equals).success)
        return false
    }
    if (f.default !== undefined && !validator(f).safeParse(f.default).success) return false
    seen.set(f.key, f)
  }
  return true
}
export const pointer = z
  .string()
  .max(256)
  .regex(/^(?:\/[a-zA-Z0-9_-]+){1,6}$/)
  .refine((p) => p.split("/").every((k) => !(k in Object.prototype)))
export const pathTemplate = z
  .string()
  .max(512)
  .regex(/^(?:\/(?:[A-Za-z0-9_-]+|\{[A-Za-z][A-Za-z0-9_]*\})){1,16}$/)
export const method = z.enum(["GET", "POST", "PUT", "PATCH"])
export const effect = z.enum(["read", "write"])
const mapping = z.record(
  safeKey,
  z.union([
    z.strictObject({ resource: z.enum(["login", "repo"]) }),
    z.strictObject({ arg: safeKey }),
    z.strictObject({ config: safeKey }),
    z.strictObject({ const: scalar }),
  ]),
)
export type Mapping = z.infer<typeof mapping>
const tool = z.strictObject({
  name: names.element,
  description: z.string().trim().min(1).max(240),
  effect,
  inputs: z
    .array(field)
    .max(16)
    .refine((fs) => validFields(fs, true)),
  request: z.strictObject({
    method,
    path: pathTemplate,
    pathParams: mapping.optional(),
    query: mapping.optional(),
    body: mapping.optional(),
  }),
  response: z.strictObject({
    items: z.union([pointer, z.literal("$")]).optional(),
    nullable: z.array(pointer).max(16).optional(),
    fields: z.record(safeKey, pointer),
    limit: z.int().min(1).max(50).optional(),
    limitField: safeKey.optional(),
  }),
})
export type HttpTool = z.infer<typeof tool>
const http = {
  ...common,
  schemaVersion: z.literal(2),
  target: targetKey,
  auth: z.strictObject({ scheme: z.enum(["bearer", "apiKey"]), field: field.shape.key }),
  fields: z
    .array(field)
    .min(1)
    .max(24)
    .refine((fs) => validFields(fs, false)),
  tools: z.array(tool).min(1).max(16),
}
export const httpManifest = z
  .discriminatedUnion("kind", [
    z.strictObject({ ...http, kind: z.literal("http") }),
    z.strictObject({ ...http, kind: z.literal("http-skill"), skill }),
  ])
  .superRefine((m, ctx) => {
    const fail = (...path: (string | number)[]) => ctx.addIssue({ code: "custom", path, message: "无效引用或规则冲突" })
    const secrets = m.fields.filter((f) => f.type === "secret")
    if (secrets.length !== 1 || secrets[0]?.key !== m.auth.field) fail("auth", "field")
    const names = new Set(m.tools.map((t) => t.name))
    if (names.size !== m.tools.length) fail("tools")
    if ("skill" in m && (!m.skill.requires.length || m.skill.requires.some((n) => !names.has(n))))
      fail("skill", "requires")
    m.tools.forEach(({ inputs, request: r, response: s, effect }, i) => {
      const roles = inputs.filter((f) => f.literalRole).map((f) => f.literalRole)
      if (
        roles.length &&
        (effect !== "write" || new Set(roles).size !== roles.length || inputs.some((f) => f.verbatim))
      )
        fail("tools", i, "inputs")
      if (s.nullable?.some((k) => effect !== "read" || !Object.values(s.fields).includes(k)))
        fail("tools", i, "response")
      if ((effect === "read") !== (r.method === "GET") || (r.method === "GET" && r.body)) fail("tools", i, "effect")
      const params = Array.from(r.path.matchAll(/\{(\w+)\}/g), (v) => v[1]!)
      if (
        params.length !== Object.keys(r.pathParams ?? {}).length ||
        new Set(params).size !== params.length ||
        params.some((p) => !Object.hasOwn(r.pathParams ?? {}, p))
      )
        fail("tools", i, "request", "pathParams")
      const used = new Set<string>()
      for (const [slot, map] of Object.entries({ pathParams: r.pathParams, query: r.query, body: r.body })) {
        for (const [key, v] of Object.entries(map ?? {})) {
          if ("resource" in v) {
            if (m.target !== "github" || slot !== "pathParams" || key !== v.resource)
              fail("tools", i, "request", slot, key)
            continue
          }
          if ("const" in v) {
            if (slot === "pathParams" && !identifier.test(String(v.const))) fail("tools", i, "request", slot, key)
            continue
          }
          const f = "arg" in v ? inputs.find((a) => a.key === v.arg) : m.fields.find((a) => a.key === v.config)
          if (
            !f ||
            f.type === "secret" ||
            (slot === "pathParams" && (!f.required || f.visibleWhen || f.type === "multiSelect"))
          )
            fail("tools", i, "request", slot, key)
          if ("arg" in v) used.add(v.arg)
        }
      }
      if (
        inputs.some((a) => !used.has(a.key) || (a.verbatim && effect !== "write")) ||
        inputs.filter((a) => a.verbatim).length > 1
      )
        fail("tools", i, "inputs")
      if (
        !Object.keys(s.fields).length ||
        Object.keys(s.fields).length > 32 ||
        (!s.items && (s.limit || s.limitField)) ||
        (s.limitField && !m.fields.some((f) => f.key === s.limitField && f.type === "integer" && (f.min ?? 0) >= 1))
      )
        fail("tools", i, "response")
    })
  })
export type HttpManifest = z.infer<typeof httpManifest>
