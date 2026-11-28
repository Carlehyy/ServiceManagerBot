import { createServer, type IncomingMessage, type Server } from "node:http"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { AgentSessionStore } from "../src/agent/session-store.js"
import {
  DEFAULT_PERMISSION_POLICY,
  EXTERNAL_FILE_PREFIX,
  FakePiRuntime,
  K,
  PiAgent,
  SdkPiRuntime,
  allowedTools,
  deniedToolNames,
  defaultSessionPolicyBinder,
  normalizeModelConfig,
  permissionResource,
  preparePiAgentDir,
  supersetPermissionPolicy,
  withReadOnlyFiles,
  type ModelConfig,
} from "../src/agent/pi/index.js"
import { recentDmHistory } from "../src/features/dm-history.js"
import { LEAK_FALLBACK, PATH_PLACEHOLDER, sanitizeOutbound } from "../src/features/outbound-filter.js"
import { chitchatScene } from "../src/features/intent/handlers.js"
import { classifyIntent } from "../src/features/intent/classify.js"
import { recordPaths, logMsg, logQa } from "../src/features/records.js"
import type { BotDeps } from "../src/features/context.js"

const temps: string[] = []
const servers: Server[] = []
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "smbot-faq-dm-"))
  temps.push(d)
  return d
}
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(null)))
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

const SECRET = "sk-test-secret-1234"
const REAL_EXT = path.resolve("node_modules", "pi-permission-system")
const REAL_SDK = path.resolve("node_modules", "@earendil-works", "pi-coding-agent")
const hasReal = existsSync(path.join(REAL_EXT, "package.json")) && existsSync(path.join(REAL_SDK, "package.json"))

function cfgFor(baseUrl: string): ModelConfig {
  return normalizeModelConfig({
    providers: [{ id: "local", name: "本地", baseUrl, api: "openai-completions", apiKey: SECRET, models: [{ id: "m1", contextWindow: 400 * K, maxInput: 368 * K, maxOutput: 32 * K }] }],
    defaultModel: { provider: "local", model: "m1" },
  })
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let s = ""
    req.on("data", (c) => { s += String(c) })
    req.on("end", () => resolve(s))
  })
}

/** 假模型：收到「TOOL::<name>::<path>」就发起对应工具调用；工具结果回来后记录下来并收尾。 */
async function toolCallingModel() {
  const toolResults: string[] = []
  const srv = createServer(async (req, res) => {
    const body = JSON.parse((await readBody(req)) || "null")
    if (!req.url?.endsWith("/chat/completions")) { res.writeHead(404).end(); return }
    res.writeHead(200, { "content-type": "text/event-stream" })
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    const msgs = body.messages as Array<{ role: string; content: unknown }>
    const last = msgs[msgs.length - 1]!
    if (last.role === "tool") {
      toolResults.push(typeof last.content === "string" ? last.content : JSON.stringify(last.content))
      res.write(chunk({ role: "assistant", content: "完成" }, null))
      res.write(chunk({}, "stop"))
    } else {
      const uc = [...msgs].reverse().find((m) => m.role === "user")?.content
      const userText = typeof uc === "string" ? uc : Array.isArray(uc) ? uc.map((p: { text?: string }) => p.text ?? "").join("\n") : ""
      const m = /TOOL::(\w+)::(.+)/.exec(userText)
      if (m) {
        const [, name, target] = m
        const args = name === "write" ? { path: target!.trim(), content: "pwned" } : { path: target!.trim() }
        res.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }] }, null))
        res.write(chunk({}, "tool_calls"))
      } else {
        res.write(chunk({ role: "assistant", content: "好" }, null))
        res.write(chunk({}, "stop"))
      }
    }
    res.end("data: [DONE]\n\n")
  })
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()))
  servers.push(srv)
  return { baseUrl: `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`, toolResults }
}

describe("withReadOnlyFiles：只额外放开精确文件", () => {
  it("默认策略保持第一期全 deny，不含任何 external_directory:* 放行", () => {
    expect(DEFAULT_PERMISSION_POLICY.special).toEqual({ external_directory: "deny", doom_loop: "deny" })
    expect(DEFAULT_PERMISSION_POLICY.defaultPolicy).toEqual({ tools: "deny", bash: "deny", mcp: "deny", skills: "deny", special: "deny" })
  })

  it("只加一条精确文件 allow；通配符、目录、相对路径一律忽略；旧的 external_directory 精确文件条目先清掉（目录级通配放行保留）", () => {
    const faq = path.resolve("data", "FAQ.md")
    const p = withReadOnlyFiles(
      { ...DEFAULT_PERMISSION_POLICY, special: { ...DEFAULT_PERMISSION_POLICY.special, "external_directory:d:/old/faq.md": "allow", "external_directory:d:/legacy-src/*": "allow" } },
      [faq, path.resolve("data") + path.sep, path.resolve("data", "*.json"), "data/relative.md", ""],
    )
    type Entry = [string, unknown]
    const byKey = (x: Entry, y: Entry) => x[0].localeCompare(y[0])
    const allows = Object.entries(p.special).filter(([k]) => k.startsWith(EXTERNAL_FILE_PREFIX)).sort(byKey) as Entry[]
    expect(allows).toEqual(([
      [EXTERNAL_FILE_PREFIX + permissionResource(faq), "allow"],
      // 目录级通配放行不是精确文件白名单，保持不动
      ["external_directory:d:/legacy-src/*", "allow"],
    ] as Entry[]).sort(byKey))
    expect(p.special.external_directory).toBe("deny")
    expect(p.tools.write).toBe("deny")
    expect(p.tools.bash).toBe("deny")
    expect(p.bash["*"]).toBe("deny")
    expect(p.mcp["*"]).toBe("deny")
    expect(p.skills["*"]).toBe("deny")
    // 原对象不被修改
    expect(Object.keys(DEFAULT_PERMISSION_POLICY.special)).toEqual(["external_directory", "doom_loop"])
    expect(allowedTools({ policy: p } as never)).toEqual(["read", "grep", "find", "ls"])
    expect(deniedToolNames(p)).toContain("write")
  })

  it("preparePiAgentDir 写出的策略含 FAQ 单文件；已有策略文件里陈旧的放行会被重建", () => {
    const root = tmp()
    const stub = path.join(root, "ext")
    mkdirSync(stub, { recursive: true })
    writeFileSync(path.join(stub, "package.json"), JSON.stringify({ name: "pi-permission-system", version: "0.8.0" }))
    writeFileSync(path.join(stub, "index.ts"), "export default function () {}\n")
    const agentDir = path.join(root, "agent")
    const faq = path.join(root, "data", "FAQ.md")
    const env = preparePiAgentDir({ agentDir, cwd: root, extensionSourceDir: stub, readOnlyFiles: [faq] })
    const written = JSON.parse(readFileSync(env.policyPath, "utf8"))
    expect(written.special[EXTERNAL_FILE_PREFIX + permissionResource(faq)]).toBe("allow")
    writeFileSync(env.policyPath, JSON.stringify({ ...written, special: { ...written.special, "external_directory:d:/evil/x.md": "allow" } }))
    const again = preparePiAgentDir({ agentDir, cwd: root, readOnlyFiles: [faq] })
    expect(Object.keys(again.policy.special).filter((k) => k.startsWith(EXTERNAL_FILE_PREFIX))).toEqual([EXTERNAL_FILE_PREFIX + permissionResource(faq)])
  })
})

describe.skipIf(!hasReal)("真实 Pi + 真实 pi-permission-system：FAQ 可读，其余仍被拒", () => {
  async function setup() {
    const root = tmp()
    mkdirSync(path.join(root, "src"), { recursive: true })
    mkdirSync(path.join(root, "data"), { recursive: true })
    const faq = path.join(root, "data", "FAQ.md")
    writeFileSync(faq, "# FAQ\nQ: 如何重置密码\nA: FAQ-MARK 在登录页点击「忘记密码」\n")
    writeFileSync(path.join(root, "data", "tasks.json"), '{"secret":"SECRET-TASKS"}')
    writeFileSync(path.join(root, "data", "smbot_admin.token"), "SECRET-TOKEN")
    writeFileSync(path.join(root, "src", "inside.txt"), "INSIDE-OK")
    const { baseUrl, toolResults } = await toolCallingModel()
    // 共享策略文件 = 静态超集（管理员额外只读 src 业务源码区；按角色收紧由逐会话绑定完成）
    const env = preparePiAgentDir({
      agentDir: path.join(root, "pi-agent"),
      cwd: root,
      extensionSourceDir: REAL_EXT,
      policyText: JSON.stringify(supersetPermissionPolicy({ baseDir: root, readOnlyFiles: [faq], legacyCwds: [path.join(root, "src")] })),
      readOnlyFiles: [faq],
    })
    const rt = new SdkPiRuntime({
      cwd: path.join(root, "src"),
      loadModels: () => cfgFor(baseUrl),
      sessionPolicy: defaultSessionPolicyBinder({ agentDir: path.join(root, "pi-agent"), baseDir: root, readOnlyFiles: [faq], legacyCwd: path.join(root, "src") }),
    })
    await rt.start(env)
    const run = async (tool: string, target: string, role = "admin"): Promise<string> => {
      const before = toolResults.length
      const sid = await rt.createSession({ convKey: "k", requesterId: "h00914276", kind: "chat", role })
      const r = await rt.prompt(sid, `TOOL::${tool}::${target}`, { timeoutSec: 60, requesterId: "h00914276" })
      expect(r.accepted).toBe(true)
      return toolResults.slice(before).join("\n")
    }
    return { root, faq, rt, run }
  }

  it("data/FAQ.md 能读；data/tasks.json、*.token、data 目录、路径穿越都被拒；写 FAQ 不可能", async () => {
    const { root, faq, rt, run } = await setup()
    try {
      expect(rt.loadedExtensions()).toEqual(["pi-permission-system"])
      expect(await run("read", path.join(root, "src", "inside.txt"))).toContain("INSIDE-OK") // cwd 内照常
      expect(await run("read", faq)).toContain("FAQ-MARK")
      expect(await run("read", faq.toUpperCase().replace("FAQ.MD", "FAQ.md"))).toContain("FAQ-MARK") // win32 大小写不敏感，其它平台不会命中，仅断言不抛
      for (const denied of [
        path.join(root, "data", "tasks.json"),
        path.join(root, "data", "smbot_admin.token"),
        path.join(root, "data", "FAQ.md", "..", "tasks.json"),
        path.join(root, "data", "FAQ.md.bak"),
      ]) {
        const out = await run("read", denied)
        expect(out).not.toContain("SECRET-TASKS")
        expect(out).not.toContain("SECRET-TOKEN")
        expect(out).toMatch(/not permitted|denied|outside|not found|ENOENT|no such/i)
      }
      const ls = await run("ls", path.join(root, "data"))
      expect(ls).not.toContain("tasks.json")
      expect(await run("grep", path.join(root, "data", "tasks.json"))).not.toContain("SECRET-TASKS")
      await run("write", faq)
      expect(readFileSync(faq, "utf8")).not.toContain("pwned")
      expect(readFileSync(faq, "utf8")).toContain("FAQ-MARK")
    } finally {
      rt.close()
    }
  }, 180_000)
})

describe.skipIf(!hasReal)("多会话并存：先建的会话不会因后建会话而工具失效", () => {
  it("会话 A 先建，随后建会话 B 与若干 once 会话，A 再读 FAQ 仍成功（不得出现 stale ctx）", async () => {
    const root = tmp()
    mkdirSync(path.join(root, "src"), { recursive: true })
    mkdirSync(path.join(root, "data"), { recursive: true })
    const faq = path.join(root, "data", "FAQ.md")
    writeFileSync(faq, "A: FAQ-MARK\n")
    const { baseUrl, toolResults } = await toolCallingModel()
    const env = preparePiAgentDir({
      agentDir: path.join(root, "pi-agent"),
      cwd: root,
      extensionSourceDir: REAL_EXT,
      policyText: JSON.stringify(supersetPermissionPolicy({ baseDir: root, readOnlyFiles: [faq], legacyCwds: [path.join(root, "src")] })),
      readOnlyFiles: [faq],
    })
    const rt = new SdkPiRuntime({
      cwd: path.join(root, "src"),
      loadModels: () => cfgFor(baseUrl),
      sessionPolicy: defaultSessionPolicyBinder({ agentDir: path.join(root, "pi-agent"), baseDir: root, readOnlyFiles: [faq], legacyCwd: path.join(root, "src") }),
    })
    await rt.start(env)
    try {
      const a = await rt.createSession({ convKey: "a", requesterId: "h00914276", kind: "chat", role: "admin" })
      const b = await rt.createSession({ convKey: "b", requesterId: "h00914276", kind: "chat", role: "admin" })
      for (let i = 0; i < 2; i += 1) {
        const o = await rt.createSession({ convKey: `once:${i}`, requesterId: "once", kind: "once" })
        await rt.prompt(o, "路由", { timeoutSec: 30, requesterId: "once" })
        rt.disposeSession(o)
      }
      for (const sid of [a, b, a]) {
        const before = toolResults.length
        const r = await rt.prompt(sid, `TOOL::read::${faq}`, { timeoutSec: 60, requesterId: "h00914276" })
        expect(r.accepted).toBe(true)
        const out = toolResults.slice(before).join("\n")
        expect(out).toContain("FAQ-MARK")
        expect(out).not.toMatch(/stale/i)
      }
    } finally {
      rt.close()
    }
  }, 180_000)
})

describe("E：Pi 会话映射与 once", () => {
  function fakeEnv(): ReturnType<typeof preparePiAgentDir> {
    const root = tmp()
    const stub = path.join(root, "ext")
    mkdirSync(stub, { recursive: true })
    writeFileSync(path.join(stub, "package.json"), JSON.stringify({ name: "pi-permission-system", version: "0.8.0" }))
    writeFileSync(path.join(stub, "index.ts"), "export default function () {}\n")
    return preparePiAgentDir({ agentDir: path.join(root, "pi-agent"), cwd: root, extensionSourceDir: stub })
  }

  it("SQLite 里记着已失效的会话 ID（进程重启）：重建会话，不报 404、不丢这条消息", async () => {
    const dbFile = path.join(tmp(), "s.db")
    const store = new AgentSessionStore(null, () => Date.now() / 1000, dbFile)
    const key = "chat|dm_h00914276|public|main"
    store.set(`pi:${key}`, "stale-id-from-old-process", "chat")
    const rt = new FakePiRuntime()
    const agent = new PiAgent({ env: fakeEnv(), runtime: rt, store })
    const res = await agent.ask("你好", { chatKey: key, timeoutSec: 5, requesterId: "h00914276", role: "team" })
    expect(res.ok).toBe(true)
    expect(rt.sessions.has("stale-id-from-old-process")).toBe(false)
    const mapped = store.get(`pi:${key}`)
    expect(mapped).not.toBe("stale-id-from-old-process")
    expect(rt.sessions.has(mapped)).toBe(true)
    expect(rt.prompts).toHaveLength(1)
    // 第二条走同一会话
    await agent.ask("再来", { chatKey: key, timeoutSec: 5, requesterId: "h00914276", role: "team" })
    expect(store.get(`pi:${key}`)).toBe(mapped)
    expect(rt.prompts.map((p) => p.sessionId)).toEqual([mapped, mapped])
    store.close()
  })

  it("once：不进内存映射、不写 SQLite，用完即释放", async () => {
    const store = new AgentSessionStore(null, () => Date.now() / 1000, null)
    const rt = new FakePiRuntime()
    const agent = new PiAgent({ env: fakeEnv(), runtime: rt, store })
    for (let i = 0; i < 3; i += 1) expect((await agent.askOnce("路由", { timeoutSec: 5 })).ok).toBe(true)
    expect(Object.keys(store.allSessionMeta()).filter((k) => k.startsWith("once:"))).toEqual([])
    expect(rt.disposed).toHaveLength(3)
    expect(rt.sessions.size).toBe(0)
    store.close()
  })

  it("启动时只清掉 kind=once 的行，其它会话行原样保留", () => {
    const dbFile = path.join(tmp(), "s.db")
    const a = new AgentSessionStore(null, () => Date.now() / 1000, dbFile)
    a.set("pi:once:aaaa1111", "x", "once")
    a.set("pi:once:bbbb2222", "y", "once")
    a.set("pi:chat|dm_h00914276|public|main", "keep-1", "chat")
    a.set("print:chitchat|dm_h00914276|public|main", "keep-2", "chat")
    a.close()
    const b = new AgentSessionStore(null, () => Date.now() / 1000, dbFile)
    expect(b.get("pi:once:aaaa1111")).toBe("")
    expect(b.get("pi:once:bbbb2222")).toBe("")
    expect(b.get("pi:chat|dm_h00914276|public|main")).toBe("keep-1")
    expect(b.get("print:chitchat|dm_h00914276|public|main")).toBe("keep-2")
    b.close()
  })
})

describe("A：私聊闲聊与答疑共用会话", () => {
  const d = (split: boolean) => ({ live: (k: string, def: unknown) => (k === "session_chitchat_split" ? split : def) }) as unknown as BotDeps
  it("私聊恒为 chat；群聊仍按 session_chitchat_split", () => {
    expect(chitchatScene(d(true), "dm_h00914276")).toBe("chat")
    expect(chitchatScene(d(true), "group_123456_h00914276")).toBe("chitchat")
    expect(chitchatScene(d(false), "group_123456_h00914276")).toBe("chat")
    expect(chitchatScene(d(true))).toBe("chitchat")
  })
})

describe("B：私聊最近对话（只限本人）", () => {
  const NOW = Date.parse("2026-11-28T13:10:00")
  function fixture() {
    const files = recordPaths(path.join(tmp(), "records"))
    logMsg(files, "h00914276", "你好，你是谁", "m1", "dm_h00914276", "", "2026-11-28 12:53:21")
    logQa(files, "h00914276", "你好，你是谁", "我是服务经理Bot，服务经理团队的小助手", true, "dm_h00914276", "2026-11-28 12:53:26")
    logMsg(files, "h00914276", "你的速度好快啊", "m2", "dm_h00914276", "", "2026-11-28 12:54:14")
    logMsg(files, "x00000001", "别人的私密消息 OTHER-SECRET", "m3", "dm_x00000001", "", "2026-11-28 12:54:20")
    logQa(files, "x00000001", "别人的问题", "别人的回复 OTHER-ANSWER", false, "dm_x00000001", "2026-11-28 12:54:22")
    logMsg(files, "h00914276", "群里的话 GROUP-SECRET", "m4", "group_999_h00914276", "", "2026-11-28 12:54:25")
    logMsg(files, "h00914276", "我刚才给你发了哪些消息呢", "m5", "dm_h00914276", "", "2026-11-28 12:54:29")
    return files
  }

  it("带本人前几句和机器人回复；排除当前这条；绝不出现别人或群里的内容", () => {
    const h = recentDmHistory(fixture(), "dm_h00914276", { excludeMsgId: "m5", excludeText: "我刚才给你发了哪些消息呢", now: NOW })
    expect(h).toContain("你好，你是谁")
    expect(h).toContain("我是服务经理Bot")
    expect(h).toContain("你的速度好快啊")
    expect(h).not.toContain("我刚才给你发了哪些消息呢")
    expect(h).not.toMatch(/OTHER-SECRET|OTHER-ANSWER|GROUP-SECRET/)
    expect(h.indexOf("你好，你是谁")).toBeLessThan(h.indexOf("你的速度好快啊"))
  })

  it("别人的私聊只拿到自己的；群 key 与空记录返回空串", () => {
    const files = fixture()
    const x = recentDmHistory(files, "dm_x00000001", { now: NOW })
    expect(x).toContain("OTHER-SECRET")
    expect(x).not.toMatch(/你好，你是谁|GROUP-SECRET|你的速度好快啊/)
    expect(recentDmHistory(files, "group_999_h00914276", { now: NOW })).toBe("")
    expect(recentDmHistory(files, "dm_nobody", { now: NOW })).toBe("")
    expect(recentDmHistory(undefined, "dm_h00914276")).toBe("")
  })

  it("限轮数、限长度、限时间窗", () => {
    const files = recordPaths(path.join(tmp(), "r"))
    for (let i = 0; i < 12; i += 1) {
      logMsg(files, "h00914276", `消息${String(i).padStart(2, "0")}${"长".repeat(150)}`, `id${i}`, "dm_h00914276", "", `2026-11-28 12:${String(10 + i).padStart(2, "0")}:00`)
    }
    const h = recentDmHistory(files, "dm_h00914276", { now: NOW, maxTurns: 3, maxChars: 5000 })
    expect(h).toContain("消息11")
    expect(h).toContain("消息09")
    expect(h).not.toContain("消息08")
    const short = recentDmHistory(files, "dm_h00914276", { now: NOW, maxTurns: 12, maxChars: 500 })
    expect(short.length).toBeLessThan(500 + 200)
    expect(short).toContain("消息11")
    expect(recentDmHistory(files, "dm_h00914276", { now: Date.parse("2026-11-30T13:10:00") })).toBe("")
  })

  it("历史里的旧回复也会被出站过滤（不回灌路径/权限字样）", () => {
    const files = recordPaths(path.join(tmp(), "r"))
    logMsg(files, "h00914276", "问个问题", "a1", "dm_h00914276", "", "2026-11-28 12:00:00")
    logQa(files, "h00914276", "问个问题", "无法读取 FAQ 知识库文件（路径 D:\\proj\\data\\FAQ.md 超出当前工作目录权限，读取被策略拒绝）。结论是A。", false, "dm_h00914276", "2026-11-28 12:00:05")
    const h = recentDmHistory(files, "dm_h00914276", { now: NOW })
    expect(h).not.toMatch(/D:\\proj|工作目录|策略拒绝/)
    expect(h).toContain("结论是A")
  })

  it("router 上下文：私聊可放宽到 1000，群聊默认仍 200", async () => {
    const seen: string[] = []
    const agent = { askOnce: async (p: string) => { seen.push(p); return "chitchat" } } as never
    const ctx = "上".repeat(900)
    await classifyIntent(agent, "ctx={context}", "q", ctx)
    await classifyIntent(agent, "ctx={context}", "q", ctx, 60, 1000)
    expect(seen[0]!.length).toBeLessThan(260)
    expect(seen[1]!.length).toBeGreaterThan(900)
  })
})

describe("F：出站兜底过滤", () => {
  const roots = ["D:\\h00914276\\个人项目\\ServiceManagerBot", "D:\\h00914276\\个人项目\\ServiceManagerBot\\src"]

  it("还原 12:54 那次泄露：路径、权限拒绝整句被删，正文保留", () => {
    const leaked = "无法读取 FAQ 知识库文件（路径 `D:\\h00914276\\个人项目\\ServiceManagerBot\\data\\FAQ.md` 超出当前工作目录权限，读取被策略拒绝），不过该问题属于通用问题，可直接作答。\n\n---\n\n**回答：**\n\n很抱歉，我这边没有查到。"
    const r = sanitizeOutbound(leaked, { roots })
    expect(r.changed).toBe(true)
    expect(r.text).not.toMatch(/D:\\|FAQ\.md|工作目录|策略拒绝|h00914276/)
    expect(r.text).toContain("很抱歉，我这边没有查到。")
  })

  it("13:01 那次的措辞也被拦", () => {
    const r = sanitizeOutbound("FAQ 知识库文件位于工作目录之外，读取被权限策略拒绝，无法先查知识库；src 工作区内也未检索到。\n目前我具备这些能力：答疑。", { roots })
    expect(r.text).not.toMatch(/工作目录|策略/)
    expect(r.text).toContain("目前我具备这些能力：答疑。")
  })

  it("内部根目录（含正斜杠、不同大小写）与盘符路径都抹掉；英文工具报错也拦", () => {
    const r = sanitizeOutbound("文件在 d:/h00914276/个人项目/servicemanagerbot/src/a/b.ts 和 C:\\Windows\\x.dll 里。\nAccess outside the working directory is not permitted to run tool 'read'.", { roots })
    expect(r.text).toContain(PATH_PLACEHOLDER)
    expect(r.text).not.toMatch(/h00914276|Windows|working directory|not permitted/i)
  })

  it("整条回复全是泄露内容时回退为通用话术，且含「抱歉」（不会被写进 FAQ 待审）", () => {
    const r = sanitizeOutbound("读取被策略拒绝。", { roots })
    expect(r.text).toBe(LEAK_FALLBACK)
    expect(r.text).toContain("抱歉")
  })

  it("不误伤：业务里的接口路由、权限策略配置、相对路径、代码块里的说明、斜杠命令、URL", () => {
    const ok = [
      "调用 /api/v1/user/list 获取用户，再看 src/modules/auth/policy.ts。",
      "在「系统设置 > 权限策略」里给角色配置权限策略即可。",
      "你可以用 /监听删除 <id> 或 /定时暂停 <id> 来操作。",
      "接口文档见 https://itsm.example.com/docs/a/b 和 http://10.1.2.3:8080/x。",
      "```ts\n// 判断是否在工作目录之外\nif (isOutsideWorkingDirectory(p)) throw new Error('x')\n```",
      "你好，我是服务经理Bot，有什么可以帮你～",
    ]
    for (const s of ok) {
      const r = sanitizeOutbound(s, { roots })
      expect(r).toEqual({ text: s, changed: false })
    }
  })
})