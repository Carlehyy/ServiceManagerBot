import { githubAccess, httpFailure, UpstreamError } from "./github.js"
import { request } from "node:https"
import { lookup } from "node:dns/promises"
import { randomUUID } from "node:crypto"
import { TurnError, type Scope } from "../../personal-assistant/registry.js"
import {
  identifier,
  strictJson,
  valuesFor,
  type HttpTool,
  type HttpManifest,
  type Mapping,
  type Values,
} from "./http-contract.js"
import { addressAllowed, ruleFor, type Target, type HttpTargets } from "./http-targets.js"
import type { Identity, Installation } from "./service.js"

const invalid = (): never => {
  throw new TurnError("业务系统返回内容不符合授权范围，未使用结果。")
}
function pick(input: unknown, path: string) {
  let v: unknown = input
  for (const k of path.slice(1).split("/")) {
    if (!v || typeof v !== "object" || !Object.hasOwn(v, k)) return invalid()
    v = (v as Record<string, unknown>)[k]
  }
  return v
}
export function buildRequest(tool: HttpTool, values: Values, input: Record<string, unknown>, target?: Target) {
  const args = valuesFor(tool.inputs, input)
  const bind = (mapping: Mapping = {}) => {
    const data: Values = {}
    for (const [name, source] of Object.entries(mapping)) {
      const v =
        "resource" in source
          ? source.resource === "login"
            ? (target?.github?.login ?? "demo")
            : values.repository
          : "arg" in source
            ? args[source.arg]
            : "config" in source
              ? values[source.config]
              : source.const
      if (v !== undefined) data[name] = v
    }
    return data
  }
  const r = tool.request
  const params = bind(r.pathParams)
  const path = r.path.replace(/\{(\w+)\}/g, (_, key) => {
    const v = params[key]
    if (
      v === undefined ||
      (!(key === "repo" && target?.github?.repositories.some((r) => r.name === v)) && !identifier.test(String(v)))
    )
      throw new TurnError("请提供有效的业务编号。")
    return encodeURIComponent(String(v))
  })
  const query = bind(r.query),
    body = r.body ? bind(r.body) : undefined
  const req = { method: r.method, path, query, body }
  if (Buffer.byteLength(JSON.stringify(req)) > 65536) throw new TurnError("请求过大，请缩短输入。")
  return req
}
export function project(
  target: Target,
  tool: HttpTool,
  values: Values,
  data: unknown,
  subject: string,
  secret: string,
  hasNext?: boolean,
) {
  const rule = ruleFor(target, tool)
  if (!rule || (rule.marker && pick(data, rule.marker.path) !== rule.marker.equals)) return invalid()
  const s = tool.response
  const rows = s.items === "$" ? data : s.items ? pick(data, s.items) : [data]
  if (!Array.isArray(rows) || (rule.owner && rows.some((r) => pick(r, rule.owner!) !== subject))) return invalid()
  const limit = Math.min(50, s.limit ?? 50, s.limitField ? Number(values[s.limitField] ?? 50) : 50)
  const result = rows.slice(0, limit).map((row) =>
    Object.fromEntries(
      Object.entries(s.fields).map(([key, path]) => {
        const v = pick(row, path)
        if (v === null && s.nullable?.includes(path) && tool.effect === "read") return [key, null]
        if (
          !["string", "boolean", "number"].includes(typeof v) ||
          (typeof v === "number" && !Number.isFinite(v)) ||
          (typeof v === "string" && (v.includes(secret) || (!v.trim() && tool.effect === "write")))
        )
          return invalid()
        return [key, v]
      }),
    ),
  )
  const text = JSON.stringify(
    s.items ? { items: result, truncated: rows.length > limit, ...(hasNext !== undefined && { hasNext }) } : result[0],
  )
  if (text.includes(secret) || Buffer.byteLength(text) > 16384) return invalid()
  return text
}
export type Connection = {
  targets: HttpTargets
  target: Target
  member: Identity
  item: Installation
  manifest: HttpManifest
  scope: Scope
}
const active = new Map<string, number>()
let total = 0
export async function executeHttp(
  c: Connection,
  operation?: { tool: HttpTool; request: ReturnType<typeof buildRequest>; planId?: string },
) {
  const { targets, target: t, member, item, manifest: m, scope } = c
  const key = member.id + "." + item.id,
    count = active.get(key) ?? 0
  if (count >= 2 || total >= 16) throw new TurnError("业务服务繁忙，请稍后再试。")
  const secret = item.secrets?.[m.auth.field]
  if (!secret || item.endpoint !== t.endpoint || scope.memberId !== member.id)
    throw new TurnError("请重新配置个人凭据。")
  const id = operation?.planId ?? randomUUID()
  const controller = new AbortController()
  const signal = AbortSignal.any([
    scope.signal,
    t.signal,
    controller.signal,
    AbortSignal.timeout(operation ? 15000 : 8000),
  ])
  function check() {
    scope.check()
    if (targets.resolve(m, member.owner)?.version !== t.version) throw new TurnError("目标授权已更新，请重新检查。")
    signal.throwIfAborted()
  }
  const poll = setInterval(() => {
    try {
      check()
    } catch {
      controller.abort()
    }
  }, 200)
  const auth = t.auth.scheme === "bearer" ? { Authorization: "Bearer " + secret } : { [t.auth.header]: secret }
  let hasNext: boolean | undefined
  let sent = false
  async function send(req: ReturnType<typeof buildRequest>, success: number[], business = false, idem = false) {
    check()
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(business ? 15000 : 8000)])
    const url = new URL(t.baseUrl + req.path)
    for (const [k, v] of Object.entries(req.query))
      for (const val of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(val))
    const body = req.body ? JSON.stringify(req.body) : undefined
    if (url.href.length > 8192 || url.href.includes(secret!) || body?.includes(secret!)) return invalid()
    const hosts = await Promise.race([
      lookup(url.hostname, { all: true }),
      new Promise<never>((_, reject) => timeout.addEventListener("abort", () => reject(Error()), { once: true })),
    ])
    const pinned = hosts[0]
    if (!pinned || hosts.some((h) => !addressAllowed(t, h.address))) return invalid()
    check()
    timeout.throwIfAborted()
    return new Promise<unknown>((resolve, reject) => {
      const client = request(
        url,
        {
          agent: false,
          family: pinned.family,
          lookup: (_name, _opts, cb) => cb(null, pinned.address, pinned.family),
          rejectUnauthorized: true,
          method: req.method,
          signal: timeout,
          headers: {
            ...auth,
            Accept: t.github ? "application/vnd.github+json" : "application/json",
            ...(t.github && { "User-Agent": "ServiceManagerBot", "X-GitHub-Api-Version": "2026-03-10" }),
            ...(body && { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }),
            ...(idem && { "Idempotency-Key": id }),
          },
        },
        (res) => {
          const parts: Buffer[] = []
          let size = 0
          res.on("error", reject)
          if (!success.includes(res.statusCode ?? 0)) {
            reject(httpFailure(res.statusCode ?? 0, res.headers))
            res.destroy()
            return
          }
          if (t.github && business) hasNext = /rel="next"/.test(String(res.headers.link ?? ""))
          if (
            !/^application\/(?:json|[\w.-]+\+json)(?:;|$)/i.test(res.headers["content-type"] ?? "") ||
            res.headers["content-encoding"]
          ) {
            res.destroy()
            reject(Error())
            return
          }
          res.on("data", (part: Buffer) => {
            if ((size += part.length) > 262144) res.destroy(Error())
            else parts.push(part)
          })
          res.on("end", () => {
            try {
              check()
              resolve(strictJson(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts))))
            } catch {
              reject(Error())
            }
          })
        },
      )
      client.on("error", reject)
      if (business) sent = true
      client.end(body)
    })
  }
  total++
  active.set(key, count + 1)
  try {
    const i = t.identity
    const filter =
      i.match === "github"
        ? await githubAccess(
            t,
            item.values ?? {},
            send,
            operation?.request,
            scope.source === "debug" ||
              /正文|全文|详情|描述|description|body/iu.test(
                (scope.message ?? "").replace(/「[^」]*」|“[^”]*”|"[^"]*"/gu, ""),
              ),
          )
        : undefined
    let expected: string
    if (i.match === "github") {
      expected = t.github!.subject
    } else {
      const [username, createdAt] = JSON.parse(member.owner)
      const subject =
        i.match === "memberUsername"
          ? username
          : i.directory?.find((row) => row.username === username && row.createdAt === createdAt)?.subject
      if (!subject || !createdAt) throw Error()
      expected = subject
      const profile = await send({ method: "GET", path: i.path, query: {}, body: undefined }, [200])
      if (pick(profile, i.subject) !== expected || pick(profile, i.tenant) !== i.expectedTenant) throw Error()
      const scopes = i.permissions ? pick(profile, i.permissions) : []
      for (const tool of m.tools.filter((a) => item.selected.includes(a.name))) {
        const rule = ruleFor(t, tool)
        if (!rule || (rule.permission && (!Array.isArray(scopes) || !scopes.includes(rule.permission)))) throw Error()
      }
    }
    check()
    if (!operation) {
      return ""
    }
    const rule = ruleFor(t, operation.tool)
    if (!rule || !item.selected.includes(operation.tool.name) || (rule.effect === "write" && !operation.planId))
      throw Error()
    if (i.match === "github" && !filter) throw Error()
    const data = await send(
      operation.request,
      t.github ? [operation.request.method === "GET" ? 200 : 201] : rule.success,
      true,
      !t.github && rule.idempotency,
    )
    check()
    const result = project(
      t,
      operation.tool,
      item.values ?? {},
      filter ? filter(data) : data,
      expected,
      secret,
      hasNext,
    )
    return result
  } catch (error) {
    if (
      error instanceof UpstreamError &&
      error.code !== "response" &&
      (!sent ||
        operation?.tool.effect !== "write" ||
        ["credentials", "permission", "unavailable", "input", "rate_limit"].includes(error.code))
    )
      throw error
    if (sent && operation?.tool.effect === "write") return "结果待核实，请在业务系统核对，勿重复提交。"
    throw new TurnError(
      sent
        ? "业务查询失败或数据不符合授权范围，未使用结果。"
        : "无法核对本人身份、租户或工具权限，请检查个人凭据和连接。",
    )
  } finally {
    clearInterval(poll)
    controller.abort()
    total--
    const remaining = active.get(key)! - 1
    if (remaining) active.set(key, remaining)
    else active.delete(key)
  }
}
