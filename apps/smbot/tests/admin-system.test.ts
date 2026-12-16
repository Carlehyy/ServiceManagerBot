/**
 * 07 通用配置与日志接口：/api/admin/logs、/l2、/l2-file、/config 的前后端契约锁定。
 *
 * - /logs：后端形状为 { ok, source, path, lines: string[] }（文件不存在→lines:[]；
 *   未知源→HTTP 200 + ok:false + sources）；前端已改为读 lines（不再读 content/missing），此处锁定后端形状防回退。
 * - /l2 与 /l2-file：files 为 string[]（prompts/templates 下递归）；白名单根之外 400。
 * - /config：密钥键只回 {secret,configured} 且 PUT 拒绝；未知键拒绝；L0 键触发 restartKeys。
 */
import Fastify from "fastify"
import fs, { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import { REPO_ROOT } from "./helpers.js"

const AUTH = { authorization: "Bearer test-token-value" }

async function appAt() {
  const base = mkdtempSync(path.join(tmpdir(), "smbot-admin-sys-"))
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  // fieldMeta/PUT 校验依赖 schema：把仓库的运行时 schema 复制进临时 base（只在临时目录，不入库）
  writeFileSync(
    path.join(base, "eabot_config", "config.schema.json"),
    readFileSync(path.join(REPO_ROOT, "eabot_config", "config.schema.json"), "utf8"),
    "utf8",
  )
  mkdirSync(path.join(base, "data"), { recursive: true })
  mkdirSync(path.join(base, "logs"), { recursive: true })
  mkdirSync(path.join(base, "prompts"), { recursive: true })
  mkdirSync(path.join(base, "templates"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    group_whitelist: ["1022664912033419453"],
    group_blacklist: [],
  }, null, 2))
  const loader = new ConfigLoader(base)
  loader.load()
  const app = Fastify()
  await registerAdminRoutes(app, {
    baseDir: base,
    loader,
    token: "test-token-value",
    ports: {
      host: "127.0.0.1",
      callback: DEV_DEFAULT_PORTS.callback,
      admin: DEV_DEFAULT_PORTS.admin,
      ui: DEV_DEFAULT_PORTS.ui,
      connectGateway: false,
      wsUrl: "ws://127.0.0.1:4180",
    },
  })
  return { app, base }
}

describe("admin /api/admin/logs 契约（{ ok, source, path, lines }）", () => {
  it("已知源返回 lines: string[]，按 lines 参数取末尾 N 行，不再有 content/missing 字段", async () => {
    const { app, base } = await appAt()
    writeFileSync(path.join(base, "logs", "pm-out.log"), ["l1", "l2", "l3", "l4", "l5"].map((x) => x + "\n").join(""), "utf8")
    const r = await app.inject({ method: "GET", url: "/api/admin/logs?source=pm-out&lines=3", headers: AUTH })
    expect(r.statusCode).toBe(200)
    const j = r.json()
    expect(j.ok).toBe(true)
    expect(j.source).toBe("pm-out")
    expect(j.path).toContain("pm-out.log")
    expect(Array.isArray(j.lines)).toBe(true)
    expect(j.lines.every((x: unknown) => typeof x === "string")).toBe(true)
    expect(j.lines).toEqual(["l3", "l4", "l5"])
    // 契约锁定：旧前端的 content/missing 字段不存在，防止形状回退
    expect(j.content).toBeUndefined()
    expect(j.missing).toBeUndefined()
    await app.close()
  })

  it("六个日志源均可用（pm-out/pm-err/data/config-audit/tool-audit/admin-audit）", async () => {
    const { app, base } = await appAt()
    const cases: Array<[string, string]> = [
      ["pm-out", "pm-out.log"],
      ["pm-err", "pm-err.log"],
      ["data", "data.log"],
      ["config-audit", "config-audit.jsonl"],
      ["tool-audit", "tool-audit.jsonl"],
      ["admin-audit", "admin-audit.jsonl"],
    ]
    for (const [source, file] of cases) {
      writeFileSync(path.join(base, "logs", file), `${source}-line\n`, "utf8")
      const r = await app.inject({ method: "GET", url: `/api/admin/logs?source=${source}`, headers: AUTH })
      expect(r.statusCode, source).toBe(200)
      const j = r.json()
      expect(j.ok, source).toBe(true)
      expect(j.lines, source).toEqual([`${source}-line`])
    }
    await app.close()
  })

  it("文件不存在时 ok:true 且 lines 为空数组（与空文件同形状）", async () => {
    const { app } = await appAt()
    const r = await app.inject({ method: "GET", url: "/api/admin/logs?source=data", headers: AUTH })
    expect(r.statusCode).toBe(200)
    expect(r.json().ok).toBe(true)
    expect(r.json().lines).toEqual([])
    await app.close()
  })

  it("未知源返回 HTTP 200 + ok:false + 可用 sources 列表（前端需按 ok:false 兜底展示）", async () => {
    const { app } = await appAt()
    const r = await app.inject({ method: "GET", url: "/api/admin/logs?source=no-such-source", headers: AUTH })
    expect(r.statusCode).toBe(200)
    const j = r.json()
    expect(j.ok).toBe(false)
    expect(j.error).toContain("未知日志源")
    expect(j.sources).toEqual(expect.arrayContaining(["pm-out", "pm-err", "data", "config-audit", "tool-audit", "admin-audit"]))
    await app.close()
  })

  it("lines 参数上限 1000（超出按 MAX_LOG_LINES 截断）", async () => {
    const { app, base } = await appAt()
    writeFileSync(
      path.join(base, "logs", "pm-out.log"),
      Array.from({ length: 1005 }, (_, i) => `line-${i}\n`).join(""),
      "utf8",
    )
    const r = await app.inject({ method: "GET", url: "/api/admin/logs?source=pm-out&lines=5000", headers: AUTH })
    expect(r.statusCode).toBe(200)
    const j = r.json()
    expect(j.lines).toHaveLength(1000)
    expect(j.lines[0]).toBe("line-5")
    expect(j.lines[999]).toBe("line-1004")
    await app.close()
  })
})

describe("admin /api/admin/l2 与 /l2-file 契约", () => {
  it("GET /l2 返回 files: string[]（含子目录递归，prompts/templates 前缀）", async () => {
    const { app, base } = await appAt()
    mkdirSync(path.join(base, "prompts", "sub"), { recursive: true })
    writeFileSync(path.join(base, "prompts", "a.md"), "pa", "utf8")
    writeFileSync(path.join(base, "prompts", "sub", "b.md"), "pb", "utf8")
    writeFileSync(path.join(base, "templates", "t.txt"), "tt", "utf8")
    const r = await app.inject({ method: "GET", url: "/api/admin/l2", headers: AUTH })
    expect(r.statusCode).toBe(200)
    const j = r.json()
    expect(j.ok).toBe(true)
    expect(j.files.every((x: unknown) => typeof x === "string")).toBe(true)
    expect(j.files).toEqual(expect.arrayContaining(["prompts/a.md", "prompts/sub/b.md", "templates/t.txt"]))
    await app.close()
  })

  it("GET/PUT /l2-file 读写一致", async () => {
    const { app, base } = await appAt()
    writeFileSync(path.join(base, "prompts", "a.md"), "old", "utf8")
    const put = await app.inject({
      method: "PUT", url: "/api/admin/l2-file",
      headers: { ...AUTH, "content-type": "application/json" },
      payload: { path: "prompts/a.md", content: "new-content" },
    })
    expect(put.statusCode).toBe(200)
    expect(put.json().ok).toBe(true)
    expect(readFileSync(path.join(base, "prompts", "a.md"), "utf8")).toBe("new-content")
    const get = await app.inject({ method: "GET", url: "/api/admin/l2-file?path=prompts%2Fa.md", headers: AUTH })
    expect(get.statusCode).toBe(200)
    expect(get.json().ok).toBe(true)
    expect(get.json().path).toBe("prompts/a.md")
    expect(get.json().content).toBe("new-content")
    await app.close()
  })

  it("文件不存在 404；白名单根之外、路径语义段越界与目录 400「路径不允许」，不回显被保护文件内容", async () => {
    const { app, base } = await appAt()
    mkdirSync(path.join(base, "prompts", "sub"), { recursive: true })
    const protectedFile = path.join(base, "eabot_config", "local.json")
    writeFileSync(protectedFile, "SYNTHETIC-SECRET-MARKER", "utf8")
    const missing = await app.inject({ method: "GET", url: "/api/admin/l2-file?path=prompts%2Fnope.md", headers: AUTH })
    expect(missing.statusCode).toBe(404)
    expect(missing.json()).toEqual({ ok: false, error: "not found" })
    for (const bad of [
      "data/FAQ.md", "eabot_config/config.json", "/etc/passwd", "other/x.md", "prompts", "",
      // 仍落在 baseDir 内、但借助 .. / 分隔符 / 流别名跳出白名单目录的写法
      "prompts/../eabot_config/config.json", "templates/../../eabot_config/config.json",
      "prompts\\..\\eabot_config\\config.json", "prompts//a.md", "prompts/./a.md",
      "prompts/a.md:stream", "prompts/../prompts/a.md",
    ]) {
      const r = await app.inject({ method: "GET", url: `/api/admin/l2-file?path=${encodeURIComponent(bad)}`, headers: AUTH })
      expect(r.statusCode, bad).toBe(400)
      expect(r.json(), bad).toEqual({ ok: false, error: "路径不允许" })
      expect(r.body, bad).not.toContain("SYNTHETIC-SECRET-MARKER")
    }
    const put = (payload: unknown) => app.inject({
      method: "PUT", url: "/api/admin/l2-file", headers: { ...AUTH, "content-type": "application/json" }, payload: payload as never,
    })
    for (const bad of ["data/FAQ.md", "prompts/../eabot_config/config.json", "templates/../../eabot_config/config.json"]) {
      const response = await put({ path: bad, content: "x" })
      expect(response.statusCode, bad).toBe(400)
      expect(response.json(), bad).toEqual({ ok: false, error: "路径不允许" })
    }
    expect(readFileSync(protectedFile, "utf8")).toBe("SYNTHETIC-SECRET-MARKER")
    await app.close()
  })

  it("PUT 只能改已存在的普通文件：不能新建文件、不能写目录，非字符串入参一律拒绝", async () => {
    const { app, base } = await appAt()
    mkdirSync(path.join(base, "prompts", "sub"), { recursive: true })
    const put = (payload: unknown) => app.inject({
      method: "PUT", url: "/api/admin/l2-file", headers: { ...AUTH, "content-type": "application/json" }, payload: payload as never,
    })
    const newFile = await put({ path: "prompts/new.md", content: "x" })
    expect(newFile.statusCode).toBe(400)
    expect(existsSync(path.join(base, "prompts", "new.md"))).toBe(false)
    const directory = await put({ path: "prompts/sub", content: "x" })
    expect(directory.statusCode).toBe(400)
    for (const payload of [{ path: "prompts/new.md", content: 1 }, { path: 1, content: "x" }, { content: "x" }, {}, { path: ["prompts/a.md"], content: "x" }]) {
      expect((await put(payload)).statusCode, JSON.stringify(payload)).toBe(400)
      expect((await put(payload)).json()).toEqual({ ok: false, error: "路径不允许" })
    }
    const dirGet = await app.inject({ method: "GET", url: "/api/admin/l2-file?path=prompts%2Fsub", headers: AUTH })
    expect(dirGet.statusCode).toBe(400)
    for (const query of ["", "?path=", "?path=a&path=b", "?path[]=prompts%2Fa.md"]) {
      const r = await app.inject({ method: "GET", url: `/api/admin/l2-file${query}`, headers: AUTH })
      expect(r.statusCode, query).toBe(400)
      expect(r.json(), query).toEqual({ ok: false, error: "路径不允许" })
    }
    expect(readdirSync(path.join(base, "prompts"))).toEqual(["sub"])
    await app.close()
  })

  it("白名单目录内的联接点 / 符号链接不能把读写带出白名单根；列表跳过链接；写入不留临时文件", async () => {
    const { app, base } = await appAt()
    const outside = path.join(base, "eabot_config", "linked")
    mkdirSync(outside, { recursive: true })
    const secret = path.join(outside, "secret.md")
    writeFileSync(secret, "SYNTHETIC-SECRET-MARKER", "utf8")
    const link = path.join(base, "prompts", "config-link")
    symlinkSync(path.join(base, "eabot_config"), link, "junction")
    const viaLink = `prompts/config-link/linked/secret.md`
    const linked = await app.inject({ method: "GET", url: `/api/admin/l2-file?path=${encodeURIComponent(viaLink)}`, headers: AUTH })
    expect(linked.statusCode).toBe(400)
    expect(linked.body).not.toContain("SYNTHETIC-SECRET-MARKER")
    const linkedPut = await app.inject({
      method: "PUT", url: "/api/admin/l2-file", headers: { ...AUTH, "content-type": "application/json" },
      payload: { path: viaLink, content: "overwritten" },
    })
    expect(linkedPut.statusCode).toBe(400)
    expect(readFileSync(secret, "utf8")).toBe("SYNTHETIC-SECRET-MARKER")

    writeFileSync(path.join(base, "prompts", "a.md"), "pa", "utf8")
    const list = await app.inject({ method: "GET", url: "/api/admin/l2", headers: AUTH })
    expect(list.json().files).toEqual(["prompts/a.md"])

    const put = await app.inject({
      method: "PUT", url: "/api/admin/l2-file", headers: { ...AUTH, "content-type": "application/json" },
      payload: { path: "prompts/a.md", content: "new-content" },
    })
    expect(put.statusCode).toBe(200)
    expect(readFileSync(path.join(base, "prompts", "a.md"), "utf8")).toBe("new-content")
    // 原子写入的临时文件在成功后必须消失，目录内只剩原有条目。
    expect(readdirSync(path.join(base, "prompts")).sort()).toEqual(["a.md", "config-link"])
    await app.close()
  })

  it("路径校验通过后的写入故障返回 500 固定文案：不回显路径与底层信息，旧内容不变，无临时文件残留", async () => {
    const { app, base } = await appAt()
    const file = path.join(base, "prompts", "a.md")
    writeFileSync(file, "old", "utf8")
    const rename = fs.renameSync
    // 账号 / 配置文件共用的原子写入在 rename 这一步失败（不可重试的错误码，立即失败）。
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (path.resolve(String(to)) === path.resolve(file)) throw Object.assign(new Error("synthetic EROFS"), { code: "EROFS" })
      return rename(from, to)
    })
    try {
      const failed = await app.inject({
        method: "PUT", url: "/api/admin/l2-file",
        headers: { ...AUTH, "content-type": "application/json" },
        payload: { path: "prompts/a.md", content: "new" },
      })
      expect(failed.statusCode).toBe(500)
      expect(failed.json()).toEqual({ ok: false, error: "写入失败，请稍后重试" })
      expect(failed.body).not.toContain("smbot-admin-sys-")
      expect(failed.body).not.toContain("EROFS")
      expect(failed.body).not.toContain("路径不允许")
    } finally {
      spy.mockRestore()
    }
    expect(readFileSync(file, "utf8")).toBe("old")
    expect(readdirSync(path.join(base, "prompts")).filter((name) => name.endsWith(".tmp"))).toEqual([])
    // 故障解除后同一个文件可以正常写入。
    const ok = await app.inject({
      method: "PUT", url: "/api/admin/l2-file",
      headers: { ...AUTH, "content-type": "application/json" },
      payload: { path: "prompts/a.md", content: "new" },
    })
    expect(ok.statusCode).toBe(200)
    expect(readFileSync(file, "utf8")).toBe("new")
    await app.close()
  })
})

describe("admin /api/admin/config 密钥与防线契约", () => {
  it("GET /config：密钥值形如 {secret:true,configured:boolean}，不回显明文", async () => {
    const { app } = await appAt()
    const r = await app.inject({ method: "GET", url: "/api/admin/config", headers: AUTH })
    expect(r.statusCode).toBe(200)
    const j = r.json()
    for (const key of ["agent_app_id", "agent_api_key", "ws_secret", "codehub_token"]) {
      expect(j.values[key], key).toEqual({ secret: true, configured: false })
    }
    expect(JSON.stringify(j)).not.toContain("test-token-value")
    await app.close()
  })

  it("PUT /config 拒绝密钥键（rejected 列出该键）；后端语义不变", async () => {
    const { app } = await appAt()
    const r = await app.inject({
      method: "PUT", url: "/api/admin/config",
      headers: { ...AUTH, "content-type": "application/json" },
      payload: { values: { agent_api_key: "should-not-be-written" } },
    })
    expect(r.statusCode).toBe(400)
    const j = r.json()
    expect(j.error).toContain("凭据")
    expect(j.rejected).toContain("agent_api_key")
    await app.close()
  })

  it("PUT /config 拒绝未知键（unknown 列出该键）", async () => {
    const { app } = await appAt()
    const r = await app.inject({
      method: "PUT", url: "/api/admin/config",
      headers: { ...AUTH, "content-type": "application/json" },
      payload: { values: { not_a_schema_key: 1 } },
    })
    expect(r.statusCode).toBe(400)
    const j = r.json()
    expect(j.error).toContain("未知配置项")
    expect(j.unknown).toContain("not_a_schema_key")
    await app.close()
  })

  it("PUT /config 写 L0 键返回 restartRequired + restartKeys", async () => {
    const { app, base } = await appAt()
    const r = await app.inject({
      method: "PUT", url: "/api/admin/config",
      headers: { ...AUTH, "content-type": "application/json" },
      payload: { values: { ws_url: "ws://127.0.0.1:4180" } },
    })
    expect(r.statusCode).toBe(200)
    const j = r.json()
    expect(j.ok).toBe(true)
    expect(j.restartRequired).toBe(true)
    expect(j.restartKeys).toContain("ws_url")
    const saved = JSON.parse(readFileSync(path.join(base, "eabot_config", "config.json"), "utf8"))
    expect(saved.ws_url).toBe("ws://127.0.0.1:4180")
    await app.close()
  })
})
