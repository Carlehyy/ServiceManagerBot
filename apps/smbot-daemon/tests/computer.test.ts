import "./fixtures/private-env.js"
import { randomUUID, createHash } from "node:crypto"
import {
  mkdtempSync,
  rmSync,
  realpathSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  symlinkSync,
  readdirSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, expect, vi, afterEach } from "vitest"
import { startDaemonHarness } from "../../smbot/tests/fixtures/daemon-harness.js"
import { Computers, type Card, type Policy } from "../../smbot/src/personal-assistant/computers.js"
import { DaemonHubError } from "../../smbot/src/agent/acp/daemon-hub.js"
import { DAEMON_RPC_ERROR } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { ComputerOperations } from "../src/computer.js"
import { DaemonClient } from "../src/client.js"
import { silentLogger } from "../src/log.js"
import { parseServerAddress } from "../src/transport.js"
import { DAEMON_VERSION } from "../src/version.js"

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pc-")))
  const pc = new ComputerOperations()
  const devices = ["a", "b"].map((id) => ({
    id,
    name: "电脑" + id,
    state: "online",
    os: process.platform === "win32" ? ("windows" as const) : ("macos" as const),
    generation: 1,
    pairing: id,
  }))
  const backend = {
    personalComputers: (id: number) => (id === 1 ? devices : []),
    computer: vi.fn(async (_owner: number, _host: string, _generation: number, p: unknown) => pc.run(p)),
  }
  const api = new Computers(home, backend)
  const who = { id: 1, owner: "synthetic", valid: () => true }
  const post = (body: unknown) => api.control(who, body)
  afterEachCleanup.push(() => {
    api.close()
    pc.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { home, pc, devices, backend, api, who, post }
}
const afterEachCleanup: Array<() => void> = []
afterEach(() => {
  for (const fn of afterEachCleanup.splice(0)) fn()
})

it("MCP 只准备命令，成员不能跨设备、跨配对或复用已撤销的授权", async () => {
  const { post, api, backend, devices, who } = fixture()
  expect(await api.turn(who, "不要操作电脑", false, new AbortController().signal)).toBeUndefined()
  const turn = await api.turn(who, "在电脑a执行检查", false, new AbortController().signal)
  const tool = turn!.provider.tools.find((t) => t.name === "prepare_command")!
  try {
    if (tool.effect === "write") throw Error()
    await tool.execute({ host: "a", command: "echo 42", cwd: "~" }, [])
    expect(backend.computer).not.toHaveBeenCalled()
    const id = turn!.jobs[0]!.id
    await expect(api.control({ ...who, id: 2 }, { op: "confirm", id, remember: false })).rejects.toThrow()
    devices[0]!.pairing = "new"
    await expect(post({ op: "confirm", id, remember: false })).rejects.toThrow()
    devices[0]!.pairing = "a"
    devices[0]!.generation++
    await expect(post({ op: "confirm", id, remember: false })).rejects.toThrow()
    expect(backend.computer).not.toHaveBeenCalled()
    const read = await api.turn(who, "查看电脑", true, new AbortController().signal)
    expect(read!.provider.tools.map((t) => t.name)).not.toContain("prepare_command")
    await read!.provider.close?.()
  } finally {
    await turn!.provider.close?.()
  }
})
it("设备授权按版本保存，排除目录及其链接不能读取，撤权阻断后续下载", async () => {
  const { home, post, pc } = fixture()
  const secret = join(home, "restricted")
  mkdirSync(secret)
  writeFileSync(join(secret, "test"), "private")
  symlinkSync(secret, join(home, "alias"), "junction")
  const file = join(home, "test")
  writeFileSync(file, "public")
  const policy = (await post({ op: "settings", host: "a" })) as Policy
  const saved = (await post({ op: "save", policy: { ...policy, exclude: [secret], read: true } })) as Policy
  await expect(post({ op: "save", policy })).rejects.toThrow()
  for (const path of [join(home, "alias", "test"), join(secret, "test")])
    expect(await pc.run({ op: "stat", path, exclude: [secret] })).toEqual({ state: "denied" })
  const [card] = (await post({ op: "prepare", actions: [{ op: "download", host: "a", path: file }] })) as Card[]
  expect(card!.result?.state).toBe("succeeded")
  writeFileSync(file, "replacement")
  expect(await post({ op: "fetch", id: card!.id, offset: 0 })).toEqual({ state: "changed" })
  await post({ op: "save", policy: { ...saved, read: false } })
  await expect(post({ op: "fetch", id: card!.id, offset: 0 })).rejects.toThrow()
})
it("双向分块传输二进制、空文件，覆盖与超限均拒绝", async () => {
  const { home, post } = fixture()
  for (const size of [0, 262144, 262145, 33554432]) {
    const name = "样例 版本(" + size + ").bin",
      data = Buffer.alloc(size, 0xff)
    const [upload] = (await post({ op: "prepare", actions: [{ op: "upload", host: "a", path: home }] })) as Card[]
    const id = upload!.id
    await expect(post({ op: "attach", id, name, size: 33554433, offset: 0, data: "" })).rejects.toThrow()
    for (let offset = 0; offset === 0 || offset < size; offset += 262144)
      await post({
        op: "attach",
        id,
        name,
        size,
        offset,
        data: data.subarray(offset, offset + 262144).toString("base64"),
      })
    expect(await post({ op: "confirm", id, remember: false })).toMatchObject({ result: { state: "succeeded" } })
    const file = join(home, name)
    expect(readFileSync(file).equals(data)).toBe(true)
    const [down] = (await post({ op: "prepare", actions: [{ op: "download", host: "a", path: file }] })) as Card[]
    await post({ op: "confirm", id: down!.id, remember: false })
    for (let offset = 0; offset === 0 || offset < size; offset += 262144)
      expect(
        ((await post({ op: "fetch", id: down!.id, offset })) as { data: string }).data ===
          data.subarray(offset, offset + 262144).toString("base64"),
      ).toBe(true)
    const [dup] = (await post({ op: "prepare", actions: [{ op: "upload", host: "a", path: home }] })) as Card[]
    await post({ op: "attach", id: dup!.id, name, size: 0, offset: 0, data: "" })
    expect(await post({ op: "confirm", id: dup!.id, remember: false })).toMatchObject({ result: { state: "conflict" } })
    expect(readFileSync(file).equals(data)).toBe(true)
    await expect(post({ op: "rename", id: dup!.id, name: "../escape" })).rejects.toThrow()
    await post({ op: "rename", id: dup!.id, name: name + ".new" })
    expect(await post({ op: "confirm", id: dup!.id, remember: false })).toMatchObject({
      result: { state: "succeeded" },
    })
    expect(readFileSync(file).equals(data)).toBe(true)
    expect(readFileSync(file + ".new")).toHaveLength(0)
  }
  expect(readdirSync(home).some((f) => f.startsWith(".smbot-part"))).toBe(false)
})
it("提交后回执丢失且平台重启，仅查原编号，不重放，保留终态", async () => {
  const { post, api, pc, backend, home, who } = fixture()
  const [card] = (await post({
    op: "prepare",
    actions: [{ op: "command", host: "a", cwd: home, command: "echo recovered" }],
  })) as Card[]
  const id = card!.id
  backend.computer.mockImplementationOnce(async (_u, _h, _g, p) => {
    await pc.run(p)
    throw Error("lost reply")
  })
  expect(await post({ op: "confirm", id, remember: false })).toMatchObject({ result: { state: "unknown" } })
  api.close()
  const next = new Computers(home, backend)
  try {
    const exec = (body: unknown) => next.control(who, body)
    expect(await exec({ op: "recent" })).toEqual([id])
    await expect(exec({ op: "confirm", id, remember: false })).rejects.toThrow()
    await vi.waitFor(async () =>
      expect(await exec({ op: "cards", ids: [id] })).toMatchObject([
        { result: { state: "succeeded", output: expect.stringContaining("recovered") } },
      ]),
    )
    backend.computer.mockResolvedValueOnce({ state: "unknown" })
    expect(await exec({ op: "cards", ids: [id] })).toMatchObject([{ result: { state: "succeeded", code: 0 } }])
    expect(backend.computer.mock.calls.filter((c) => (c[3] as { op: string }).op === "start")).toHaveLength(1)
  } finally {
    next.close()
  }
})
it("摘要不匹配不交付且清理临时文件", async () => {
  const { pc, home } = fixture()
  const result = await pc.run({
    op: "put",
    id: randomUUID(),
    path: join(home, "empty"),
    exclude: [],
    offset: 0,
    size: 0,
    data: "",
    digest: createHash("sha256").update("other").digest("hex"),
  })
  expect(result.state).toBe("denied")
  expect(readdirSync(home)).toHaveLength(0)
})
it("取消分块接收后清理临时文件，排除目录不可见且禁止写入", async () => {
  const { home, pc } = fixture()
  const dir = join(home, "hidden")
  mkdirSync(dir)
  const exclude = [dir]
  const id = randomUUID()
  const chunk = {
    op: "put",
    id,
    offset: 0,
    size: 2,
    data: "YQ==",
    digest: createHash("sha256").update("ab").digest("hex"),
    exclude,
  }
  expect((await pc.run({ ...chunk, path: join(dir, "secret") })).state).toBe("denied")
  expect((await pc.run({ op: "list", path: home, offset: 0, exclude })).entries).toEqual([])
  expect((await pc.run({ ...chunk, path: join(home, "allowed") })).state).toBe("running")
  await pc.run({ op: "abort", id })
  expect(readdirSync(home)).toEqual(["hidden"])
})
it("长输出被截断，超时后停止进程树", async () => {
  const { pc, home } = fixture()
  const id = randomUUID()
  const run = async (id: string, command: string) => pc.run({ op: "start", id, command, cwd: home })
  const query = async (id: string) => pc.run({ op: "status", id })
  const win = process.platform === "win32"
  await run(id, win ? "'x' * 40000" : "printf '%040000d' 1")
  await vi.waitFor(async () => expect(await query(id)).toMatchObject({ state: "succeeded", truncated: true }), {
    timeout: 5000,
  })
  expect((await query(id)).output).toHaveLength(32768)
  const slow = randomUUID()
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    await run(slow, win ? "Start-Sleep 30" : "sleep 30")
    vi.advanceTimersByTime(120000)
  } finally {
    vi.useRealTimers()
  }
  await vi.waitFor(async () => expect((await query(slow)).state).toBe("timeout"), { timeout: 6000 })
}, 15000)
it("真实回环配对不依赖数字员工，核对退出码，重复确认不重放，可取消", async () => {
  const { home } = fixture()
  const h = await startDaemonHarness({ configDir: join(home, "config") })
  const api = new Computers(home, h.service)
  const post = (p: unknown) => api.control({ id: 1, owner: "synthetic", valid: () => true }, p)
  const options = {
    endpoint: parseServerAddress("ws://127.0.0.1:" + h.port),
    platform: process.platform,
    pin: "0".repeat(64),
    version: DAEMON_VERSION,
    computerName: "test",
    log: silentLogger,
    runner: async () => {
      throw Error()
    },
    launch: async () => {
      throw Error()
    },
  }
  const clients: DaemonClient[] = []
  try {
    for (const name of ["test-a", "test-b"]) {
      const pairing = h.service.createPairing(1, { name })
      let nodeId = "",
        token = ""
      const pair = new DaemonClient({
        ...options,
        singleShot: true,
        authorization: "Pair " + pairing.pairingCode,
        onPaired: (v) => {
          nodeId = v.nodeId
          token = v.token
        },
      })
      expect(await pair.run()).toBe("stopped")
      const dir = join(home, name)
      mkdirSync(dir)
      const client = new DaemonClient({ ...options, authorization: "Bearer " + token, turns: { home: dir, nodeId } })
      clients.push(client)
      void client.run()
    }
    await vi.waitFor(() => expect(h.service.personalComputers(1).filter((d) => d.state === "online")).toHaveLength(2))
    expect(h.service.personalComputers(2)).toEqual([])
    const actions = h.service.personalComputers(1).map((d, i) => ({
      host: d.id,
      op: "command",
      cwd: home,
      command: i ? (process.platform === "win32" ? "Start-Sleep 30" : "sleep 30") : "echo marker; exit 7",
    }))
    const jobs = (await post({ op: "prepare", actions })) as Card[]
    for (const { id } of jobs) {
      await post({ op: "confirm", id, remember: false })
      await expect(post({ op: "confirm", id, remember: false })).rejects.toThrow()
    }
    await post({ op: "cancel", id: jobs[1]!.id })
    await vi.waitFor(
      async () => {
        const result = (await post({ op: "cards", ids: jobs.map((j) => j.id) })) as Card[]
        expect(result[0]!.result).toMatchObject({ state: "failed", code: 7, output: expect.stringContaining("marker") })
        expect(result[1]!.result?.state).toBe("cancelled")
      },
      { timeout: 5000 },
    )
  } finally {
    api.close()
    for (const c of clients) c.stop()
    await h.close()
  }
}, 15000)

it("指定唯一电脑运行命令时无需用户提供编号，目标重名或错配时不自动选择", async () => {
  const { api, backend, devices, who } = fixture()
  devices[0]!.name = "测试苹果甲"
  const prepare = async (args: Record<string, string>) => {
    const turn = await api.turn(
      who,
      "在测试苹果甲电脑运行命令 echo 42 ，工作目录填 ~",
      false,
      new AbortController().signal,
    )
    try {
      if (devices[0]!.name !== devices[1]!.name)
        expect(turn!.provider.tools.map((t) => t.name)).toEqual(["prepare_command"])
      const tool = turn!.provider.tools.find((t) => t.name === "prepare_command")!
      if (tool.effect === "write") throw Error()
      await tool.execute({ command: "echo 42", ...args }, [])
      return turn!.jobs.map((j) => j.action)
    } finally {
      await turn!.provider.close?.()
    }
  }
  expect(await prepare({})).toEqual([{ op: "command", host: "a", command: "echo 42", cwd: "~" }])
  await expect(prepare({ host: "b" })).rejects.toThrow()
  devices[1]!.name = devices[0]!.name
  expect(await prepare({ host: "a" })).toEqual([])
  expect(backend.computer).not.toHaveBeenCalled()
})

it("指定电脑和完整路径的收发请求只提供对应的工具，不提供正文给模型", async () => {
  const { api, who, backend } = fixture()
  for (const [text, name, op] of [
    ["从电脑a取回文件 ~/report.txt 给我下载", "download_file", "download"],
    ["上传文件到电脑a的 ~/report 目录", "upload_file", "upload"],
  ] as const) {
    const turn = await api.turn(who, text, false, new AbortController().signal)
    try {
      expect(turn!.provider.tools.map((t) => t.name)).toEqual([name])
      const tool = turn!.provider.tools[0]!
      if (tool.effect === "write") throw Error()
      const path = op === "download" ? "~/report.txt" : "~/report"
      await tool.execute({ path }, [])
      expect(turn!.jobs.map((j) => j.action)).toEqual([{ op, host: "a", path }])
    } finally {
      await turn!.provider.close?.()
    }
  }
  expect(backend.computer).not.toHaveBeenCalled()
})

it("只把目标位置中完整引用的本人电脑名当作设备，不把引文或命令参数当作授权", async () => {
  const { api, backend, devices, who } = fixture()
  devices[0]!.name = "网页验收甲-1352"
  devices[1]!.name = "网页验收甲"
  const turn = (s: string) => api.turn(who, s, false, new AbortController().signal)
  const tools = async (s: string) => {
    const t = await turn(s)
    try {
      return t?.provider.tools.map((tool) => tool.name)
    } finally {
      await t?.provider.close?.()
    }
  }
  const prompt = "请在「网页验收甲-1352」这台电脑上运行命令 echo 42"
  const t = await turn(prompt)
  try {
    expect(t!.provider.tools.map((tool) => tool.name)).toEqual(["prepare_command"])
    const tool = t!.provider.tools[0]!
    if (tool.effect === "write") throw Error()
    await tool.execute({ command: "echo 42" }, [])
    expect(t!.jobs.map((j) => j.action.host)).toEqual(["a"])
    await expect(tool.execute({ host: "b", command: "echo 42" }, [])).rejects.toThrow()
  } finally {
    await t?.provider.close?.()
  }
  expect(await tools('从“网页验收甲-1352”取回文件 ~/report.txt')).toEqual(["download_file"])
  expect(await tools('上传文件到"网页验收甲-1352"的 ~/files 目录')).toEqual(["upload_file"])
  expect(await tools("转述「在网页验收甲-1352电脑执行命令」")).toBeUndefined()
  expect(await tools("在电脑上运行命令 echo 「网页验收甲-1352」")).toContain("list_computers")
  expect(await tools("不要在「网页验收甲-1352」执行命令，在电脑上运行命令 echo 42")).toContain("list_computers")
  devices[1]!.name = devices[0]!.name
  expect(await tools(prompt)).toContain("list_computers")
  expect(backend.computer).not.toHaveBeenCalled()
})

it.each([
  ["在办公电脑二上执行命令 echo 42", "b"],
  ["在办公电脑二上执行命令 echo 命令结果", "b"],
  ["在「办公电脑」上执行命令 echo 办公电脑二", "a"],
  ["在办公电脑上执行命令 echo 办公电脑二", "a"],
  ["在办公电脑二上运行命令 echo 办公电脑", "b"],
])("只认明确指定的目标，忽略名称前缀及命令参数中的另一台电脑 %s", async (text, id) => {
  const { api, devices, who, backend } = fixture()
  devices[0]!.name = "办公电脑"
  devices[1]!.name = "办公电脑二"
  const t = (await api.turn(who, text, false, new AbortController().signal))!
  try {
    const tool = t.provider.tools.find(item => item.name === "prepare_command")!
    if (tool.effect === "write") throw Error()
    const command = text.slice(text.indexOf("echo"))
    await expect(tool.execute({ host: id === "a" ? "b" : "a", command }, [])).rejects.toThrow()
    await tool.execute({ command }, [])
    await tool.execute({ command }, [])
    expect(t.jobs.map(j => j.action.host)).toEqual([id])
    expect(backend.computer).not.toHaveBeenCalled()
  } finally {
    await t.provider.close?.()
  }
})

it.each(["查看电脑a上次命令的执行结果", "查询电脑a的命令执行状态", "电脑a这条命令执行得怎么样了？"])("询问上次结果不提供新命令预览 %s", async text => {
  const { api, who } = fixture()
  const t = (await api.turn(who, text, false, new AbortController().signal))!
  try {
    const tools = t.provider.tools.map(item => item.name)
    expect(tools).toContain("get_command_result")
    expect(tools).not.toContain("prepare_command")
    const result = t.provider.tools.find(item => item.name === "get_command_result")!
    if (result.effect === "write") throw Error()
    expect(await result.execute({}, [])).toContain("没有可用任务")
    await expect(result.execute({ host: "b" }, [])).rejects.toThrow()
  } finally {
    await t.provider.close?.()
  }
})

it.each([
  "在办公电脑和办公电脑二上执行命令 echo 42",
  "在「办公电脑」和「办公电脑二」上执行命令 echo 42",
  "在办公电脑上执行 echo 42，再在办公电脑二上执行 echo 42",
])("保留分别点名的两台电脑 %s", async text => {
  const { api, devices, who, backend } = fixture()
  devices[0]!.name = "办公电脑"
  devices[1]!.name = "办公电脑二"
  const t = (await api.turn(who, text, false, new AbortController().signal))!
  try {
    const tool = t.provider.tools.find(item => item.name === "prepare_command")!
    if (tool.effect === "write") throw Error()
    for (const host of ["a", "b"]) await tool.execute({ host, command: "echo 42" }, [])
    expect(t.jobs.map(j => j.action.host)).toEqual(["a", "b"])
    expect(backend.computer).not.toHaveBeenCalled()
  } finally {
    await t.provider.close?.()
  }
})

it("目录工具能按偏移读取第二页，不漏掉第 101 个文件", async () => {
  const { api, who, home, post } = fixture()
  const path = join(home, "目录")
  mkdirSync(path)
  for (let n = 0; n < 100; n++) writeFileSync(join(path, String(n)), "")
  writeFileSync(join(path, "最后.xlsx"), "101")
  const policy = await post({ op: "settings", host: "a" }) as Policy
  await post({ op: "save", policy: { ...policy, read: true } })
  const t = await api.turn(who, "在电脑a上查看目录", false, new AbortController().signal)
  try {
    const tool = t!.provider.tools.find(t => t.name === "list_directory")!
    if (tool.effect === "write") throw Error()
    const page = async (offset: number) => JSON.parse(await tool.execute({ host: "a", path, offset }, []))
    expect((await page(0)).more).toBe(true)
    expect(await page(100)).toMatchObject({ more: false, entries: [{ name: "最后.xlsx" }] })
    await expect(page(-1)).rejects.toThrow()
  } finally { await t?.provider.close?.() }
})

it.each(["cancel", "failed", "truncated", "revoked", "repaired", "unknown"] as const)(
  "连续任务遇到 %s 不使用原回执继续，也不能越过等待卡",
  async reason => {
    const { api, who, post, backend, devices } = fixture()
    const t = (await api.turn(who, "在电脑a上先执行 echo 1，然后执行 echo 2", false, new AbortController().signal))!
    try {
      const tool = t.provider.tools.find(t => t.name === "prepare_command")!
      if (tool.effect === "write") throw Error()
      await tool.execute({ command: "echo 1" }, [])
      await tool.execute({ command: "echo 2" }, [])
      expect(t.jobs).toHaveLength(1)
      const id = t.jobs[0]!.id
      const ticket = api.next(who, [id])!
      expect(ticket).toBeTruthy()
      expect(api.next({ ...who, id: 2 }, [id])).toBeUndefined()
      backend.computer.mockResolvedValueOnce({
        state: reason === "failed" || reason === "unknown" ? reason : "succeeded",
        truncated: reason === "truncated", code: 0,
      })
      if (reason === "cancel") await post({ op: "cancel", id })
      else await post({ op: "confirm", id, remember: false })
      if (reason === "revoked") await post({ op: "save", policy: await post({ op: "settings", host: "a" }) })
      if (reason === "repaired") devices[0]!.generation++
      expect(() => api.completed(who, [id], ticket)).toThrow()
      expect(backend.computer).toHaveBeenCalledTimes(reason === "cancel" ? 0 : 1)
    } finally { await t.provider.close?.() }
  },
)

it("老电脑首次授权只对本次配对生效，持久化后撤权立即阻止自动执行", async () => {
  const { post, who, home, api, devices, backend } = fixture()
  backend.computer.mockResolvedValue({ state: "succeeded", code: 0 })
  const action = { op: "command", host: "a", command: "echo example", cwd: home }
  const prepare = async (host = "a") => (await post({ op: "prepare", actions: [{ ...action, host }], execute: true }) as Card[])[0]!
  const j = await prepare()
  expect(backend.computer).not.toHaveBeenCalled()
  await expect(api.control({ ...who, id: 2 }, { op: "authorize", id: j.id })).rejects.toThrow()
  await post({ op: "authorize", id: j.id })
  await expect(post({ op: "authorize", id: j.id })).rejects.toThrow()
  const reopened = new Computers(home, backend)
  try {
    await reopened.control(who, { op: "prepare", actions: [action], execute: true })
    expect(backend.computer).toHaveBeenCalledTimes(2)
  } finally { reopened.close() }
  expect((await prepare("b")).result).toBeUndefined()
  const policy = await post({ op: "settings", host: "a" }) as Policy
  await post({ op: "save", policy: { ...policy, full: false } })
  expect((await prepare()).result).toBeUndefined()
  await expect(post({ op: "save", policy })).rejects.toThrow()
  devices[0]!.generation++
  expect((await prepare()).result).toBeUndefined()
  expect(backend.computer).toHaveBeenCalledTimes(2)
})

it("完全控制的上传选文件即发送，重名不覆盖，读取仍尊重排除目录", async () => {
  const { post, devices, home } = fixture()
  Object.assign(devices[0]!, { assistantControl: true })
  const put = async (value: string) => {
    const [card] = await post({ op: "prepare", actions: [{ op: "upload", host: "a", path: home }] }) as Card[]
    return post({ op: "attach", id: card!.id, name: "file.txt", offset: 0, size: 1, data: Buffer.from(value).toString("base64") })
  }
  expect(await put("1")).toMatchObject({ result: { state: "succeeded" } })
  expect(await put("2")).toMatchObject({ result: { state: "conflict" } })
  expect(readFileSync(join(home, "file.txt"), "utf8")).toBe("1")
  const policy = await post({ op: "settings", host: "a" }) as Policy
  await post({ op: "save", policy: { ...policy, exclude: [home] } })
  expect(await post({ op: "prepare", actions: [{ op: "read", host: "a", path: join(home, "file.txt") }] }))
    .toMatchObject([{ result: { state: "denied" } }])
})

it("完全控制区分所有文件和所有电脑，示例与仅要命令不会提交操作", async () => {
  const { api, devices, who, backend } = fixture()
  for (const d of devices) Object.assign(d, { assistantControl: true })
  const jobs = async (text: string) => {
    const t = await api.turn(who, text, false, new AbortController().signal)
    if (!t) return []
    try {
      const tool = t.provider.tools.find(x => x.name === "prepare_command")
      if (!tool || tool.effect === "write") return []
      for (const host of ["a", "b"]) await tool.execute({ host, command: "echo ok" }, [])
      return t.jobs.map(j => j.device.id)
    } finally {
      await t.provider.close?.()
    }
  }
  expect(await jobs("在电脑上检查所有文件并执行命令")).toEqual([])
  expect(await jobs("在所有电脑上执行命令 echo ok")).toEqual(["a", "b"])
  expect(await jobs("在所有电脑上如何执行命令？")).toEqual([])
  expect(await jobs("在所有电脑上只生成命令")).toEqual([])
  expect(backend.computer).not.toHaveBeenCalled()
})

it.each([
  ["整理一下「收件箱」文件夹，按类型归类，同名的都要保留", "prepare_command"],
  ["把各项目最新的报告打成一个压缩包发给我", "download_file"],
  ["汇总目录里的已审核开支，给我一张可下载的表格", "read_file"],
  ["帮我查查日志文件夹里备份为什么失败，后来恢复了吗", "read_file"],
])("文件任务只描述目标也能根据本人电脑的回执继续 %s", async (goal, required) => {
  const { api, devices, backend, who } = fixture()
  Object.assign(devices[0]!, { assistantControl: true })
  const text = "在「电脑a」电脑上，" + goal
  const open = (previous?: ReturnType<typeof api.completed>) =>
    api.turn(who, text, false, new AbortController().signal, "normal", previous)
  const t = (await open())!
  try {
    expect(t.flow).toBe(true)
    expect(t.provider.tools.map(tool => tool.name)).toContain(required)
    const command = t.provider.tools.find(tool => tool.name === "prepare_command")!
    if (command.effect === "write") throw Error()
    backend.computer.mockResolvedValue({ state: "succeeded", code: 0, output: "phase one" })
    await command.execute({ command: "echo phase" }, [])
    const id = t.jobs[0]!.id
    const ticket = api.next(who, [id])!
    expect(ticket).toBeTruthy()
    expect(() => api.completed(who, [id], ticket)).toThrow()
    await api.dispatch(who, id)
    const resumed = (await open(api.completed(who, [id], ticket)))!
    try {
      expect(resumed.data).toContain("phase one")
      const repeat = resumed.provider.tools.find(tool => tool.name === "prepare_command")!
      if (repeat.effect === "write") throw Error()
      await repeat.execute({ command: "echo phase" }, [])
      expect(resumed.jobs).toHaveLength(0)
      expect(backend.computer).toHaveBeenCalledTimes(1)
    } finally { await resumed.provider.close?.() }
  } finally { await t.provider.close?.() }
})

it.each([
  ["在电脑a上执行 echo 整理文件夹", false],
  ["在电脑a上汇总目录中的开支", true],
  ["在电脑a和电脑b上整理目录", false],
  ["在电脑a上上传文件到 ~/目录", false],
  ["在电脑a上查看上次命令执行结果", false],
])("单条命令、只读、多目标与直接传输不扩展为连续任务 %s", async (text, readOnly) => {
  const { api, who } = fixture()
  const t = await api.turn(who, text, readOnly, new AbortController().signal)
  try {
    expect(t?.flow).toBeFalsy()
    if (readOnly) expect(t?.provider.tools.some(tool => tool.name === "prepare_command")).toBeFalsy()
  } finally { await t?.provider.close?.() }
})

it("整理后复查同一目录读到新清单，不重复执行原命令", async () => {
  const { api, devices, backend, who, home } = fixture()
  Object.assign(devices[0]!, { assistantControl: true })
  const open = (previous?: ReturnType<typeof api.completed>) =>
    api.turn(who, "在电脑a上整理文件夹", false, new AbortController().signal, "normal", previous)
  const t = (await open())!
  try {
    const list = t.provider.tools.find(x => x.name === "list_directory")!
    const command = t.provider.tools.find(x => x.name === "prepare_command")!
    if (list.effect === "write" || command.effect === "write") throw Error()
    await list.execute({ path: home }, [])
    backend.computer.mockResolvedValueOnce({ state: "succeeded", code: 0 })
    await command.execute({ command: "echo ok" }, [])
    const ids = t.jobs.map(j => j.id)
    await api.dispatch(who, ids[1]!)
    writeFileSync(join(home, "after.txt"), "ok")
    const resumed = (await open(api.completed(who, ids, api.next(who, ids)!)))!
    try {
      const check = resumed.provider.tools.find(x => x.name === "list_directory")!
      if (check.effect === "write") throw Error()
      expect(await check.execute({ path: home }, [])).toContain("after.txt")
      expect(backend.computer).toHaveBeenCalledTimes(3)
    } finally { await resumed.provider.close?.() }
  } finally { await t.provider.close?.() }
})

function recoveryFlow(goal = "把出差附件文件夹打包给我下载") {
  const f = fixture()
  const { api, who, devices, backend } = f
  Object.assign(devices[0]!, { assistantControl: true })
  const ids: string[] = []
  const resume = () => api.completed(who, ids, api.next(who, ids)!)
  const open = async () => {
    const turn = (await api.turn(who, "在「电脑a」电脑上，" + goal, false,
      new AbortController().signal, "normal", ids.length ? resume() : []))!
    const call = async (name: string, args: Record<string, string> = {}) => {
      const tool = turn.provider.tools.find(x => x.name === name)!
      if (tool.effect === "write") throw Error()
      return tool.execute(args, [])
    }
    return { turn, call }
  }
  const run = async (command: string | null, result: Awaited<ReturnType<typeof backend.computer>>) => {
    const { turn, call } = await open()
    try {
      if (command) await call("prepare_command", { command })
      else await call("inspect_environment")
      const id = turn.jobs[0]!.id
      ids.push(id)
      backend.computer.mockResolvedValueOnce(result)
      await api.dispatch(who, id)
      return (await api.control(who, { op: "cards", ids: [id] }) as Card[])[0]!
    } finally { await turn.provider.close?.() }
  }
  return { ...f, run, resume, open }
}

const absent = { state: "failed", code: 127, output: "sh: zip: command not found" } as const

it("环境检查和纠错都经过真实回执，不重发失败命令，改用可用工具后能交付", async () => {
  const { run, open, home, backend } = recoveryFlow()
  const probe = await run(null, { state: "succeeded", code: 0, output: "ditto zip" })
  expect(probe.probe).toBe(true)
  expect((await run("zip files.zip a", absent)).repair?.retry).toBe(true)
  const { turn, call } = await open()
  try {
    expect(turn.data).toContain("ditto zip")
    expect(turn.data).toContain('"retry":true')
    await call("prepare_command", { command: "  zip files.zip a " })
    expect(turn.jobs).toHaveLength(0)
    expect(backend.computer).toHaveBeenCalledTimes(2)
  } finally { await turn.provider.close?.() }
  await run("ditto -ck a files.zip", { state: "succeeded", code: 0 })
  const next = await open()
  try {
    const path = join(home, "files.zip")
    writeFileSync(path, "test")
    await next.call("download_file", { path })
    expect(next.turn.jobs[0]?.result?.state).toBe("succeeded")
  } finally { await next.turn.provider.close?.() }
})

it("同一目标最多修正两次，兼容 Mac 启动器丢失实际程序时的退出码", async () => {
  const { run, resume } = recoveryFlow()
  const missing = { ...absent, code: 126, output: "exec: bin/old/zip: cannot execute: No such file or directory" }
  expect((await run("zip a.zip a", missing)).repair?.retry).toBe(true)
  const option = { state: "failed", code: 1, output: "tar: illegal option -- z" } as const
  expect((await run("tar -z a", option)).repair?.retry).toBe(true)
  expect((await run("tar -vza a", option)).repair?.retry).toBe(false)
  expect(resume).toThrow()
})

it.each([
  ["复合写入", "touch marker && zip a.zip a", absent],
  ["重定向", "zip - a > a.zip", absent],
  ["可能部分执行的查找", "find . -delete -bad", { ...absent, code: 1, output: "find: invalid option" }],
  ["输出不全", "zip a.zip a", { ...absent, truncated: true }],
  ["权限拒绝", "zip a.zip a", { ...absent, output: "Permission denied: command not found" }],
  ["程序不可执行", "zip a.zip a", { ...absent, code: 126, output: "cannot execute: Permission denied" }],
  ["超时", "zip a.zip a", { ...absent, state: "timeout" }],
  ["未知", "zip a.zip a", { ...absent, state: "unknown" }],
  ["普通失败", "zip a.zip a", { ...absent, code: 1, output: "disk full" }],
] as const)("纠错不越过%s", async (_, command, result) => {
  const { run, resume } = recoveryFlow()
  expect((await run(command, result)).repair?.retry).not.toBe(true)
  expect(resume).toThrow()
})

it("可修正的失败也不能在授权变更后继续", async () => {
  const { run, resume, post } = recoveryFlow()
  await run("zip a.zip a", absent)
  expect(resume).not.toThrow()
  await post({ op: "save", policy: await post({ op: "settings", host: "a" }) })
  expect(resume).toThrow()
})

it("查询系统盘时可以纠正参数", async () => {
  const { run, resume } = recoveryFlow("帮我查一下系统盘还剩多少空间")
  const r = await run("df --output=avail /", { state: "failed", code: 1, output: "df: unrecognized option --output" })
  expect(r.repair?.retry).toBe(true)
  expect(resume).not.toThrow()
})

it("原路径缺失允许重新定位，真正的权限拒绝会阻止后续命令", async () => {
  const { open, backend, home } = recoveryFlow()
  const { call, turn } = await open()
  try {
    expect(await call("list_directory", { path: join(home, "missing") })).toContain('"retry":true')
    expect(await call("list_directory", { path: home })).toContain("succeeded")
    backend.computer.mockResolvedValueOnce({ state: "denied", output: "操作系统拒绝访问，请检查目标电脑的账号和文件访问权限。" })
    expect(await call("list_directory", { path: join(home, "private") })).toContain('"retry":false')
    await call("prepare_command", { command: "echo should-not-run" })
    expect(turn.jobs).toHaveLength(3)
  } finally { await turn.provider.close?.() }
})

it("用户指定的命令即使有完全控制也不自动改写", async () => {
  const { open, run, resume } = recoveryFlow("先执行 zip a.zip a，然后取回压缩包")
  const { turn } = await open()
  try {
    expect(turn.provider.tools.some(t => t.name === "inspect_environment")).toBe(false)
  } finally { await turn.provider.close?.() }
  expect((await run("zip a.zip a", absent)).repair).toBeUndefined()
  expect(resume).toThrow()
})

it.each(["unsent", "lost", "revoked"] as const)("自动纠错遇到通道异常 %s，只有明确未发出的请求可重新提交", async reason => {
  const { open, post, backend, api, who } = recoveryFlow()
  const { turn, call } = await open()
  try {
    await call("prepare_command", { command: "echo result" })
    const id = turn.jobs[0]!.id
    backend.computer.mockImplementationOnce(async () => {
      if (reason === "revoked") await post({ op: "save", policy: await post({ op: "settings", host: "a" }) })
      throw new DaemonHubError(reason === "lost" ? DAEMON_RPC_ERROR.TIMEOUT : DAEMON_RPC_ERROR.BUSY)
    })
    backend.computer.mockResolvedValueOnce({ state: "running" })
    await api.dispatch(who, id)
    const starts = backend.computer.mock.calls.map(c => c[3])
    expect(starts).toHaveLength(reason === "unsent" ? 2 : 1)
    expect(starts.every(p => (p as { id: string }).id === id)).toBe(true)
    if (reason === "revoked") {
      expect(() => api.completed(who, [id], api.next(who, [id])!)).toThrow()
      return
    }
    backend.computer.mockReset()
    backend.computer.mockResolvedValueOnce({ state: "unknown" })
    backend.computer.mockResolvedValueOnce({ state: "succeeded", code: 0 })
    const cards = await post({ op: "cards", ids: [id] }) as Card[]
    expect(cards[0]?.result?.state).toBe("succeeded")
    expect(backend.computer.mock.calls.map(c => c[3])).toEqual([{ op: "status", id }, { op: "status", id }])
  } finally { await turn.provider.close?.() }
})

it.skipIf(process.platform !== "darwin")("Mac 自动汇总时按中文状态准确筛选，未结算和撤销不计入", async () => {
  const { open, home, who, api, post } = recoveryFlow("请汇总目录下已结算的订单，给我一张可下载的表格")
  writeFileSync(join(home, "orders.csv"), "已结算,12\n未结算,80\n已撤销,20\n")
  const { turn, call } = await open()
  try {
    await call("prepare_command", { cwd: home, command: `awk -F, '$1=="已结算"{total+=$2} END{print total}' orders.csv` })
    const id = turn.jobs[0]!.id
    await api.dispatch(who, id)
    await vi.waitFor(async () => {
      const [c] = await post({ op: "cards", ids: [id] }) as Card[]
      expect(c?.result).toMatchObject({ state: "succeeded", code: 0, output: "12\n" })
    })
  } finally { await turn.provider.close?.() }
})
