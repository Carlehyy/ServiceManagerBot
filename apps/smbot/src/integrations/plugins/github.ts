import { z } from "zod"
import type { Target } from "./http-targets.js"
import type { Values } from "./http-contract.js"
import type { buildRequest } from "./http-client.js"
import { TurnError } from "../../personal-assistant/registry.js"

type Request = ReturnType<typeof buildRequest>
type Send = (req: Request, status: number[]) => Promise<unknown>
export class UpstreamError extends TurnError {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}
export function httpFailure(status: number, headers: Record<string, unknown>) {
  if (status === 429 || (status === 403 && (headers["retry-after"] || headers["x-ratelimit-remaining"] === "0"))) {
    const seconds = Number(headers["retry-after"] ?? +String(headers["x-ratelimit-reset"]) - Date.now() / 1000)
    return new UpstreamError(
      "rate_limit",
      "服务限流，请" + (seconds > 0 && seconds < 86401 ? Math.ceil(seconds) + " 秒后" : "稍后") + "重试。",
    )
  }
  if (status === 401) return new UpstreamError("credentials", "凭据失效，请重新配置。")
  if (status === 403) return new UpstreamError("permission", "服务拒绝访问，请核对个人权限。")
  if (status === 404) return new UpstreamError("unavailable", "资源不存在或无权访问。")
  if (status === 422) return new UpstreamError("input", "业务参数未通过校验，请修改后再试。")
  return new UpstreamError("response", "上游未返回可信结果。")
}
function deny(): never {
  throw new UpstreamError("ownership", "无法核对本人身份或私有仓库，请检查配置。")
}
const number = z.int().positive()
const account = z.object({ id: number, login: z.string() })
const repository = z.object({
  id: number,
  name: z.string(),
  private: z.boolean(),
  owner: account,
  archived: z.boolean(),
})
const get = (path: string): Request => ({ method: "GET", path, query: {}, body: undefined })
export async function githubAccess(t: Target, values: Values, send: Send, req?: Request, requestBody = false) {
  if (!t.github || t.identity.match !== "github") return deny()
  const actor = t.github
  const showBody = t.identity.allowIssueBody && requestBody
  const repo = actor.repositories.find((r) => r.name === values.repository)
  if (!repo) return deny()
  const me = account.parse(await send(get("/user"), [200]))
  if (String(me.id) !== actor.subject || me.login !== actor.login) return deny()
  const root = "/repos/" + me.login + "/" + repo.name
  const matches = (r: z.infer<typeof repository>) =>
    r.private &&
    r.owner.id === me.id &&
    r.owner.login === me.login &&
    actor.repositories.some((a) => a.id === String(r.id) && a.name === r.name)
  const meta = repository.parse(await send(get(root), [200]))
  if (!matches(meta) || String(meta.id) !== repo.id) return deny()
  if (!req) return
  const write = req.method !== "GET"
  if (write && (!t.identity.allowWrites || !repo.write || meta.archived || req.method !== "POST")) return deny()
  const { path, query: q } = req
  const list = path === "/user/repos"
  const relative = path.startsWith(root + "/") ? path.slice(root.length) : ""
  const detail = /^\/issues\/([1-9]\d{0,9})(\/comments)?$/.exec(relative)
  const allowed = list || relative === "/pulls" || relative === "/issues" || !!detail
  if (!allowed || write !== ((relative === "/issues" && req.method === "POST") || !!detail?.[2])) return deny()
  const allowedKeys =
    write || detail ? [] : list ? ["affiliation", "visibility", "per_page", "page"] : ["state", "page", "per_page"]
  if (Object.keys(q).some((k) => !allowedKeys.includes(k) || Array.isArray(q[k]))) return deny()
  if (list && (q.affiliation !== "owner" || q.visibility !== "private")) return deny()
  if (q.state !== undefined && !["all", "open", "closed"].includes(String(q.state))) return deny()
  if (!write && !detail) {
    const limit = Number(q.per_page)
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 10 ||
      Number(q.page ?? 1) < 1 ||
      Number(q.page ?? 1) > 1000 ||
      !Number.isInteger(Number(q.page ?? 1))
    )
      return deny()
  }
  const base = "https://api.github.com" + root
  const issue = (v: unknown, n?: number) => {
    const row = z
      .object({ number, id: number, repository_url: z.string(), pull_request: z.unknown().optional() })
      .parse(v)
    if (row.repository_url !== base || (n && row.number !== n) || row.pull_request !== undefined) return deny()
  }
  if (write) {
    const body = req.body
    if (
      !body ||
      !String(detail ? (body.body ?? "") : (body.title ?? "")).trim() ||
      Object.values(body).some((v) => typeof v !== "string") ||
      Object.keys(body).some((k) => k !== "body" && (detail || k !== "title"))
    )
      return deny()
    if (detail) issue(await send(get(root + "/issues/" + detail[1]), [200]), Number(detail[1]))
  }
  return (data: unknown) => {
    if (list)
      return z
        .array(z.unknown())
        .parse(data)
        .filter((r) => matches(repository.parse(r)))
    if (write) {
      const row = z.object({ user: account, id: number, issue_url: z.string().optional() }).parse(data)
      if (row.user.id !== me.id || row.user.login !== me.login) return deny()
      if (detail) {
        if (row.issue_url !== base + "/issues/" + detail[1]) return deny()
      } else issue(data)
      return data
    }
    if (detail) {
      issue(data, Number(detail[1]))
      const row = z.record(z.string(), z.unknown()).parse(data)
      return { ...row, body: showBody ? z.string().max(4096).nullable().parse(row.body) : null }
    }
    if (relative === "/pulls") {
      const rows = z.array(z.object({ base: z.object({ repo: z.object({ id: number }) }) })).parse(data)
      if (rows.some((r) => String(r.base.repo.id) !== repo.id)) return deny()
      return data
    }
    return z
      .array(z.record(z.string(), z.unknown()))
      .parse(data)
      .filter((r) => {
        if (Object.hasOwn(r, "pull_request")) return false
        issue(r)
        return true
      })
  }
}
