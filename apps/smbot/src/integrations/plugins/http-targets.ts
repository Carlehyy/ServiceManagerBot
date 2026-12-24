import { createHash, randomUUID } from "node:crypto"
import { readFileSync, lstatSync, existsSync } from "node:fs"
import { runtimeDataPath } from "../../paths.js"
import { atomicWriteText } from "../../config/atomic-write.js"
import ipaddr from "ipaddr.js"
import { z } from "zod"
import {
  effect,
  method,
  pathTemplate,
  pointer,
  safeKey,
  targetKey,
  strictJson,
  type HttpManifest,
  type HttpTool,
} from "./http-contract.js"

export const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex")
const text = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u)
const fixed = pathTemplate.refine((p) => !p.includes("{"))
const route = z
  .strictObject({
    method,
    path: pathTemplate,
    effect,
    pathParams: z.record(safeKey, z.literal("identifier")).optional(),
    query: z.array(safeKey).optional(),
    body: z.array(pointer).optional(),
    items: z.union([pointer, z.literal("$")]).optional(),
    owner: pointer.optional(),
    outputs: z.array(pointer).min(1),
    success: z.array(z.int().min(200).max(299)).min(1),
    marker: z.strictObject({ path: pointer, equals: z.union([z.boolean(), text, z.number()]) }).optional(),
    permission: text.optional(),
    idempotency: z.boolean().optional(),
  })
  .refine(
    (r) =>
      (r.method === "GET") === (r.effect === "read") && (r.effect === "write" ? !r.items : !r.body && !r.idempotency),
  )
const numericId = z
  .string()
  .regex(/^[1-9][0-9]{0,15}$/)
  .refine((v) => Number.isSafeInteger(+v))
const githubMember = z
  .strictObject({
    username: text,
    createdAt: text,
    subject: numericId,
    login: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/),
    repositories: z
      .array(
        z.strictObject({
          name: z
            .string()
            .regex(/^[a-zA-Z0-9_.-]{1,100}$/)
            .refine((n) => !/^\.+$/.test(n)),
          id: numericId,
          write: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(64),
  })
  .refine((r) => new Set(r.repositories.map((x) => x.name.toLowerCase())).size === r.repositories.length)
export type GithubMember = z.infer<typeof githubMember>
const definition = z
  .strictObject({
    label: text,
    aliases: z.array(text).max(20),
    baseUrl: z
      .string()
      .max(512)
      .regex(/^https:\/\/[a-zA-Z0-9.-]+(?::[1-9]\d{0,4})?(?:\/[A-Za-z0-9_-]+)*$/),
    network: z.enum(["public", "private", "fixture"]),
    cidrs: z.array(text).optional(),
    auth: z.discriminatedUnion("scheme", [
      z.strictObject({ scheme: z.literal("bearer") }),
      z.strictObject({
        scheme: z.literal("apiKey"),
        header: z
          .string()
          .regex(/^X-[A-Za-z0-9-]{1,60}$/i)
          .refine(
            (h) =>
              !/^x-(?:forwarded|real-|http-|original-|rewrite-|host|method-|proxy-|client-ip|remote-|auth-request)/i.test(
                h,
              ),
          ),
      }),
    ]),
    identity: z.union([
      z.strictObject({
        match: z.literal("github"),
        directory: z.array(githubMember).min(1),
        allowWrites: z.boolean().optional(),
        allowIssueBody: z.boolean().optional(),
      }),
      z.strictObject({
        path: fixed,
        subject: pointer,
        tenant: pointer,
        expectedTenant: text,
        permissions: pointer.optional(),
        match: z.enum(["memberUsername", "directory"]),
        directory: z.array(z.strictObject({ username: text, createdAt: text, subject: text })).optional(),
      }),
    ]),
    routes: z.array(route).min(1).max(128),
  })
  .refine((d) => {
    const i = d.identity,
      rows = i.directory ?? []
    if (i.match === "github") {
      const ids = i.directory.flatMap((row) => row.repositories.map((r) => r.id))
      if (
        new Set(ids).size !== ids.length ||
        new Set(i.directory.map((row) => row.login.toLowerCase())).size !== i.directory.length ||
        d.auth.scheme !== "bearer" ||
        (d.network !== "fixture" && (d.network !== "public" || d.baseUrl !== "https://api.github.com"))
      )
        return false
    }
    return (
      (i.match !== "memberUsername") === !!rows.length &&
      new Set(rows.map((r) => r.subject)).size === rows.length &&
      new Set(rows.map((r) => JSON.stringify([r.username, r.createdAt]))).size === rows.length &&
      new Set(d.routes.map((r) => r.method + " " + r.path.replace(/\{\w+\}/g, "{}"))).size === d.routes.length &&
      d.routes.every((r) => !r.permission || (i.match !== "github" && i.permissions))
    )
  })
export const policySchema = z.strictObject({ version: z.literal(1), targets: z.record(targetKey, definition) })
export type Target = z.infer<typeof definition> & {
  github?: GithubMember
  version: string
  endpoint: string
  signal: AbortSignal
}
export function addressAllowed(t: Pick<Target, "network" | "cidrs">, ip: string) {
  if (t.network === "fixture") return ip === "127.0.0.1"
  if (ip === "168.63.129.16") return false
  const parsed = ipaddr.parse(ip)
  if (t.network === "private")
    return (
      ["private", "uniqueLocal"].includes(parsed.range()) &&
      !!t.cidrs?.some((c) => {
        const [net, bits] = ipaddr.parseCIDR(c)
        return net.kind() === parsed.kind() && parsed.match(net, bits)
      })
    )
  return parsed.range() === "unicast" && (parsed.kind() === "ipv4" || /^[23]/.test(parsed.toNormalizedString()))
}
export function ruleFor(t: Target, tool: HttpTool) {
  const r = tool.request,
    s = tool.response
  if (t.identity.match === "github") {
    const refs = r.pathParams
    for (const k of ["login", "repo"] as const) {
      const ref = refs?.[k]
      if (r.path.startsWith("/repos/") && (!ref || !("resource" in ref) || ref.resource !== k)) return
    }
    if (r.method === "POST") {
      const comment = r.path.endsWith("/comments")
      const keys = comment ? ["body"] : ["title", "body"]
      for (const key of keys) {
        const ref = r.body?.[key]
        const field = tool.inputs.find((f) => f.key === key)
        if (
          !ref ||
          !("arg" in ref) ||
          ref.arg !== key ||
          !field ||
          (comment ? !field.verbatim : field.literalRole !== key)
        )
          return
      }
      const expected = comment ? { commentId: "/id" } : { number: "/number" }
      if (hash(s.fields) !== hash(expected)) return
    }
  }
  return t.routes.find(
    (p) =>
      p.method === r.method &&
      p.path === r.path &&
      p.effect === tool.effect &&
      Object.keys(r.pathParams ?? {}).every((k) => p.pathParams?.[k] === "identifier") &&
      Object.keys(r.query ?? {}).every((k) => p.query?.includes(k)) &&
      Object.keys(r.body ?? {}).every((k) => p.body?.includes("/" + k)) &&
      s.items === p.items &&
      Object.values(s.fields).every((k) => p.outputs.includes(k)) &&
      (p.effect === "read" || p.outputs.every((k) => Object.values(s.fields).includes(k))),
  )
}
export class HttpTargets {
  private snapshot = new Map<string, Target>()
  private controllers = new Map<string, AbortController>()
  private fingerprint?: string
  private ledger?: string
  private stamps: Record<string, { version: string; endpoint: string; members?: Record<string, string> }> = {}
  private failed = false
  private names = new Map<string, string[]>()
  constructor(
    readonly enabled = false,
    private file?: string,
    private fixturePorts: readonly number[] = [],
    readonly baseDir?: string,
  ) {
    // Persist only opaque policy generations, never installations or member data.
    if (baseDir) {
      this.ledger = runtimeDataPath(baseDir, "personalPlugins", "isolated") + ".targets.json"
      if (existsSync(this.ledger))
        try {
          this.stamps = z
            .record(
              targetKey,
              z.strictObject({
                version: z.string(),
                endpoint: z.string(),
                members: z.record(z.string(), z.string()).optional(),
              }),
            )
            .parse(strictJson(readFileSync(this.ledger, "utf8")))
        } catch {
          this.stamps = {}
        }
    }
    this.load()
  }
  static fromEnv(env: NodeJS.ProcessEnv, baseDir: string) {
    return new HttpTargets(env.SMBOT_PLUGIN_HTTP_ENABLED === "1", env.SMBOT_PLUGIN_HTTP_TARGETS_FILE, [], baseDir)
  }
  private load() {
    let raw = ""
    try {
      if (this.enabled && this.file) {
        const stat = lstatSync(this.file)
        if (stat.isFile() && stat.size <= 1048576) raw = readFileSync(this.file, "utf8")
      }
    } catch {
      /* unavailable policy */
    }
    if (this.failed || this.fingerprint === raw) return
    const next = new Map<string, Target>(),
      controllers = new Map<string, AbortController>()
    try {
      const { targets } = policySchema.parse(strictJson(raw))
      for (const [key, d] of Object.entries(targets)) {
        const url = new URL(d.baseUrl)
        if (
          (d.identity.match === "github") !== (key === "github") ||
          (d.identity.match !== "github" && url.hostname === "api.github.com")
        )
          throw Error("github target")
        if (
          url.hostname.endsWith(".") ||
          (d.network === "fixture" &&
            (url.hostname !== "127.0.0.1" ||
              !this.fixturePorts.includes(+url.port) ||
              [3111, 4080, 4081, 4082].includes(+url.port))) ||
          (d.network === "private" && (!d.cidrs?.length || d.cidrs.some((c) => !ipaddr.parseCIDR(c))))
        )
          throw Error()
        const old = this.stamps[key]
        const stamp = (previous: string | undefined, value: unknown) => {
          const digest = hash(value)
          return previous?.startsWith(digest + ".") ? previous : digest + "." + randomUUID()
        }
        const identity =
          d.identity.match === "github"
            ? { match: "github", allowWrites: d.identity.allowWrites, allowIssueBody: d.identity.allowIssueBody }
            : d.identity
        const version = stamp(old?.version, { ...d, identity })
        const endpoint = stamp(old?.endpoint, [d.baseUrl, d.network, d.cidrs, d.auth, identity])
        const controller =
          this.snapshot.get(key)?.version === version ? this.controllers.get(key)! : new AbortController()
        controllers.set(key, controller)
        next.set(key, {
          ...d,
          version,
          endpoint,
          signal: controller.signal,
        })
      }
    } catch {
      next.clear()
      controllers.clear()
    }
    const stamps = Object.fromEntries(
      [...next].map(([key, t]) => {
        const members =
          t.identity.match === "github"
            ? Object.fromEntries(
                t.identity.directory.map((row) => {
                  const subject = hash([row.username, row.createdAt])
                  const prior = this.stamps[key]?.members?.[subject]
                  const prefix = hash(row) + "."
                  return [subject, prior?.startsWith(prefix) ? prior : prefix + randomUUID()]
                }),
              )
            : undefined
        return [key, { version: t.version, endpoint: t.endpoint, members }]
      }),
    )
    if (this.ledger && JSON.stringify(stamps) !== JSON.stringify(this.stamps)) {
      try {
        atomicWriteText(this.ledger, JSON.stringify(stamps), 1048576, 0o600)
      } catch {
        this.failed = true
        next.clear()
        controllers.clear()
      }
    }
    this.stamps = stamps
    this.fingerprint = raw
    const previous = this.controllers
    this.snapshot = next
    this.controllers = controllers
    for (const [k, v] of next) this.names.set(k, [v.label, ...v.aliases])
    for (const [k, c] of previous)
      if (c !== controllers.get(k)) {
        c.abort()
      }
  }
  registered(key: string) {
    this.load()
    return this.snapshot.has(key)
  }
  aliases() {
    this.load()
    return Object.fromEntries(this.names)
  }
  resolve(m: HttpManifest, owner?: string) {
    this.load()
    const target = this.snapshot.get(m.target)
    if (!target || target.auth.scheme !== m.auth.scheme || !m.tools.every((tool) => ruleFor(target, tool))) return
    if (target.identity.match !== "github" || owner === undefined) return target
    const github = target.identity.directory.find((row) => JSON.stringify([row.username, row.createdAt]) === owner)
    if (!github) return
    const generation = this.stamps[m.target]?.members?.[hash([github.username, github.createdAt])]
    if (!generation) return
    return {
      ...target,
      identity: { ...target.identity, directory: [github] },
      github,
      version: hash([target.version, generation]),
      endpoint: hash([target.endpoint, generation]),
    }
  }
}
