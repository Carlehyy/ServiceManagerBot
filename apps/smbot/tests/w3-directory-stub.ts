/**
 * 本地桩：模拟 W3 找人搜索接口（只监听回环、只用合成数据，绝不触网、绝不用真实 Cookie）。
 *
 * 行为对齐现网接口：POST JSON + Cookie 鉴权；未登录返回 HTTP 200 且正文 status:"401"；
 * 成功返回 { status:"success", data:{ data:[记录], total } }。记录故意带手机号、邮箱等多余字段，
 * 用来证明目录提供方只保留姓名、工号、WeLink 账号与部门（部门只用于展示）。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

export interface StubEmployee {
  name: string
  employeeNo: string
  account: string
  active: boolean
}

export type StubMode = "ok" | "unauthorized" | "broken" | "hang" | "server_error" | "redirect"

export interface StubRequest {
  search_txt: unknown
  page_size: unknown
  dismission_flag: unknown
  cookie: string | undefined
  origin: string | undefined
}

/** 桩服务认可的 Cookie；文件里没有它就按未登录处理（用来模拟 Cookie 过期）。 */
export const STUB_COOKIE = "stub_session=good"

export class W3DirectoryStub {
  employees: StubEmployee[]
  mode: StubMode = "ok"
  /** 当前认可的 Cookie；改成别的值即可模拟「旧 Cookie 已失效、换新后恢复」。 */
  requiredCookie = STUB_COOKIE
  readonly requests: StubRequest[] = []
  maxInFlight = 0
  url = ""
  private inFlight = 0
  private delayMs = 0
  private redirectTo = ""
  private server: Server | undefined

  constructor(employees: StubEmployee[]) {
    this.employees = employees
  }

  /** 每个响应前等待一段时间，用来观察并发上限。 */
  setDelay(ms: number): void {
    this.delayMs = ms
  }

  /** redirect 模式下返回 302 的目标（用来验证调用方不把 Cookie 带去别的主机）。 */
  setRedirect(url: string): void {
    this.redirectTo = url
  }

  async start(): Promise<string> {
    const server = createServer((req, res) => { void this.handle(req, res) })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    this.server = server
    this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/unisearch/isp_unisearch__employee`
    return this.url
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (!server) return
    await new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.inFlight++
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight)
    try {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      let body: Record<string, unknown> = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> } catch { body = {} }
      // 「我是谁」接口（登录与续签的校验）：不计入检索请求。
      if (req.url?.endsWith("/user")) {
        if (this.mode === "hang") return
        if (this.mode === "server_error") {
          res.writeHead(500, { "content-type": "text/plain" })
          res.end("boom")
          return
        }
        if (this.mode === "broken") {
          res.writeHead(200, { "content-type": "text/html" })
          res.end("<html>login page</html>")
          return
        }
        const accepted = this.mode !== "unauthorized" && (req.headers.cookie ?? "").includes(this.requiredCookie)
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify(accepted
          ? { status: "success", message: "get user info success", data: { uuid: "stub-uuid", uid: "x00999981", employeeNum: "TEST-01", displayCnName: "合成同名", displayEnName: "Stub" } }
          : { status: "401", message: "not login", data: null }))
        return
      }
      const custom = Array.isArray(body.custom_params) ? body.custom_params as Array<Record<string, unknown>> : []
      const dismission = custom.find((param) => param.custom_param_name === "dismission_flag")?.custom_param_value
      this.requests.push({
        search_txt: body.search_txt,
        page_size: body.page_size,
        dismission_flag: dismission,
        cookie: req.headers.cookie,
        origin: req.headers.origin,
      })
      if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs))
      if (this.mode === "hang") return
      if (this.mode === "redirect") {
        res.writeHead(302, { location: this.redirectTo || "http://127.0.0.1:1/" })
        res.end()
        return
      }
      if (this.mode === "server_error") {
        res.writeHead(500, { "content-type": "text/plain" })
        res.end("boom")
        return
      }
      if (this.mode === "broken") {
        res.writeHead(200, { "content-type": "text/html" })
        res.end("<html>login page</html>")
        return
      }
      const cookie = req.headers.cookie ?? ""
      if (this.mode === "unauthorized" || !cookie.includes(this.requiredCookie)) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ status: "401", message: "not login" }))
        return
      }
      const text = typeof body.search_txt === "string" ? body.search_txt.normalize("NFKC").trim() : ""
      const key = text.toLowerCase()
      const pool = dismission === "N" ? this.employees.filter((employee) => employee.active) : this.employees
      const exact = pool.filter((employee) => employee.account.toLowerCase() === key || employee.employeeNo.toLowerCase() === key)
      const rest = pool.filter((employee) => !exact.includes(employee) && employee.name.includes(text))
      const matched = [...exact, ...rest]
      const pageSize = typeof body.page_size === "number" ? body.page_size : 10
      const rows = matched.slice(0, pageSize).map((employee) => ({
        employee_cn_name: employee.name,
        employee_en_name: "Stub",
        empNumber: employee.employeeNo,
        w3_account: employee.account,
        welink_id: employee.account,
        mobile_phone: "13800000000",
        work_mail: `${employee.account}@example.invalid`,
        department_name: "合成部门",
      }))
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({
        status: "success",
        message: null,
        service_code: "stub",
        tenant_id: body.tenant_id,
        unique_key: "stub",
        data: { data: rows, total: matched.length },
      }))
    } finally {
      this.inFlight--
    }
  }
}
