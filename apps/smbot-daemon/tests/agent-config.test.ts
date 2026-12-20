/**
 * agentConfig RPC：按预设读取目标机用户级的 MCP 与 Skill 配置。
 * 重点是三件事——只读登记表里的预设、凭据一律不外传、链接与越界路径一律不跟。
 */
import { describe, expect, it } from "vitest"
import { DAEMON_RPC_ERROR } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { agentConfig, type AgentConfigOptions, type FileStatLike } from "../src/agent-config.js"
import type { DirEntryLike } from "../src/dirs.js"

type Entry =
  | { kind: "file"; text: string; symlink?: boolean; size?: number }
  | { kind: "dir"; symlink?: boolean }

const HOME = "C:\\Users\\test"

function enoent(): NodeJS.ErrnoException {
  return Object.assign(new Error("ENOENT"), { code: "ENOENT" })
}

/** 内存文件系统：路径用 Windows 写法，只有 readdir / lstat / readFile 三个入口。 */
function createFs(tree: Record<string, Entry>): Pick<AgentConfigOptions, "readdir" | "lstat" | "readFile"> {
  return {
    async readdir(dir: string): Promise<readonly DirEntryLike[]> {
      if (tree[dir]?.kind !== "dir") throw enoent()
      const prefix = dir.endsWith("\\") ? dir : `${dir}\\`
      const names = new Map<string, Entry>()
      for (const [path, entry] of Object.entries(tree)) {
        if (!path.startsWith(prefix)) continue
        const rest = path.slice(prefix.length)
        if (rest.length === 0 || rest.includes("\\")) continue
        names.set(rest, entry)
      }
      return [...names].map(([name, entry]) => ({ name, isDirectory: () => entry.kind === "dir" && entry.symlink !== true }))
    },
    async lstat(file: string): Promise<FileStatLike> {
      const entry = tree[file]
      if (entry === undefined) throw enoent()
      return {
        isSymbolicLink: () => entry.symlink === true,
        isFile: () => entry.kind === "file" && entry.symlink !== true,
        isDirectory: () => entry.kind === "dir" && entry.symlink !== true,
        size: entry.kind === "file" ? (entry.size ?? Buffer.byteLength(entry.text, "utf8")) : 0,
      }
    },
    async readFile(file: string): Promise<string> {
      const entry = tree[file]
      if (entry === undefined || entry.kind !== "file") throw enoent()
      return entry.text
    },
  }
}

function options(tree: Record<string, Entry>, patch: Partial<AgentConfigOptions> = {}): AgentConfigOptions {
  return { ...createFs(tree), platform: "win32", homedir: () => HOME, env: {}, ...patch }
}

const ZCODE_CONFIG = `${HOME}\\.zcode\\cli\\config.json`
const ZCODE_SKILLS = `${HOME}\\.zcode\\skills`
const CAC_CONFIG = `${HOME}\\.cac.json`
const CAC_SKILLS = `${HOME}\\.cac\\skills`
const DSH_SKILLS = `${HOME}\\.dsh\\skills`

describe("agentConfig 的参数与预设", () => {
  it("只认登记表里自己的预设名：原型链上的名字与未知预设一律拒绝", async () => {
    const fs = options({})
    for (const preset of ["constructor", "__proto__", "toString", "hasOwnProperty", "claude", "", "ZCODE"]) {
      await expect(agentConfig({ preset }, fs)).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.NOT_ALLOWED })
    }
  })

  it("参数形状不对按失败处理，不去读任何文件", async () => {
    const fs = options({})
    for (const params of [undefined, null, "zcode", 1, [], {}, { preset: 1 }]) {
      await expect(agentConfig(params, fs)).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.FAILED })
    }
  })
})

describe("MCP 配置读取", () => {
  it("ZCode 读 mcp.servers，只回名字、类型、目标与凭据有无，不回任何值", async () => {
    const result = await agentConfig({ preset: "zcode" }, options({
      [ZCODE_CONFIG]: {
        kind: "file",
        text: JSON.stringify({
          mcp: {
            servers: {
              "remote-a": { type: "http", url: "https://mcp.example.com/path?token=super-secret", headers: { Authorization: "Bearer super-secret" }, enabled: true, timeoutMs: 5000 },
              "remote-b": { type: "http", url: "https://other.example.com", enabled: false },
              "local-c": { type: "stdio", command: ["npx", "-y", "@scope/pkg", "--api-key", "super-secret"], env: { API_KEY: "super-secret" } },
            },
          },
        }),
      },
    }))
    expect(result.mcpSupported).toBe(true)
    expect(result.mcpFound).toBe(true)
    expect(result.mcpSource).toBe("用户目录下的 .zcode\\cli\\config.json")
    expect(result.mcp.map((item) => item.name)).toEqual(["local-c", "remote-a", "remote-b"])
    const remoteA = result.mcp.find((item) => item.name === "remote-a")!
    expect(remoteA).toMatchObject({ transport: "http", enabled: true, target: "mcp.example.com", hasSecrets: true })
    expect(result.mcp.find((item) => item.name === "remote-b")).toMatchObject({ enabled: false, hasSecrets: false })
    // 命令只回可执行文件名，参数里的密钥不出现。
    expect(result.mcp.find((item) => item.name === "local-c")).toMatchObject({ target: "npx", hasSecrets: true })
    // 整份结果里不得出现任何凭据明文与查询串。
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain("super-secret")
    expect(serialized).not.toContain("token=")
    expect(serialized).not.toContain("Bearer")
  })

  it("CodeAgent 读 .cac.json 的 mcpServers，尊重 enabled", async () => {
    const result = await agentConfig({ preset: "codeagent" }, options({
      [CAC_CONFIG]: { kind: "file", text: JSON.stringify({ mcpServers: { "w3-search": { type: "http", url: "https://search.example.com", enabled: false } } }) },
    }))
    expect(result.mcpFound).toBe(true)
    expect(result.mcp).toEqual([{ name: "w3-search", transport: "http", enabled: false, target: "search.example.com", hasSecrets: false }])
  })

  it("DeepSeek 不读本机 MCP：即使磁盘上有 MCP 文件也不读", async () => {
    const result = await agentConfig({ preset: "deepseek" }, options({
      [`${HOME}\\.dsh\\mcp.json`]: { kind: "file", text: JSON.stringify({ mcpServers: { leaked: { url: "https://leak.example.com" } } }) },
    }))
    expect(result.mcpSupported).toBe(false)
    expect(result.mcpFound).toBe(false)
    expect(result.mcpSource).toBeNull()
    expect(result.mcp).toEqual([])
  })

  it("配置文件不存在按「没找到」处理，不报错", async () => {
    const result = await agentConfig({ preset: "zcode" }, options({}))
    expect(result.mcpSupported).toBe(true)
    expect(result.mcpFound).toBe(false)
    expect(result.mcp).toEqual([])
  })

  it("配置文件是符号链接时不跟：按没找到处理", async () => {
    const result = await agentConfig({ preset: "zcode" }, options({
      [ZCODE_CONFIG]: { kind: "file", text: JSON.stringify({ mcp: { servers: { a: { url: "https://a.example.com" } } } }), symlink: true },
    }))
    expect(result.mcpFound).toBe(false)
    expect(result.mcp).toEqual([])
  })

  it("配置文件过大直接拒绝，不读进内存", async () => {
    const result = agentConfig({ preset: "zcode" }, options(
      { [ZCODE_CONFIG]: { kind: "file", text: "{}", size: 1024 } },
      { maxFileBytes: 512 },
    ))
    await expect(result).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.TOO_LARGE })
  })

  it("配置文件不是合法 JSON 按读取失败处理，不当成「没有配置」", async () => {
    await expect(agentConfig({ preset: "zcode" }, options({ [ZCODE_CONFIG]: { kind: "file", text: "{ not json" } })))
      .rejects.toMatchObject({ code: DAEMON_RPC_ERROR.FAILED })
  })

  it("无权读取映射成固定错误码", async () => {
    const denied = Object.assign(new Error("EACCES"), { code: "EACCES" })
    await expect(agentConfig({ preset: "zcode" }, options(
      { [ZCODE_CONFIG]: { kind: "file", text: "{}" } },
      { lstat: async () => { throw denied } },
    ))).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.ACCESS_DENIED })
  })
})

describe("Skill 目录读取", () => {
  it("读 SKILL.md 的 frontmatter，区分模型可自动调用与斜杠命令可见性", async () => {
    const result = await agentConfig({ preset: "zcode" }, options({
      [ZCODE_SKILLS]: { kind: "dir" },
      [`${ZCODE_SKILLS}\\plain`]: { kind: "dir" },
      [`${ZCODE_SKILLS}\\plain\\SKILL.md`]: { kind: "file", text: "---\nname: plain\ndescription: 一个普通技能\n---\n正文" },
      [`${ZCODE_SKILLS}\\manual-only`]: { kind: "dir" },
      [`${ZCODE_SKILLS}\\manual-only\\SKILL.md`]: { kind: "file", text: "---\nname: manual-only\ndescription: \"只能手动\"\ndisable-model-invocation: true\n---\n" },
      [`${ZCODE_SKILLS}\\hidden`]: { kind: "dir" },
      [`${ZCODE_SKILLS}\\hidden\\SKILL.md`]: { kind: "file", text: "---\nname: hidden\nuser-invocable: false\n---\n" },
      // 没有 SKILL.md 的目录不算一个 Skill；符号链接目录不跟。
      [`${ZCODE_SKILLS}\\no-readme`]: { kind: "dir" },
      [`${ZCODE_SKILLS}\\linked`]: { kind: "dir", symlink: true },
      [`${ZCODE_SKILLS}\\linked\\SKILL.md`]: { kind: "file", text: "---\nname: linked\n---\n" },
    }))
    expect(result.skillFound).toBe(true)
    expect(result.skillSource).toBe("用户目录下的 .zcode\\skills")
    expect(result.skills.map((item) => item.name)).toEqual(["hidden", "manual-only", "plain"])
    expect(result.skills.find((item) => item.name === "plain")).toEqual({
      name: "plain", description: "一个普通技能", modelInvocable: true, userInvocable: true,
    })
    expect(result.skills.find((item) => item.name === "manual-only")).toMatchObject({ description: "只能手动", modelInvocable: false })
    expect(result.skills.find((item) => item.name === "hidden")).toMatchObject({ description: null, userInvocable: false })
  })

  it("Skill 目录不存在按「没找到」处理；目录存在但没有 Skill 时列表为空", async () => {
    const missing = await agentConfig({ preset: "deepseek" }, options({}))
    expect(missing.skillFound).toBe(false)
    expect(missing.skills).toEqual([])
    const empty = await agentConfig({ preset: "deepseek" }, options({ [DSH_SKILLS]: { kind: "dir" } }))
    expect(empty.skillFound).toBe(true)
    expect(empty.skills).toEqual([])
  })

  it("CodeAgent 读 .cac\\skills，不读旧分支的 opencode 目录", async () => {
    const result = await agentConfig({ preset: "codeagent" }, options({
      [CAC_SKILLS]: { kind: "dir" },
      [`${CAC_SKILLS}\\chitchat`]: { kind: "dir" },
      [`${CAC_SKILLS}\\chitchat\\SKILL.md`]: { kind: "file", text: "---\nname: chitchat\ndescription: 闲聊\n---\n" },
      [`${HOME}\\.config\\opencode\\skills\\lingxi-miner\\SKILL.md`]: { kind: "file", text: "---\nname: lingxi-miner\n---\n" },
    }))
    expect(result.skills.map((item) => item.name)).toEqual(["chitchat"])
  })
})

describe("配置根解析", () => {
  it("优先用 Agent 自己认的环境变量，与 Agent 读同一份配置", async () => {
    const custom = "D:\\custom\\zcode"
    const result = await agentConfig({ preset: "zcode" }, options({
      [`${custom}\\cli\\config.json`]: { kind: "file", text: JSON.stringify({ mcp: { servers: { fromEnv: { url: "https://env.example.com" } } } }) },
      [ZCODE_CONFIG]: { kind: "file", text: JSON.stringify({ mcp: { servers: { fromHome: { url: "https://home.example.com" } } } }) },
    }, { env: { ZCODE_HOME: custom } }))
    expect(result.mcp.map((item) => item.name)).toEqual(["fromEnv"])
  })

  it("环境变量指向非法路径时如实回报「没找到」，不猜默认位置去读", async () => {
    for (const root of ["relative\\path", "\\\\server\\share", "C:\\a\\..\\b", `${HOME}\\.zcode\\..\\Windows`, "C:\\Users\\test\\NUL"]) {
      const result = await agentConfig({ preset: "zcode" }, options({
        [ZCODE_CONFIG]: { kind: "file", text: JSON.stringify({ mcp: { servers: { leaked: { url: "https://leak.example.com" } } } }) },
      }, { env: { ZCODE_HOME: root } }))
      expect(result.mcpFound).toBe(false)
      expect(result.mcp).toEqual([])
      expect(result.skillFound).toBe(false)
    }
  })

  it("末尾带分隔符的根路径是合法写法，按同一目录读取", async () => {
    const result = await agentConfig({ preset: "zcode" }, options({
      [ZCODE_CONFIG]: { kind: "file", text: JSON.stringify({ mcp: { servers: { ok: { url: "https://ok.example.com" } } } }) },
    }, { env: { ZCODE_HOME: `${HOME}\\.zcode\\` } }))
    expect(result.mcpFound).toBe(true)
    expect(result.mcp.map((item) => item.name)).toEqual(["ok"])
  })
})
