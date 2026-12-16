/**
 * 在线员工目录提供方单测（本地桩服务 + 假 fetch，合成人员与合成 Cookie，绝不触网）。
 *
 * 覆盖：字段裁剪、只查在职、精确优先、截断、检索词校验、登录失效/非 JSON/服务端错误/超时、
 * Cookie 缺失与替换即生效、跳转不跟随（不把 Cookie 带去别的主机）、缓存与并发上限、
 * 以及请求体是否符合接口约定。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { PushError } from "../src/message-push/errors.js"
import { W3_COOKIE_FILE, W3EmployeeDirectory, type W3EmployeeDirectoryOptions } from "../src/message-push/w3-directory.js"
import { STUB_COOKIE, W3DirectoryStub, type StubEmployee } from "./w3-directory-stub.js"

const FIRST: StubEmployee = { name: "合成同名", employeeNo: "TEST-01", account: "x00999981", active: true }
const SECOND: StubEmployee = { name: "合成同名", employeeNo: "TEST-02", account: "x00999982", active: true }
const INACTIVE: StubEmployee = { name: "合成停用", employeeNo: "TEST-03", account: "x00999983", active: false }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function setup(employees: StubEmployee[] = [FIRST, SECOND, INACTIVE], cookie: string | null = STUB_COOKIE) {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-w3-dir-"))
  mkdirSync(path.join(baseDir, "eabot_config"), { recursive: true })
  const cookieFile = path.join(baseDir, "eabot_config", W3_COOKIE_FILE)
  if (cookie !== null) writeFileSync(cookieFile, cookie)
  const stub = new W3DirectoryStub(employees)
  await stub.start()
  cleanups.push(async () => {
    await stub.stop()
    rmSync(baseDir, { recursive: true, force: true })
  })
  const reasons: string[] = []
  const make = (opts: Partial<W3EmployeeDirectoryOptions> = {}) => new W3EmployeeDirectory({
    baseDir, url: stub.url, onUnavailable: (reason) => reasons.push(reason), ...opts,
  })
  return { baseDir, cookieFile, stub, reasons, make }
}

async function unavailable(promise: Promise<unknown>): Promise<PushError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(PushError)
    const pushError = error as PushError
    expect(pushError.status).toBe(503)
    expect(pushError.code).toBe("directory_unavailable")
    return pushError
  }
  throw new Error("expected directory_unavailable")
}

describe("在线员工目录（W3 找人搜索）", () => {
  it("只返回姓名、工号、WeLink 账号与部门，且只查在职人员", async () => {
    const f = await setup()
    const result = await f.make().search("合成同名", () => true)
    expect(result).toEqual({
      employees: [FIRST, SECOND].map(({ name, employeeNo, account }) => ({ name, employeeNo, account, department: "合成部门" })),
      truncated: false,
    })
    const json = JSON.stringify(result)
    for (const extra of ["13800000000", "example.invalid", "Stub"]) expect(json).not.toContain(extra)
    expect(f.stub.requests).toHaveLength(1)
    expect(f.stub.requests[0]).toMatchObject({
      search_txt: "合成同名", page_size: 20, dismission_flag: "N", cookie: STUB_COOKIE, origin: "https://ai.huawei.com",
    })
    expect(await f.make().search(INACTIVE.account, () => true)).toEqual({ employees: [], truncated: false })
  })

  it("工号或账号精确命中时只返回精确结果；范围过滤在结果之后生效", async () => {
    const f = await setup()
    const directory = f.make()
    expect((await directory.search(SECOND.employeeNo, () => true)).employees.map((e) => e.account)).toEqual([SECOND.account])
    expect((await directory.search("X00999981", () => true)).employees.map((e) => e.account)).toEqual([FIRST.account])
    expect((await directory.search("合成同名", (account) => account === SECOND.account)).employees.map((e) => e.account)).toEqual([SECOND.account])
    // 精确命中但不在范围内：返回空，不泄露范围内还有谁。
    expect(await directory.search(SECOND.employeeNo, (account) => account === FIRST.account)).toEqual({ employees: [], truncated: false })
  })

  it("结果超过一页时标记截断", async () => {
    const many: StubEmployee[] = Array.from({ length: 25 }, (_, i) => ({
      name: "合成多人", employeeNo: `TEST-${String(i).padStart(2, "0")}`, account: `x0099${String(i).padStart(4, "0")}`, active: true,
    }))
    const f = await setup(many)
    const result = await f.make().search("合成多人", () => true)
    expect(result.employees).toHaveLength(20)
    expect(result.truncated).toBe(true)
  })

  it("检索词不足 2 个字符或超过 80 个字符时拒绝，不发请求", async () => {
    const f = await setup()
    const directory = f.make()
    for (const query of ["张", " ", "x".repeat(81), 12345, null]) {
      await expect(directory.search(query, () => true)).rejects.toMatchObject({ status: 400, code: "invalid_query" })
    }
    expect(f.stub.requests).toHaveLength(0)
  })

  it("未登录、非 JSON、服务端错误与超时都按目录不可用处理，并记下原因", async () => {
    const f = await setup()
    const directory = f.make({ timeoutMs: 100 })
    f.stub.mode = "unauthorized"
    expect((await unavailable(directory.search("合成同名", () => true))).message).toContain("登录已失效")
    f.stub.mode = "broken"
    expect((await unavailable(directory.search("合成同名", () => true))).message).toContain("登录已失效")
    f.stub.mode = "server_error"
    expect((await unavailable(directory.search("合成同名", () => true))).message).toContain("暂不可用")
    f.stub.mode = "hang"
    await unavailable(directory.search("合成同名", () => true))
    expect(f.reasons).toEqual(["auth_expired", "non_json", "http_500", "timeout"])
  })

  it("敏感词检索词按检索词被拒处理（400）；成功但没有结果列表按无匹配处理", async () => {
    const f = await setup()
    const makeWith = (body: unknown) => new W3EmployeeDirectory({
      baseDir: f.baseDir,
      url: "https://directory.invalid/unisearch/isp_unisearch__employee",
      fetch: vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof globalThis.fetch,
      onUnavailable: reason => f.reasons.push(reason),
    })
    const sensitive = makeWith({ status: "fail", error_code: "Error.001", message: "sensitive" })
    await expect(sensitive.search("敏感词", () => true)).rejects.toMatchObject({ status: 400, code: "query_rejected" })
    await expect(sensitive.find("x00999981")).rejects.toMatchObject({ status: 400, code: "query_rejected" })
    // 其它 fail（无错误码）仍是接口故障，按目录不可用处理。
    await unavailable(makeWith({ status: "fail", message: "internal" }).search("合成同名", () => true))
    expect(await makeWith({ status: "success", data: null }).search("合成同名", () => true)).toEqual({ employees: [], truncated: false })
    expect(await makeWith({ status: "success", data: null }).find("x00999981")).toBeNull()
    const odd = makeWith({ status: "success", data: { total: 3, data: { employee_cn_name: "形状不同" } } })
    // 列表形状不同时按无匹配处理；接口声称还有匹配（total 大于本页条数）时照实标记截断。
    expect(await odd.search("合成同名", () => true)).toEqual({ employees: [], truncated: true })
    expect(f.reasons).toEqual(["status_fail"])
  })

  it("whoami：接口接受 Cookie 时返回登录账号，拒绝时给出登录失效", async () => {
    const f = await setup()
    const directory = f.make()
    expect(await directory.whoami(STUB_COOKIE)).toEqual({ ok: true, account: "x00999981" })
    expect(await directory.whoami("stub_session=expired")).toMatchObject({ ok: false, account: null, reason: expect.stringContaining("登录已失效") })
    f.stub.mode = "server_error"
    expect(await directory.whoami(STUB_COOKIE)).toMatchObject({ ok: false, account: null, reason: expect.stringContaining("暂不可用") })
    expect(f.reasons).toEqual([])
  })

  it("Cookie 缺失、为空或失效时拒绝；替换文件后立即生效", async () => {
    const f = await setup([FIRST], null)
    const directory = f.make()
    expect((await unavailable(directory.search("合成同名", () => true))).message).toContain("未配置登录 Cookie")
    writeFileSync(f.cookieFile, "   \n")
    await unavailable(directory.search("合成同名", () => true))
    writeFileSync(f.cookieFile, "stub_session=expired")
    expect((await unavailable(directory.search("合成同名", () => true))).message).toContain("登录已失效")
    writeFileSync(f.cookieFile, `Cookie: ${STUB_COOKIE}\n`)
    expect((await directory.search("合成同名", () => true)).employees).toHaveLength(1)
    expect(f.reasons).toEqual(["cookie_missing", "cookie_empty", "auth_expired"])
  })

  it("接口跳转时不跟随，Cookie 不会带去别的主机", async () => {
    const f = await setup()
    let hits = 0
    let leaked: string | undefined
    const other = createServer((req, res) => {
      hits++
      leaked = req.headers.cookie
      res.end("{}")
    })
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve))
    cleanups.push(() => new Promise<void>((resolve) => { other.closeAllConnections(); other.close(() => resolve()) }))
    f.stub.mode = "redirect"
    f.stub.setRedirect(`http://127.0.0.1:${(other.address() as AddressInfo).port}/login`)
    expect((await unavailable(f.make().search("合成同名", () => true))).message).toContain("登录已失效")
    expect(hits).toBe(0)
    expect(leaked).toBeUndefined()
  })

  it("检索结果缓存 30 秒；按账号核验每次重查；相同请求并发只发一次", async () => {
    const f = await setup()
    let now = Date.UTC(2026, 0, 1)
    const directory = f.make({ now: () => now })
    await directory.search("合成同名", () => true)
    await directory.search(" 合成同名 ", () => true)
    expect(f.stub.requests).toHaveLength(1)
    now += 30_001
    await directory.search("合成同名", () => true)
    expect(f.stub.requests).toHaveLength(2)
    const before = f.stub.requests.length
    await directory.find(FIRST.account)
    await directory.find(FIRST.account)
    expect(f.stub.requests).toHaveLength(before + 2)
    await Promise.all([directory.find(SECOND.account), directory.find(SECOND.account), directory.find(SECOND.account)])
    expect(f.stub.requests).toHaveLength(before + 3)
  })

  it("并发请求不超过上限", async () => {
    const f = await setup()
    f.stub.setDelay(20)
    const directory = f.make({ maxConcurrent: 2 })
    await Promise.all(Array.from({ length: 8 }, (_, i) => directory.find(`x0099998${i}`)))
    expect(f.stub.maxInFlight).toBeGreaterThan(1)
    expect(f.stub.maxInFlight).toBeLessThanOrEqual(2)
  })

  it("按账号核验：未命中、离职或非法账号都不返回员工", async () => {
    const f = await setup()
    const directory = f.make()
    const expected = { name: FIRST.name, employeeNo: FIRST.employeeNo, account: FIRST.account, department: "合成部门" }
    expect(await directory.find(FIRST.account)).toEqual(expected)
    expect(await directory.find("X00999981")).toEqual(expected)
    expect(await directory.find(INACTIVE.account)).toBeNull()
    expect(await directory.find("x00999989")).toBeNull()
    const before = f.stub.requests.length
    expect(await directory.find("not-an-account")).toBeNull()
    expect(await directory.find(12345)).toBeNull()
    expect(f.stub.requests).toHaveLength(before)
  })

  it("缺字段、非法账号、重复账号与含控制字符的姓名整条丢弃；部门只用于展示；请求体符合接口约定", async () => {
    const f = await setup()
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} })
      return new Response(JSON.stringify({
        status: "success",
        data: {
          total: 7,
          data: [
            { employee_cn_name: "合成甲", empNumber: "90001", w3_account: "x00999981", department_name: " 合成部门 / 合成二级部门 ", mobile_phone: "13800000000" },
            { employee_cn_name: "缺账号", empNumber: "90002" },
            { employee_cn_name: "非法账号", empNumber: "90003", w3_account: "not-an-account" },
            { employee_cn_name: "缺工号", w3_account: "x00999984" },
            { employee_cn_name: "坏名字\u0007", empNumber: "90005", w3_account: "x00999985" },
            { employee_cn_name: "合成甲", empNumber: "90001", w3_account: "X00999981" },
            { employee_cn_name: "合成乙", empNumber: "90006", welink_id: "x00999986", department_name: "坏部门\u0007" },
          ],
        },
      }), { status: 200, headers: { "content-type": "application/json" } })
    })
    const directory = new W3EmployeeDirectory({
      baseDir: f.baseDir,
      url: "https://directory.invalid/unisearch/isp_unisearch__employee",
      fetch: fetchImpl as unknown as typeof globalThis.fetch,
    })
    const result = await directory.search("合成", () => true)
    expect(result.employees).toEqual([
      { name: "合成甲", employeeNo: "90001", account: "x00999981", department: "合成部门 / 合成二级部门" },
      // 部门含控制字符时只置空，不因此丢弃员工。
      { name: "合成乙", employeeNo: "90006", account: "x00999986", department: "" },
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("https://directory.invalid/unisearch/isp_unisearch__employee")
    expect(calls[0]!.init.redirect).toBe("manual")
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>
    expect(body).toMatchObject({
      app_id: "S007019", w3_version: 2, tenant_id: "82eb927a-cc3e-11f0-bfad-02550c0b308d",
      search_txt: "合成", sort: 2, page_index: 1, page_size: 20,
    })
    expect(body.custom_params).toEqual(expect.arrayContaining([
      { custom_param_name: "dismission_flag", custom_param_value: "N" },
      { custom_param_name: "language", custom_param_value: "zh" },
    ]))
    const headers = calls[0]!.init.headers as Record<string, string>
    expect(headers.cookie).toBe(STUB_COOKIE)
    expect(headers.origin).toBe("https://ai.huawei.com")
  })
})

describe("批量解析（lookup，消息路由页展示姓名/部门用）", () => {
  const shape = ({ name, employeeNo, account }: StubEmployee) => ({ name, employeeNo, account, department: "合成部门" })
  const EIGHT = Array.from({ length: 8 }, (_, i) => `x0099998${i}`)

  it("按账号逐个在线解析：查到的给姓名部门，离职/查无此人/非法账号按未解析原样返回；大小写归一并去重", async () => {
    const f = await setup()
    const result = await f.make().lookup([FIRST.account, SECOND.account, INACTIVE.account, "x00999989", "not-an-account", "X00999981", FIRST.account])
    expect(result).toEqual({
      employees: [shape(FIRST), shape(SECOND)],
      unresolved: [INACTIVE.account, "x00999989", "not-an-account"],
    })
    // 4 个合法账号各查一次；大小写变体与重复项不重复查询；非法账号不发请求
    expect([...f.stub.requests.map((r) => r.search_txt)].sort()).toEqual([FIRST.account, INACTIVE.account, SECOND.account, "x00999989"].sort())
    expect(f.stub.requests[0]).toMatchObject({ page_size: 20, dismission_flag: "N", cookie: STUB_COOKIE })
    expect(await f.make().lookup([])).toEqual({ employees: [], unresolved: [] })
    expect(f.stub.requests).toHaveLength(4)
  })

  it("结果（含查无此人）按 lookupTtlMs 缓存：期间不再请求，过期后重新查询；0 表示不缓存", async () => {
    const f = await setup()
    let now = Date.UTC(2026, 0, 1)
    const directory = f.make({ now: () => now, lookupTtlMs: 1_000 })
    await directory.lookup([FIRST.account, "x00999989"])
    await directory.lookup([FIRST.account, "x00999989"])
    expect(f.stub.requests).toHaveLength(2)
    now += 1_001
    await directory.lookup([FIRST.account, "x00999989"])
    expect(f.stub.requests).toHaveLength(4)
    const uncached = f.make({ lookupTtlMs: 0 })
    await uncached.lookup([FIRST.account])
    await uncached.lookup([FIRST.account])
    expect(f.stub.requests).toHaveLength(6)
  })

  it("Cookie 缺失时只报一次不可用、不发请求；补上后可解析", async () => {
    const f = await setup([FIRST], null)
    const directory = f.make()
    expect((await unavailable(directory.lookup([FIRST.account, SECOND.account]))).message).toContain("未配置登录 Cookie")
    expect(f.reasons).toEqual(["cookie_missing"])
    expect(f.stub.requests).toHaveLength(0)
    writeFileSync(f.cookieFile, STUB_COOKIE)
    expect((await directory.lookup([FIRST.account])).employees).toEqual([shape(FIRST)])
  })

  it("目录故障整体抛 503 且不缓存；恢复后重新解析，故障前查到的仍走缓存", async () => {
    const f = await setup()
    const directory = f.make({ maxConcurrent: 1 })
    expect((await directory.lookup([FIRST.account])).employees).toEqual([shape(FIRST)])
    f.stub.mode = "server_error"
    await unavailable(directory.lookup([FIRST.account, SECOND.account]))
    expect(f.reasons).toEqual(["http_500"])
    f.stub.mode = "ok"
    expect((await directory.lookup([FIRST.account, SECOND.account])).employees).toEqual([shape(FIRST), shape(SECOND)])
    // 首个账号命中缓存只为第二个账号补查：共 3 次请求（成功、失败、成功）
    expect(f.stub.requests).toHaveLength(3)
  })

  it("登录失效时首批即停：不为整份名单逐个打接口", async () => {
    const f = await setup()
    f.stub.requiredCookie = "stub_session=rotated"
    expect((await unavailable(f.make({ maxConcurrent: 2 }).lookup(EIGHT))).message).toContain("登录已失效")
    expect(f.stub.requests.length).toBeLessThanOrEqual(2)
    expect(f.reasons).toEqual(["auth_expired", "auth_expired"])
  })

  it("并发不超过目录上限", async () => {
    const f = await setup()
    f.stub.setDelay(20)
    await f.make({ maxConcurrent: 2 }).lookup(EIGHT)
    expect(f.stub.maxInFlight).toBeGreaterThan(1)
    expect(f.stub.maxInFlight).toBeLessThanOrEqual(2)
  })

  it("个别账号被通讯录判为敏感词只算未解析，不影响其余账号", async () => {
    const f = await setup()
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { search_txt: string }
      const payload = body.search_txt === SECOND.account
        ? { status: "fail", error_code: "Error.001", message: "sensitive" }
        : { status: "success", data: { data: [{ employee_cn_name: FIRST.name, empNumber: FIRST.employeeNo, w3_account: FIRST.account, department_name: "合成部门" }], total: 1 } }
      return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } })
    })
    const directory = new W3EmployeeDirectory({
      baseDir: f.baseDir, url: "https://directory.invalid/unisearch/isp_unisearch__employee",
      fetch: fetchImpl as unknown as typeof globalThis.fetch, maxConcurrent: 1,
    })
    expect(await directory.lookup([FIRST.account, SECOND.account])).toEqual({ employees: [shape(FIRST)], unresolved: [SECOND.account] })
  })
})
