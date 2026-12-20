import Fastify from "fastify"
import { expect, it, vi } from "vitest"
import { registerEmployeeFiles } from "../src/admin/employee-files.js"
import type { AcpDaemonService } from "../src/agent/acp/daemon-service.js"
import type { ManagedAgent } from "../src/agent/acp/registry.js"

it("工作空间浏览可切换目标电脑绝对路径，下载跟随该路径，上传和返回仍使用登记的工作目录", async () => {
  const app = Fastify()
  const workspace = vi.fn(async () => ({ entries: [], data: "YWJj", size: 3 }))
  const agent = { ownerId: 1, host: { ownerId: 1, id: "host", os: "linux" }, profile: { cwd: "/home/user/project" } }
  registerEmployeeFiles(app, { workspace } as unknown as AcpDaemonService, () => agent as ManagedAgent)
  const url = "/api/admin/digital-employee/agents/test/files"
  try {
    const list = (directory: string) => app.inject({ url, query: { directory } })
    expect((await list("/home/user/notes")).json()).toMatchObject({ current: "/home/user/notes", parent: "/home/user" })
    expect(workspace).toHaveBeenLastCalledWith("host", { root: "/", path: "home/user/notes", action: "list", offset: 0 })
    expect((await app.inject(url + "?directory=/home/user/notes&path=a.txt&download=1")).body).toBe("abc")
    expect(workspace).toHaveBeenLastCalledWith("host", { root: "/", path: "home/user/notes/a.txt", action: "read", offset: 0 })
    expect((await app.inject({ method: "POST", url: url + "?directory=/other", payload: { name: "a", data: "YWJj" } })).statusCode).toBe(200)
    expect(workspace).toHaveBeenLastCalledWith("host", expect.objectContaining({ root: agent.profile.cwd, action: "upload" }))
    expect((await app.inject(url)).json().current).toBe(agent.profile.cwd)
    expect((await list("/")).json().parent).toBeNull()
    workspace.mockClear()
    for (const bad of ["relative", "/home/../etc", "//remote/share", "D:/files"]) expect((await list(bad)).statusCode).toBe(400)
    expect(workspace).not.toHaveBeenCalled()
    agent.host.os = "windows"
    expect((await list("D:/notes")).json()).toMatchObject({ current: "D:\\notes", parent: "D:\\" })
    expect(workspace).toHaveBeenLastCalledWith("host", { root: "D:\\", path: "notes", action: "list", offset: 0 })
    expect((await list("\\\\remote\\share")).statusCode).toBe(400)
    agent.host.ownerId++
    expect((await list("D:/notes")).statusCode).toBe(400)
  } finally { await app.close() }
})
