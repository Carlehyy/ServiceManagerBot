import { randomBytes } from "node:crypto"
import Fastify from "fastify"
import { SignJWT } from "jose"
import { it, expect, vi } from "vitest"
import { registerEditor } from "../src/admin/employee-editor.js"
import type { AcpDaemonService } from "../src/agent/acp/daemon-service.js"
import type { ManagedAgent } from "../src/agent/acp/registry.js"

it("编辑回调仅接受签名版本，复核权限，冲突后继续写副本，重复通知不会再次写入", async () => {
  const app = Fastify()
  const secret = randomBytes(32).toString("hex")
  const workspace = vi.fn(async (_host: string, p: {action: string; total: number}) => p.action === "read"
    ? { data: "YWJj", size: 3, canEdit: true } : { savedName: "副本.docx", size: p.total })
  const editor = registerEditor(app, { workspace } as unknown as AcpDaemonService, {
    SMBOT_ONLYOFFICE_URL: "https://docs.example", SMBOT_ONLYOFFICE_CALLBACK_ORIGIN: "https://app.example",
    SMBOT_ONLYOFFICE_SECRET: secret,
  })!
  let valid = true
  const agent = { id: "test", ownerId: 1, nodeGeneration: 7, host: { id: "host" }, profile: { cwd: "/work" } } as ManagedAgent
  const download = vi.fn(async (url: URL) => new Response("PK\x03\x04" + url.pathname))
  vi.stubGlobal("fetch", download)
  try {
    const { key, config } = await editor.start(agent, "docs/test.docx", () => valid)
    const url = new URL(config.editorConfig.callbackUrl).pathname
    const notify = async (address: string, status = 6) => {
      const token = await new SignJWT({ payload: { key, url: address, status } })
        .setProtectedHeader({ alg: "HS256" }).sign(Buffer.from(secret))
      return app.inject({ url, method: "POST", headers: { authorization: "Bearer " + token }, payload: { url: "https://other.example" } })
    }
    expect((await app.inject(new URL(config.document.url).pathname)).body).toBe("abc")
    expect((await app.inject({ url, method: "POST", payload: { key, status: 6 } })).statusCode).toBe(403)
    expect((await notify("https://other.example")).json().error).toBe(1)
    expect(download).not.toHaveBeenCalled()
    valid = false
    expect((await notify("https://docs.example/a")).statusCode).toBe(403)
    valid = true
    for (let i = 0; i < 2; i++) expect((await notify("https://docs.example/a")).json().error).toBe(0)
    expect(workspace).toHaveBeenCalledTimes(2)
    expect(editor.status(key, agent.id)?.conflict).toBe("副本.docx")
    expect((await notify("https://docs.example/b", 2)).json().error).toBe(0)
    expect(workspace).toHaveBeenLastCalledWith("host", expect.objectContaining({ path: "docs/副本.docx" }), 7)
    expect(editor.status(key, agent.id)?.done).toBe(true)
  } finally { vi.unstubAllGlobals(); await app.close() }
})

it("缺少独立文档服务配置或目标电脑没有保存能力时不创建编辑会话", async () => {
  const app = Fastify()
  const daemon = { workspace: async () => ({ size: 3, data: "YWJj" }) } as unknown as AcpDaemonService
  const agent = { id: "test", ownerId: 1, nodeGeneration: 7, host: { id: "host" }, profile: { cwd: "/work" } } as ManagedAgent
  try {
    expect(registerEditor(app, daemon, {})).toBeUndefined()
    const editor = registerEditor(app, daemon, { SMBOT_ONLYOFFICE_URL: "https://docs.example",
      SMBOT_ONLYOFFICE_CALLBACK_ORIGIN: "https://app.example", SMBOT_ONLYOFFICE_SECRET: randomBytes(32).toString("hex") })!
    await expect(editor.start(agent, "test.docx", () => true)).rejects.toThrow()
    await expect(editor.start(agent, "test.exe", () => true)).rejects.toThrow()
  } finally { await app.close() }
})
