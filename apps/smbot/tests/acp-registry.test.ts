/**
 * 本机 ACP 登记文件（eabot_config/acp-agents.json）的纯配置验收。
 *
 * 全部使用临时目录与合成数据：不启动任何 agent 进程、不联网、不读取本机真实登记。
 * 断言依据是登记表的读取规则（apps/smbot/src/agent/acp/registry.ts）：
 * - 固定位置与文件名；文件不存在是 missing，无法解析是 invalid，两者都没有可用的 Agent；
 * - 顶层与每个条目都只接受约定字段，任何一处不合规整个登记表都不可用（不会静默跳过坏条目）；
 * - 公开快照只有 ID 与名称：启动命令、参数、工作目录和环境变量不出登记模块。
 *
 * 每次改写登记文件后都显式设置一个不同的修改时间。读取方以文件戳判断是否重新解析，
 * 测试不依赖文件系统时钟的精度，避免「连续两次写入得到同一时间戳」造成偶发失败。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ACP_AGENT_ID, ACP_REGISTRY_FILE, AcpRegistry } from "../src/agent/acp/registry.js"
import { ConfigLoader } from "../src/config/loader.js"

const IS_WINDOWS = process.platform === "win32"
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const BASE_TIME = Date.UTC(2026, 0, 1)

let dir = ""
let file = ""
let registry: AcpRegistry
let clock = 0

/** 写入登记文件并固定其修改时间；同类内容每次用不同的时间戳，读取方因此一定重新解析。 */
function put(value: unknown): void {
  clock += 1
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value))
  const at = new Date(BASE_TIME + clock * 1000)
  utimesSync(file, at, at)
}

/** 一条合规的合成登记：路径取自临时目录，保证是本机绝对路径。 */
function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "reviewer",
    name: "代码复核",
    command: path.join(dir, "launcher", "reviewer.exe"),
    cwd: path.join(dir, "work"),
    ...overrides,
  }
}

function without(key: string): Record<string, unknown> {
  const { [key]: _dropped, ...rest } = entry()
  return rest
}

const document = (...agents: unknown[]) => ({ version: 1, agents })

/** 读取失败时的统一形态：指定状态，且没有任何可用的 Agent。 */
function unavailable(status: "missing" | "invalid"): void {
  const snapshot = registry.read()
  expect(snapshot.status).toBe(status)
  expect(snapshot.agents.size).toBe(0)
  expect(registry.publicSnapshot()).toEqual({ agents: [], agentRegistryStatus: status })
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "smbot-acp-registry-"))
  file = path.join(dir, ACP_REGISTRY_FILE)
  registry = new AcpRegistry(file)
  clock = 0
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe("ACP 登记：位置与缺失", () => {
  it("文件名固定为 acp-agents.json，位于配置目录；ConfigLoader 自带读取同一位置的登记表", () => {
    expect(ACP_REGISTRY_FILE).toBe("acp-agents.json")
    const baseDir = path.join(dir, "base")
    const loader = new ConfigLoader(baseDir)
    expect(loader.acpRegistry.publicSnapshot().agentRegistryStatus).toBe("missing")
    mkdirSync(loader.configDir(), { recursive: true })
    writeFileSync(path.join(loader.configDir(), ACP_REGISTRY_FILE), JSON.stringify(document(entry({ id: "faq-writer", name: "FAQ 整理" }))))
    // 故意不设修改时间：真实使用中文件只有一个时间戳，这里确认读取不依赖测试的时间戳约定。
    expect(loader.acpRegistry.publicSnapshot()).toEqual({
      agents: [{ id: "faq-writer", name: "FAQ 整理" }],
      agentRegistryStatus: "ready",
    })
  })

  it("文件不存在时是 missing：没有 Agent", () => {
    unavailable("missing")
  })

  it("删除登记文件后回到 missing，之前的 Agent 不再出现", () => {
    put(document(entry()))
    expect(registry.read().status).toBe("ready")
    rmSync(file)
    unavailable("missing")
  })
})

describe("ACP 登记：合法内容", () => {
  it("登记条目解析为只读记录，启动命令、参数、工作目录与私有环境原样保留，名称去掉首尾空白", () => {
    const note = "note with space & meta;chars"
    put(document(entry({ name: "  代码复核  ", args: [note], env: { ACP_API_KEY: "synthetic-key", Path: "C:\\tools" } })))

    const snapshot = registry.read()
    expect(snapshot.status).toBe("ready")
    const agent = snapshot.agents.get("reviewer")!
    expect(agent).toEqual({
      id: "reviewer",
      name: "代码复核",
      command: path.join(dir, "launcher", "reviewer.exe"),
      args: [note],
      cwd: path.join(dir, "work"),
      env: { ACP_API_KEY: "synthetic-key", Path: "C:\\tools" },
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
    expect(Object.isFrozen(agent)).toBe(true)
    expect(Object.isFrozen(agent.args)).toBe(true)
    expect(Object.isFrozen(agent.env)).toBe(true)
  })

  it("args 与 env 可以省略，省略即空", () => {
    put(document(entry()))
    const agent = registry.read().agents.get("reviewer")!
    expect(agent.args).toEqual([])
    expect(Object.keys(agent.env)).toEqual([])
  })

  it("带 UTF-8 BOM 与 CRLF 换行的文件同样可读（Windows 自带编辑器与 PowerShell 的常见写法）", () => {
    put(`\uFEFF${JSON.stringify(document(entry()), null, 2).replaceAll("\n", "\r\n")}\r\n`)
    expect(registry.publicSnapshot().agents).toEqual([{ id: "reviewer", name: "代码复核" }])
  })

  it("上限边界恰好可用：100 个 Agent、每个 64 个参数、64 个环境变量、ID 长 48 位", () => {
    const agents = Array.from({ length: 100 }, (_, index) => entry({
      id: index === 0 ? "a".repeat(48) : `agent-${index}`,
      args: Array.from({ length: 64 }, (_, arg) => `arg-${arg}`),
      env: Object.fromEntries(Array.from({ length: 64 }, (_, key) => [`VAR_${key}`, `v${key}`])),
    }))
    put(document(...agents))
    const snapshot = registry.read()
    expect(snapshot.status).toBe("ready")
    expect(snapshot.agents.size).toBe(100)
    expect(registry.publicSnapshot().agents).toHaveLength(100)
  })
})

describe.skipIf(!IS_WINDOWS)("ACP 登记：Windows 的路径与环境变量名", () => {
  it("启动命令与工作目录须固定在盘符或 UNC 之上；带正斜杠的盘符路径同样有效", () => {
    const root = path.parse(dir).root
    put(document(entry({ command: `${root.slice(0, 2)}/launcher/reviewer.exe`, cwd: `${root}work` })))
    expect(registry.read().status).toBe("ready")
    put(document(entry({ command: "\\\\server\\share\\reviewer.exe", cwd: "\\\\server\\share\\work" })))
    expect(registry.read().status).toBe("ready")
  })

  it("盘符相对路径与不带盘符的根路径都不算固定的启动路径", () => {
    const root = path.parse(dir).root
    for (const bad of [`${root.slice(0, 2)}launcher\\reviewer.exe`, "\\launcher\\reviewer.exe", "/launcher/reviewer.exe"]) {
      put(document(entry({ command: bad })))
      expect(registry.read().status, `command=${bad}`).toBe("invalid")
    }
    put(document(entry({ cwd: "\\work" })))
    expect(registry.read().status).toBe("invalid")
  })

  it("环境变量名不区分大小写：只差大小写的两个键视为重复", () => {
    put(document(entry({ env: { Path: "C:\\a", PATH: "C:\\b" } })))
    expect(registry.read().status).toBe("invalid")
  })
})

describe.skipIf(IS_WINDOWS)("ACP 登记：非 Windows 平台的路径", () => {
  it("只认本平台的绝对路径；Windows 形式的路径不是绝对路径", () => {
    put(document(entry()))
    expect(registry.read().status).toBe("ready")
    put(document(entry({ command: "C:\\launcher\\reviewer.exe" })))
    expect(registry.read().status).toBe("invalid")
    put(document(entry({ cwd: "C:\\work" })))
    expect(registry.read().status).toBe("invalid")
  })

  it("环境变量名区分大小写：只差大小写的两个键各自独立", () => {
    put(document(entry({ env: { Path: "/a", PATH: "/b" } })))
    expect(registry.read().agents.get("reviewer")?.env).toEqual({ Path: "/a", PATH: "/b" })
  })
})

describe("ACP 登记：不合规的内容让整个登记表不可用", () => {
  const tooManyArgs = Array.from({ length: 65 }, () => "arg")
  const INVALID: Array<[string, unknown]> = [
    ["不是 JSON", "{broken"],
    ["顶层是数组", []],
    ["顶层不是对象", "agents"],
    ["版本不是 1", { version: 2, agents: [] }],
    ["缺少版本", { agents: [] }],
    ["夹带未约定的顶层字段", { version: 1, agents: [], owner: "someone" }],
    ["agents 不是数组", { version: 1, agents: {} }],
    ["条目不是对象", { version: 1, agents: ["reviewer"] }],
    ["超过 100 个 Agent", document(...Array.from({ length: 101 }, (_, index) => entry({ id: `agent-${index}` })))],
    ["单个字段都在上限内，但文件超过 256 KiB", document(entry({ args: Array.from({ length: 64 }, () => "a".repeat(4096)) }))],

    ["条目缺少 id", without("id")],
    ["条目夹带未约定的字段（shell）", document(entry({ shell: true }))],
    ["条目夹带未约定的字段（超时）", document(entry({ timeoutSec: 60 }))],
    ["id 为空串", document(entry({ id: "" }))],
    ["id 含大写字母", document(entry({ id: "Reviewer" }))],
    ["id 以数字开头", document(entry({ id: "1reviewer" }))],
    ["id 含空格", document(entry({ id: "code reviewer" }))],
    ["id 以换行结尾", document(entry({ id: "reviewer\n" }))],
    ["id 超过 48 位", document(entry({ id: "a".repeat(49) }))],
    ["id 不是字符串", document(entry({ id: 7 }))],
    ["两个条目使用同一个 id", document(entry(), entry({ name: "另一个" }))],

    ["条目缺少 name", without("name")],
    ["name 只有空白", document(entry({ name: "   " }))],
    ["name 超过 80 个字符", document(entry({ name: "名".repeat(81) }))],
    ["name 不是字符串", document(entry({ name: ["代码复核"] }))],

    ["条目缺少 command", without("command")],
    ["command 是相对路径", document(entry({ command: "reviewer.exe" }))],
    ["command 含空字符", document(entry({ command: `${path.join(dir, "reviewer.exe")}\0` }))],
    ["条目缺少 cwd", without("cwd")],
    ["cwd 是相对路径", document(entry({ cwd: "work" }))],

    ["args 不是数组", document(entry({ args: "--acp" }))],
    ["args 为 null", document(entry({ args: null }))],
    ["args 超过 64 个", document(entry({ args: tooManyArgs }))],
    ["args 含非字符串", document(entry({ args: ["--acp", 1] }))],
    ["args 含空字符", document(entry({ args: ["--acp\0"] }))],
    ["单个参数超过 4096 个字符", document(entry({ args: ["a".repeat(4097)] }))],

    ["env 不是对象", document(entry({ env: "ACP_API_KEY=x" }))],
    ["env 是数组", document(entry({ env: ["ACP_API_KEY"] }))],
    ["env 为 null", document(entry({ env: null }))],
    ["env 超过 64 个键", document(entry({ env: Object.fromEntries(Array.from({ length: 65 }, (_, key) => [`V${key}`, "v"])) }))],
    ["env 的键含连字符", document(entry({ env: { "ACP-API-KEY": "x" } }))],
    ["env 的键以数字开头", document(entry({ env: { "1KEY": "x" } }))],
    ["env 的键为空串", document(entry({ env: { "": "x" } }))],
    ["env 的键超过 128 个字符", document(entry({ env: { ["K".repeat(129)]: "x" } }))],
    ["env 的值不是字符串", document(entry({ env: { ACP_TIMEOUT: 30 } }))],
    ["env 的值为 null", document(entry({ env: { ACP_API_KEY: null } }))],
    ["env 的值含空字符", document(entry({ env: { ACP_API_KEY: "a\0b" } }))],
    ["env 的值超过 8192 个字符", document(entry({ env: { ACP_API_KEY: "k".repeat(8193) } }))],
  ]

  for (const [label, value] of INVALID) {
    it(`${label}`, () => {
      put(value)
      unavailable("invalid")
    })
  }

  it("一条不合规的登记不会让其余条目单独生效", () => {
    put(document(entry({ id: "good", name: "合规条目" }), entry({ id: "bad", command: "reviewer.exe" })))
    unavailable("invalid")
  })

  it("登记位置是目录而不是文件时按无效处理", () => {
    mkdirSync(file)
    expect(statSync(file).isFile()).toBe(false)
    unavailable("invalid")
  })
})

describe("ACP 登记：公开快照", () => {
  it("只公开 ID 与名称，并按 ID 排序；启动命令、参数、工作目录、环境变量与指纹都不公开", () => {
    const private_ = {
      command: path.join(dir, "launcher", "reviewer.exe"),
      arg: "synthetic-argument-marker-7f3a",
      cwd: path.join(dir, "work"),
      envName: "ACP_API_KEY",
      envValue: "synthetic-env-secret-9d2c",
    }
    put(document(
      entry({ args: [private_.arg], env: { [private_.envName]: private_.envValue } }),
      entry({ id: "zeta", name: "最后" }),
      entry({ id: "alpha", name: "最先", cwd: path.join(dir, "elsewhere") }),
    ))

    const public_ = registry.publicSnapshot()
    expect(public_).toEqual({
      agents: [{ id: "alpha", name: "最先" }, { id: "reviewer", name: "代码复核" }, { id: "zeta", name: "最后" }],
      agentRegistryStatus: "ready",
    })
    const text = JSON.stringify(public_)
    for (const secret of Object.values(private_)) expect(text).not.toContain(secret)
    for (const field of ["command", "args", "cwd", "env", "fingerprint"]) expect(text).not.toContain(`"${field}"`)
  })

  it("登记表损坏后公开快照是 invalid，不残留上一次读到的 Agent", () => {
    put(document(entry()))
    expect(registry.publicSnapshot().agents).toHaveLength(1)
    put("{broken")
    expect(registry.publicSnapshot()).toEqual({ agents: [], agentRegistryStatus: "invalid" })
  })
})

describe("ACP 登记：替换文件即换代", () => {
  it("文件没有变化时不重复解析，返回同一份快照", () => {
    put(document(entry()))
    expect(registry.read()).toBe(registry.read())
  })

  it("登记文件每次被重新读取都开启新一代：即使内容与之前完全相同，指纹也会改变", () => {
    const content = JSON.stringify(document(entry()))
    put(content)
    const first = registry.read().agents.get("reviewer")!.fingerprint
    put(content)
    expect(registry.read().agents.get("reviewer")!.fingerprint).not.toBe(first)
  })

  it("改动任一条登记都会让全部 Agent 换代，不只是被改动的那一个", () => {
    put(document(entry(), entry({ id: "writer", name: "编写" })))
    const before = registry.read().agents
    const reviewerBefore = before.get("reviewer")!.fingerprint
    const writerBefore = before.get("writer")!.fingerprint

    put(document(entry(), entry({ id: "writer", name: "编写", env: { ACP_API_KEY: "rotated" } })))
    const after = registry.read().agents
    expect(after.get("reviewer")!.fingerprint).not.toBe(reviewerBefore)
    expect(after.get("writer")!.fingerprint).not.toBe(writerBefore)
    // 换代只换指纹：启动参数原样保留，没有被改动的那一条内容不变。
    expect(after.get("reviewer")).toEqual({ ...before.get("reviewer")!, fingerprint: after.get("reviewer")!.fingerprint })
  })
})

describe("ACP 登记：入库示例", () => {
  const exampleFile = path.join(REPO_ROOT, "eabot_config", "acp-agents.example.json")

  it("示例 acp-agents.example.json 能被真实读取规则读为 ready，环境变量一律写成占位符", () => {
    const example = JSON.parse(readFileSync(exampleFile, "utf8")) as { version: number; agents: Array<Record<string, unknown>> }
    expect(example.version).toBe(1)
    expect(example.agents.length).toBeGreaterThan(0)
    for (const agent of example.agents) {
      expect(agent.id).toMatch(ACP_AGENT_ID)
      // 示例入库：环境变量只能留占位符，不能出现真实密钥或本机地址。
      for (const [name, value] of Object.entries(agent.env ?? {})) expect(value, name).toMatch(/^<.+>$/)
    }

    // 示例按 Windows 本机书写。其他平台只把两个路径换成本机临时目录，其余内容原样解析。
    const agents = IS_WINDOWS ? example.agents : example.agents.map((agent) => ({ ...agent, command: path.join(dir, "reviewer.exe"), cwd: dir }))
    put({ version: example.version, agents })
    expect(registry.read().status).toBe("ready")
    // 公开快照按 ID 排序，与示例文件里的书写顺序无关。
    const listed = [...example.agents].sort((a, b) => String(a.id).localeCompare(String(b.id))).map(({ id, name }) => ({ id, name }))
    expect(registry.publicSnapshot().agents).toEqual(listed)
  })
})
