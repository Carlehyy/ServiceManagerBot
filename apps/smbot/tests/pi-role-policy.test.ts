/**
 * 说明书第9节步骤3+4 的验收测试：
 * 按角色绑定 Pi 策略（共享 pi-permissions.jsonc 不再按角色改写、并发两角色会话不串权）、
 * 游客零文件系统工具、团队成员一人一工作区 + 工具层路径门（../绝对/符号链接/UNC/盘符/红线）、
 * 默认禁止一切代码执行（写脚本后无法执行）、管理员红线 deny、webfetch 与本机执行/任意外发隔离。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ConcurrencyGate } from "../src/agent/gate.js"
import { AgentSessionStore } from "../src/agent/session-store.js"
import { NullAgent } from "../src/agent/clients.js"
import { buildAgent } from "../src/agent/factory.js"
import {
  EXTERNAL_FILE_PREFIX,
  PI_GATE,
  FakePiRuntime,
  PiAgent,
  PiGateError,
  SdkPiRuntime,
  bashCommandDeniedReason,
  bindSessionPolicy,
  buildSessionCustomTools,
  checkPathAllowed,
  defaultSessionPolicyBinder,
  deniedSsrfHost,
  deniedToolNames,
  globToRegExp,
  globToolDef,
  makePathGate,
  normalizeRole,
  normalizeRolePolicyConfig,
  permissionResource,
  preparePiAgentDir,
  PI_RUNTIME_ENV_KEYS,
  WEBFETCH_MAX_REDIRECTS,
  redLinePaths,
  resolveTeamWorkspaceRoot,
  supersetPermissionPolicy,
  webFetchToolDef,
  wrapBashTool,
  wrapWithGate,
  type SessionPolicyBinding,
  type ToolDefLike,
} from "../src/agent/pi/index.js"

const temps: string[] = []
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "smbot-role-"))
  temps.push(d)
  return d
}
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

function stubExtension(root: string): string {
  const dir = path.join(root, "ext")
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "pi-permission-system", version: "0.8.0" }), "utf8")
  writeFileSync(path.join(dir, "index.ts"), "export default function () {}\n", "utf8")
  return dir
}

const WIN = process.platform === "win32"
const REAL_EXT = path.resolve("node_modules", "pi-permission-system")
const REAL_SDK = path.resolve("node_modules", "@earendil-works", "pi-coding-agent")
const hasReal = existsSync(path.join(REAL_EXT, "package.json")) && existsSync(path.join(REAL_SDK, "package.json"))

describe("角色归一与配置（fail-closed）", () => {
  it("缺失/未知角色一律按游客；只有 admin/team 被识别", () => {
    expect(normalizeRole(undefined)).toBe("guest")
    expect(normalizeRole("")).toBe("guest")
    expect(normalizeRole("Admin")).toBe("admin")
    expect(normalizeRole("TEAM")).toBe("team")
    expect(normalizeRole("superuser")).toBe("guest")
    expect(normalizeRole({ x: 1 })).toBe("guest")
  })

  it("role_policies：admin.bash 默认 deny、allow 显式放开；team 请求放开一律告警并按 deny", () => {
    expect(normalizeRolePolicyConfig({}).adminBash).toBe(false)
    expect(normalizeRolePolicyConfig({ role_policies: { admin: { bash: "allow" } } }).adminBash).toBe(true)
    expect(normalizeRolePolicyConfig({ role_policies: { admin: { bash: "maybe" } } }).adminBash).toBe(false)
    const warned = normalizeRolePolicyConfig({ role_policies: { team: { bash: "allow" }, guest: { bash: "allow" } } })
    expect(warned.adminBash).toBe(false)
    expect(warned.warnings.some((w) => w.includes("team.bash"))).toBe(true)
  })
})

describe("按角色×工号绑定会话策略", () => {
  it("运行时写入进程环境的键只有两个受控目录指针（无任何密钥；团队会话无执行工具=无子进程）", () => {
    expect([...PI_RUNTIME_ENV_KEYS]).toEqual(["PI_CODING_AGENT_DIR", "PI_PERMISSION_SYSTEM_POLICY_AGENT_DIR"])
    for (const key of PI_RUNTIME_ENV_KEYS) {
      expect(key).not.toMatch(/secret|token|key|api|pass/i)
    }
  })

  function ctx(root: string, config: Record<string, unknown> = {}) {
    return {
      baseDir: root,
      agentDir: path.join(root, "pi-agent"),
      config,
      readOnlyFiles: [path.join(root, "data", "FAQ.md")],
      legacyCwd: path.join(root, "src"),
    }
  }

  it("游客：零文件系统工具、无工作区、策略全 deny（FAQ 只在扩展层兜底只读）", () => {
    const root = tmp()
    const b = bindSessionPolicy({ ...ctx(root), role: "guest", requesterId: "z00100001" })
    expect(b.role).toBe("guest")
    expect(b.tools).toEqual([])
    expect(b.workspace).toBeNull()
    expect(b.gate.readRoots).toEqual([])
    expect(b.gate.writeRoots).toEqual([])
    expect(b.policy.tools.read).toBe("deny")
    expect(b.policy.tools.webfetch).toBe("deny")
    expect(b.policy.tools.write).toBe("deny")
    expect(b.policy.bash["*"]).toBe("deny")
    expect(b.policy.special[EXTERNAL_FILE_PREFIX + permissionResource(path.join(root, "data", "FAQ.md"))]).toBe("allow")
  })

  it("团队成员：一人一目录（根可配置）、读写限个人工作区、网页获取开放、零执行工具", () => {
    const root = tmp()
    const b = bindSessionPolicy({ ...ctx(root), role: "team", requesterId: "A00000001" })
    expect(b.cwd).toBe(path.join(root, "pi-agent", "workspaces", "a00000001"))
    expect(b.workspace).toBe(b.cwd)
    expect(b.tools).toEqual(["read", "grep", "find", "ls", "glob", "write", "edit", "webfetch"])
    expect(b.gate.readRoots).toContain(b.cwd)
    expect(b.gate.writeRoots).toEqual([b.cwd])
    expect(b.policy.tools.write).toBe("allow")
    expect(b.policy.tools.bash).toBe("deny")
    expect(b.policy.bash["*"]).toBe("deny")
    // 写脚本后无法执行：bash 不注册 + 策略 deny
    expect(b.tools).not.toContain("bash")
    expect(deniedToolNames(b.policy)).toContain("bash")
    expect(deniedToolNames(b.policy)).toContain("shell")
    // 两人两目录，同人同目录
    const b2 = bindSessionPolicy({ ...ctx(root), role: "team", requesterId: "a00000002" })
    expect(b2.cwd).not.toBe(b.cwd)
    expect(bindSessionPolicy({ ...ctx(root), role: "team", requesterId: "A00000001" }).cwd).toBe(b.cwd)
    // 根可配置（绝对/相对）
    const b3 = bindSessionPolicy({ ...ctx(root, { team_workspace_root: "ws" }), role: "team", requesterId: "a00000001" })
    expect(b3.cwd).toBe(path.join(root, "ws", "a00000001"))
  })

  it("工号防路径注入：分隔符、..、盘符、前导点一律拒绝（fail-closed 不建会话）", () => {
    const root = tmp()
    for (const bad of ["a/b", "..", "a\\b", "c:x", ".hidden", "x".repeat(100), "a..b", ""]) {
      expect(() => bindSessionPolicy({ ...ctx(root), role: "team", requesterId: bad })).toThrow(PiGateError)
    }
  })

  it("管理员：工作区写 + 业务源码区只读 + bash 默认 deny、显式配置才放开", () => {
    const root = tmp()
    const b = bindSessionPolicy({ ...ctx(root), role: "admin", requesterId: "h00914276" })
    expect(b.cwd).toBe(path.join(root, "pi-agent", "workspaces", "h00914276"))
    expect(b.gate.writeRoots).toEqual([b.cwd])
    expect(b.gate.readRoots).toContain(path.join(root, "src"))
    expect(b.tools).not.toContain("bash")
    expect(b.policy.tools.bash).toBe("deny")
    const wide = bindSessionPolicy({ ...ctx(root, { role_policies: { admin: { bash: "allow" } } }), role: "admin", requesterId: "h00914276" })
    expect(wide.tools).toContain("bash")
    expect(wide.policy.tools.bash).toBe("allow")
  })

  it("工作区根校验与后台红线全集对齐：eabot_config/.master-key/logs/records/backups/现网 data 运行时文件等一律 fail-closed", () => {
    const root = tmp()
    const agentDir = path.join(root, "pi-agent")
    // 与后台 validateWorkspaceRoot 同一 redLinePaths 全集：直改 config.json 绕过后台时 agent 侧同样拒绝
    for (const bad of [
      path.join(root, "eabot_config"), // 整个 eabot_config（含 smbot_models.json、token）
      path.join(root, "eabot_config", "ws"),
      path.join(root, ".master-key"),
      path.join(root, "logs"), // logs 目录与其内（含 tool-audit）
      path.join(root, "logs", "ws"),
      path.join(root, "records"),
      path.join(root, "records", "ws"),
      path.join(root, "backups"),
      path.join(root, "data", "duty.json"), // 现网 data 运行时文件
      path.join(root, "data", "tasks.json"),
      path.join(root, "data", "FAQ_pending.md"),
      path.join(root, "data", "smbot_state.json"),
      path.join(root, "secrets.json"), // PROTECTED_FILES 落点
    ]) {
      expect(() => resolveTeamWorkspaceRoot(root, agentDir, { team_workspace_root: bad })).toThrow(PiGateError)
    }
    // 相对路径同样解析后校验
    expect(() => resolveTeamWorkspaceRoot(root, agentDir, { team_workspace_root: "logs/ws" })).toThrow(PiGateError)
    // 常规合法根（含 data 下未列入红线的新目录）不受影响
    expect(resolveTeamWorkspaceRoot(root, agentDir, { team_workspace_root: "team-ws" })).toBe(path.join(root, "team-ws"))
    expect(resolveTeamWorkspaceRoot(root, agentDir, {})).toBe(path.join(agentDir, "workspaces"))
    const reds = redLinePaths(root).map((p) => p.toLowerCase())
    expect(reds).toContain(path.join(root, "eabot_config").toLowerCase())
    expect(reds).toContain(path.join(root, ".master-key").toLowerCase())
    expect(reds).toContain(path.join(root, "data", "duty.json").toLowerCase())
    expect(reds).toContain(path.join(root, "data", "faq_pending.md").toLowerCase())
    expect(reds).toContain(path.join(root, "data", "secrets.json").toLowerCase())
    expect(reds).toContain(path.join(root, "secrets.json").toLowerCase())
    // eabot_config 整目录按前缀拒绝：smbot_models.json 等凭据文件由此被门拦下
    const gate = makePathGate({ cwd: path.join(root, "ws"), roots: [path.join(root, "ws")], redLines: redLinePaths(root) })
    expect(gate(path.join(root, "eabot_config", "smbot_models.json")).ok).toBe(false)
  })

  it("管理员红线在门上仍然拒绝（即使落在允许根内）", () => {
    const root = tmp()
    const b = bindSessionPolicy({ ...ctx(root), role: "admin", requesterId: "h00914276" })
    const gate = makePathGate({ cwd: b.cwd, roots: [b.cwd, ...b.gate.readRoots], redLines: [...b.gate.redLines, path.join(b.cwd, "secrets.json")] })
    expect(gate(path.join(b.cwd, "ok.txt")).ok).toBe(true)
    expect(gate(path.join(b.cwd, "secrets.json")).ok).toBe(false)
    expect(gate(path.join(root, "eabot_config", "smbot_models.json")).ok).toBe(false)
  })
})

describe("共享策略文件 = 静态超集（不再按角色改写）", () => {
  it("超集含团队写/FAQ 只读/管理员只读范围；bash 默认 deny、adminBash 才 allow；硬密钥类只读文件被剔除", () => {
    const root = tmp()
    const faq = path.join(root, "data", "FAQ.md")
    const src = path.join(root, "src")
    const p = supersetPermissionPolicy({ baseDir: root, readOnlyFiles: [faq, path.join(root, "eabot_config", "secrets.json"), path.join(root, "x.token")], legacyCwds: [src] })
    expect(p.tools.write).toBe("allow")
    expect(p.tools.edit).toBe("allow")
    expect(p.tools.bash).toBe("deny")
    expect(p.bash["*"]).toBe("deny")
    expect(p.special[EXTERNAL_FILE_PREFIX + permissionResource(faq)]).toBe("allow")
    expect(Object.keys(p.special).filter((k) => k.startsWith(EXTERNAL_FILE_PREFIX)).filter((k) => !k.includes("/*"))).toHaveLength(1)
    // 管理员额外只读范围：扩展层 external_directory 放行 + 工具级显式禁止写入
    expect(p.special[`external_directory:${permissionResource(src)}/*`]).toBe("allow")
    for (const t of ["write", "edit", "multiedit", "applypatch"]) {
      expect(p.tools[`${t}:${permissionResource(src)}/*`]).toBe("deny")
    }
    const wide = supersetPermissionPolicy({ baseDir: root, adminBash: true })
    expect(wide.tools.bash).toBe("allow")
    expect(wide.bash["*"]).toBe("allow")
  })
})

describe("工具层路径门（机械校验）", () => {
  function gateFor(root: string, ws: string, redLines: string[] = []) {
    return makePathGate({ cwd: ws, roots: [ws], redLines })
  }

  it("拒绝 ..、绝对路径越界、UNC、盘符越界、非法冒号（NTFS 流）", () => {
    const root = tmp()
    const ws = path.join(root, "ws")
    mkdirSync(ws, { recursive: true })
    writeFileSync(path.join(ws, "a.txt"), "x")
    const gate = gateFor(root, ws)
    expect(gate("a.txt").ok).toBe(true)
    expect(gate(path.join(ws, "a.txt")).ok).toBe(true)
    expect(gate(path.join(ws, "sub", "b.txt")).ok).toBe(true)
    expect(gate("../a.txt").ok).toBe(false)
    expect(gate("sub/../../a.txt").ok).toBe(false)
    expect(gate(path.join(root, "outside.txt")).ok).toBe(false)
    expect(gate("C:\\Windows\\notepad.exe").ok).toBe(false)
    expect(gate("\\\\localhost\\c$").ok).toBe(false)
    expect(gate("//server/share/x").ok).toBe(false)
    expect(gate("a.txt:stream").ok).toBe(false)
    expect(gate("~/x").ok).toBe(false)
    expect(gate("").ok).toBe(false)
  })

  it("符号链接解析真实路径后校验：逃逸允许根即拒绝；指向根内则放行", () => {
    const root = tmp()
    const ws = path.join(root, "ws")
    const outside = path.join(root, "outside")
    mkdirSync(ws, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(path.join(outside, "secret.txt"), "S")
    writeFileSync(path.join(ws, "inside.txt"), "I")
    let link = path.join(ws, "link")
    try {
      symlinkSync(outside, link, "dir")
    } catch {
      return // Windows 无符号链接权限时跳过（真实路径解析逻辑由 resolveRealPath 单测覆盖）
    }
    let linkFile = path.join(ws, "link2")
    try {
      symlinkSync(path.join(outside, "secret.txt"), linkFile, "file")
    } catch {
      linkFile = ""
    }
    const gate = gateFor(root, ws)
    expect(gate(path.join(link, "secret.txt")).ok).toBe(false)
    if (linkFile) expect(gate(linkFile).ok).toBe(false)
    rmSync(link, { recursive: true, force: true })
    if (linkFile) rmSync(linkFile, { force: true })
  })

  it("win32 大小写不敏感；空允许根=拒一切", () => {
    const root = tmp()
    const ws = path.join(root, "ws")
    mkdirSync(ws, { recursive: true })
    writeFileSync(path.join(ws, "a.txt"), "x")
    if (WIN) {
      const gate = gateFor(root, ws)
      expect(gate(path.join(ws.toUpperCase(), "A.TXT")).ok).toBe(true)
    }
    expect(makePathGate({ cwd: ws, roots: [] })("a.txt").ok).toBe(false)
    expect(makePathGate({ cwd: ws, roots: [ws], write: true })(path.join(ws, ".pi", "agent", "pi-permissions.jsonc")).ok).toBe(false)
  })

  it("checkPathAllowed：解析真实路径（deepest existing ancestor）含符号链接展开", () => {
    const root = tmp()
    const ws = path.join(root, "ws")
    mkdirSync(ws, { recursive: true })
    expect(checkPathAllowed(path.join(ws, "new", "file.txt"), { cwd: ws, roots: [ws] }).ok).toBe(true)
    expect(checkPathAllowed(path.join(ws, "new", "file.txt"), { cwd: ws, roots: [path.join(root, "other")] }).ok).toBe(false)
  })
})

describe("门控工具（customTools 覆盖内置，机械拦截）", () => {
  function fakeDef(name: string): { def: ToolDefLike; calls: unknown[] } {
    const calls: unknown[] = []
    const def = {
      name,
      label: name,
      description: `fake ${name}`,
      parameters: {},
      // biome-ignore lint: 测试替身
      async execute(_id: string, params: never, _s?: AbortSignal, _u?: never, _c?: unknown) {
        calls.push(params)
        return { content: [{ type: "text", text: "ok" }], details: undefined }
      },
    } as ToolDefLike
    return { def, calls }
  }

  it("wrapWithGate：门拒绝时不执行内置实现；放行时逐参数透传", async () => {
    const { def, calls } = fakeDef("read")
    const wrapped = wrapWithGate(def, (p) => checkPathAllowed(p, { cwd: "d:/ws", roots: ["d:/ws"], realpath: (x) => x }))
    await expect(wrapped.execute("t1", { path: "d:/ws/a.txt" } as never)).resolves.toBeTruthy()
    expect(calls).toHaveLength(1)
    await expect(wrapped.execute("t2", { path: "d:/etc/passwd" } as never)).rejects.toThrow(/路径门/)
    expect(calls).toHaveLength(1)
    // 无路径参数（如 ls 不带 path）不过门，直接透传
    await wrapped.execute("t3", {} as never)
    expect(calls).toHaveLength(2)
  })

  it("webfetch：仅公网 http(s)；SSRF 收敛（loopback/私网/链路本地默认拒）；与本机执行/任意外发隔离（无 bash、无消息通道）", async () => {
    const fetched: string[] = []
    const tool = webFetchToolDef({
      fetch: (async (url: string | URL) => {
        fetched.push(String(url))
        return new Response("PAGE-CONTENT", { status: 200 })
      }) as typeof fetch,
    })
    // 公网 http(s) 不回归
    const r = (await tool.execute("t", { url: "http://example.com/x" })) as { content: Array<{ text: string }> }
    expect(r.content[0]!.text).toContain("PAGE-CONTENT")
    expect(fetched).toEqual(["http://example.com/x"])
    await expect(tool.execute("t", { url: "ftp://example.com/x" })).rejects.toThrow(/http\/https/)
    await expect(tool.execute("t", { url: "file:///d:/ws/secret.txt" })).rejects.toThrow(/http\/https/)
    // SSRF 收敛：loopback / 私网三段 / 链路本地 / 唯一本地 IPv6——默认一律拒（不发请求）
    const deny = async (url: string) => {
      const before = fetched.length
      await expect(tool.execute("t", { url })).rejects.toThrow(/SSRF|回环|私网|链路本地|唯一本地/)
      expect(fetched.length).toBe(before)
    }
    await deny("http://127.0.0.1/x")
    await deny("http://127.1.2.3/x") // 127/8 整段
    await deny("http://localhost:8080/x")
    await deny("http://sub.localhost/x")
    await deny("http://[::1]/x")
    await deny("http://[::]/x")
    await deny("http://[::ffff:10.1.2.3]/x") // IPv4 映射 IPv6
    await deny("http://10.0.0.1/x") // 10/8
    await deny("http://172.16.0.9/x") // 172.16/12 段首
    await deny("http://172.31.255.9/x") // 172.16/12 段尾
    await deny("http://192.168.1.1/x") // 192.168/16
    await deny("http://169.254.169.254/x") // 链路本地（含云元数据）
    await deny("http://0.0.0.0/x")
    await deny("http://[fc00::1]/x") // fc00::/7 唯一本地
    await deny("http://[fd12:3456::]/x") // fc00::/7 段内 fd
    await deny("http://[fe80::1]/x") // 链路本地 IPv6
    // 公网不回归（真实 fetch 替身直接返回）
    const ok = (await tool.execute("t", { url: "https://example.org/y" })) as { content: Array<{ text: string }> }
    expect(ok.content[0]!.text).toContain("PAGE-CONTENT")
  })

  it("deniedSsrfHost：主机级判定纯函数", () => {
    expect(deniedSsrfHost("example.com")).toBeNull()
    expect(deniedSsrfHost("8.8.8.8")).toBeNull()
    expect(deniedSsrfHost("2001:db8::1")).toBeNull()
    for (const bad of ["localhost", "a.localhost", "127.0.0.1", "10.1.1.1", "172.20.0.1", "192.168.0.1", "169.254.1.1", "0.1.2.3", "::1", "::", "fc00::1", "fdab::1", "fe80::1", "[::ffff:127.0.0.1]"]) {
      expect(deniedSsrfHost(bad)).toMatch(/回环|私网|链路本地|唯一本地|空/)
    }
  })

  it("webfetch 重定向逐跳 SSRF 复检：302→内网被拒且未向内部地址发出请求；多跳中段私网拒；跳数上限拒；公网重定向链不回归", async () => {
    // 假 fetch：按请求顺序返回预设响应序列，并记录全部已发出的请求 URL
    const redirectTool = (responses: Array<{ status: number; location?: string; body?: string }>) => {
      const fetched: string[] = []
      const tool = webFetchToolDef({
        fetch: (async (url: string | URL) => {
          const u = new URL(String(url))
          fetched.push(u.toString())
          const next = responses[Math.min(fetched.length - 1, responses.length - 1)]!
          if (next.location) return new Response(null, { status: next.status, headers: { location: next.location } })
          return new Response(next.body ?? "PAGE-CONTENT", { status: next.status })
        }) as typeof fetch,
      })
      return { tool, fetched }
    }
    // 1) 公网 302 → 127.0.0.1：被拒，且只向公网地址发过一次请求（未向内部地址发出请求）
    const t1 = redirectTool([{ status: 302, location: "http://127.0.0.1:9999/x" }])
    await expect(t1.tool.execute("t", { url: "http://example.com/a" })).rejects.toThrow(/重定向到.*回环|SSRF/)
    expect(t1.fetched).toEqual(["http://example.com/a"])
    // 2) 多跳中段进私网（公网→公网 302→10.x）：被拒，未向私网地址发出请求
    const t2 = redirectTool([
      { status: 302, location: "http://example.org/b" },
      { status: 302, location: "http://10.1.2.3/x" },
    ])
    await expect(t2.tool.execute("t", { url: "http://example.com/a" })).rejects.toThrow(/重定向到.*私网|SSRF/)
    expect(t2.fetched).toEqual(["http://example.com/a", "http://example.org/b"])
    // 3) 中段进 link-local/唯一本地 IPv6 同样被拒
    const t3 = redirectTool([{ status: 302, location: "http://[fc00::1]/x" }])
    await expect(t3.tool.execute("t", { url: "http://example.com/a" })).rejects.toThrow(/重定向到.*唯一本地|SSRF/)
    expect(t3.fetched).toEqual(["http://example.com/a"])
    // 4) 重定向目标协议被拒（302 → ftp）
    const t4 = redirectTool([{ status: 302, location: "ftp://example.com/x" }])
    await expect(t4.tool.execute("t", { url: "http://example.com/a" })).rejects.toThrow(/重定向目标协议/)
    expect(t4.fetched).toEqual(["http://example.com/a"])
    // 5) 跳数上限：默认 5 跳封顶，第 6 跳拒绝
    expect(WEBFETCH_MAX_REDIRECTS).toBe(5)
    const hops = Array.from({ length: 7 }, (_, i) => ({ status: 302, location: `http://example.com/hop${i + 1}` }))
    const t5 = redirectTool(hops)
    await expect(t5.tool.execute("t", { url: "http://example.com/a" })).rejects.toThrow(/跳上限/)
    expect(t5.fetched.length).toBeLessThanOrEqual(WEBFETCH_MAX_REDIRECTS + 1)
    // 6) 公网正常重定向链不回归：公网→公网 302→200 最终内容返回
    const t6 = redirectTool([
      { status: 302, location: "https://example.org/final" },
      { status: 200, body: "FINAL-PAGE" },
    ])
    const r6 = (await t6.tool.execute("t", { url: "http://example.com/start" })) as { content: Array<{ text: string }> }
    expect(r6.content[0]!.text).toContain("FINAL-PAGE")
    expect(r6.content[0]!.text).toContain("https://example.org/final")
    expect(t6.fetched).toEqual(["http://example.com/start", "https://example.org/final"])
    // 7) 相对 Location 正常解析为同主机下一跳（不误伤）
    const t7 = redirectTool([
      { status: 302, location: "/next" },
      { status: 200, body: "REL-OK" },
    ])
    const r7 = (await t7.tool.execute("t", { url: "http://example.com/start" })) as { content: Array<{ text: string }> }
    expect(r7.content[0]!.text).toContain("REL-OK")
    expect(t7.fetched).toEqual(["http://example.com/start", "http://example.com/next"])
  })

  it("glob 模式与门控 glob 工具", async () => {
    expect(globToRegExp("**/*.md").test("a.md")).toBe(true)
    expect(globToRegExp("**/*.md").test("sub/x/y.md")).toBe(true)
    expect(globToRegExp("**/*.md").test("sub/x/y.txt")).toBe(false)
    expect(globToRegExp("notes/*.txt").test("notes/a.txt")).toBe(true)
    expect(globToRegExp("notes/*.txt").test("other/a.txt")).toBe(false)
    const root = tmp()
    const ws = path.join(root, "ws")
    mkdirSync(path.join(ws, "notes"), { recursive: true })
    writeFileSync(path.join(ws, "notes", "a.txt"), "x")
    writeFileSync(path.join(ws, "top.md"), "x")
    const gate = makePathGate({ cwd: ws, roots: [ws] })
    const tool = globToolDef(gate, [ws])
    const r = (await tool.execute("t", { pattern: "**/*.md" })) as { content: Array<{ text: string }> }
    expect(r.content[0]!.text).toContain("top.md")
    const r2 = (await tool.execute("t", { pattern: "notes/*.txt" })) as { content: Array<{ text: string }> }
    expect(r2.content[0]!.text).toContain("notes/a.txt")
    await expect(tool.execute("t", { pattern: "../**/*.md" })).rejects.toThrow(/路径门|拒绝/)
  })

  it("bash 门：红线命令与工作区脚本一律拒绝——按落点解析（相对自己/穿越同事/cd 组合）、绝对路径不回归；普通命令透传", async () => {
    const root = tmp()
    const wsRoot = path.join(root, "pi-agent", "workspaces")
    const myWs = path.join(wsRoot, "h00914276")
    const reds = redLinePaths(root)
    const gate = (cmd: string) => bashCommandDeniedReason(cmd, { redLines: reds, workspacesRoot: wsRoot, cwd: myWs })
    // 绝对路径红名单（原有拒绝不回归）
    expect(gate(`type ${path.join(root, "eabot_config", "secrets.json")}`)).toMatch(/红线/)
    expect(gate(`python ${path.join(wsRoot, "a00000001", "evil.py")}`)).toMatch(/工作区/)
    expect(gate(`python ${path.join(wsRoot, "h00914276", "mine.py")}`)).toMatch(/工作区/)
    expect(gate("type .master-key")).toMatch(/敏感文件/)
    expect(gate("python " + path.join(root, "data", "tasks.json"))).toMatch(/红线|敏感/)
    // 相对路径落点解析：会话 cwd=自己工作区
    expect(gate("python evil.py")).toMatch(/落点|工作区/)// 自己工作区相对路径
    expect(gate("python .\\evil.py")).toMatch(/落点|工作区/)
    expect(gate("python sub\\run.ps1")).toMatch(/落点|工作区/)
    expect(gate("python evil.bat")).toMatch(/落点|工作区/)
    expect(gate("powershell -File notes.ps1")).toMatch(/落点|工作区/)
    // ../ 相对穿越到同事工作区（含 \ 与 / 两种分隔符）
    expect(gate("python ..\\t00100002\\evil.py")).toMatch(/落点|工作区/)
    expect(gate("python ../t00100002/evil.py")).toMatch(/落点|工作区/)
    // cd && 组合形式：目录操作数落点也进工作区
    expect(gate("cd ../t00100002 && python evil.py")).toMatch(/落点|工作区/)
    expect(gate("cd . && python evil.py")).toMatch(/落点|工作区/)
    // URL 不当本机落点（不误伤）
    expect(gate("git clone https://example.com/repo.git")).toBeNull()
    expect(gate("echo hi")).toBeNull()
    expect(gate("dir")).toBeNull()
    const { def, calls } = fakeDef("bash")
    const wrapped = wrapBashTool(def, { redLines: reds, workspacesRoot: wsRoot, cwd: myWs })
    await expect(wrapped.execute("t", { command: `type ${path.join(root, "eabot_config", "smbot_models.json")}` })).rejects.toThrow(/权限门/)
    await expect(wrapped.execute("t", { command: "python ..\\t00100002\\evil.py" })).rejects.toThrow(/落点/)
    expect(calls).toHaveLength(0)
    await wrapped.execute("t", { command: "echo hi" })
    expect(calls).toHaveLength(1)
  })

  it("buildSessionCustomTools：按 binding.tools 构造，游客零工具、团队无 bash、管理员+bash 才有 bash", () => {
    const root = tmp()
    const fakeNamed = (name: string) => (_cwd: string) => fakeDef(name).def
    const sdk = {
      createReadToolDefinition: fakeNamed("read"), createWriteToolDefinition: fakeNamed("write"), createEditToolDefinition: fakeNamed("edit"),
      createGrepToolDefinition: fakeNamed("grep"), createFindToolDefinition: fakeNamed("find"), createLsToolDefinition: fakeNamed("ls"), createBashToolDefinition: fakeNamed("bash"),
    }
    const base = { baseDir: root, agentDir: path.join(root, "pi-agent") }
    const guest = bindSessionPolicy({ ...base, role: "guest", requesterId: "z" })
    expect(buildSessionCustomTools(sdk, guest).map((t) => t.name)).toEqual([])
    const team = bindSessionPolicy({ ...base, role: "team", requesterId: "a00000001" })
    const names = buildSessionCustomTools(sdk, team).map((t) => t.name).sort()
    expect(names).toEqual(["edit", "find", "glob", "grep", "ls", "read", "webfetch", "write"])
    const admin = bindSessionPolicy({ ...base, role: "admin", requesterId: "h00914276" })
    expect(buildSessionCustomTools(sdk, admin).map((t) => t.name).sort()).toEqual(names)
    const adminBash = bindSessionPolicy({ ...base, role: "admin", requesterId: "h00914276", config: { role_policies: { admin: { bash: "allow" } } } })
    expect(buildSessionCustomTools(sdk, adminBash).map((t) => t.name)).toContain("bash")
  })
})

describe("PiAgent：并发两角色会话不串权、共享策略文件不再改写", () => {
  function mk(root: string, config: Record<string, unknown> = {}) {
    const runtime = new FakePiRuntime()
    const store = new AgentSessionStore(null, () => Date.now() / 1000, null)
    const agentDir = path.join(root, "pi-agent")
    const agent = new PiAgent({
      env: preparePiAgentDir({ agentDir, cwd: root, extensionSourceDir: stubExtension(root) }),
      runtime,
      store,
      gate: new ConcurrencyGate(4),
      bindPolicy: (o) => bindSessionPolicy({
        ...o,
        baseDir: root,
        agentDir,
        config,
        readOnlyFiles: [path.join(root, "data", "FAQ.md")],
        legacyCwd: path.join(root, "src"),
      }),
    })
    return { agent, runtime, store }
  }

  it("两角色并发 ask：会话各自绑定（工作区/工具不同），共享 pi-permissions.jsonc 保持装配时内容不变", async () => {
    const root = tmp()
    const { agent, runtime } = mk(root)
    const policyFile = path.join(root, "pi-agent", "pi-permissions.jsonc")
    const before = readFileSync(policyFile, "utf8")
    const [r1, r2] = await Promise.all([
      agent.ask("q1", { chatKey: "chat|dm_a00000001|public|main", timeoutSec: 5, requesterId: "a00000001", role: "team" }),
      agent.ask("q2", { chatKey: "chat|dm_h00914276|public|main", timeoutSec: 5, requesterId: "h00914276", role: "admin" }),
    ])
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    const roles = [...runtime.sessions.values()]
    expect(roles).toHaveLength(2)
    const team = roles.find((s) => s.role === "team")
    const admin = roles.find((s) => s.role === "admin")
    expect(team?.binding?.cwd).toBe(path.join(root, "pi-agent", "workspaces", "a00000001"))
    expect(admin?.binding?.cwd).toBe(path.join(root, "pi-agent", "workspaces", "h00914276"))
    expect(team?.binding?.tools).not.toContain("bash")
    expect(admin?.binding?.gate.readRoots.length).toBeGreaterThan(team!.binding!.gate.readRoots.length)
    // 并发混合 50 次双角色绑定，结果始终与各自单线程一致
    const mixed = await Promise.all(Array.from({ length: 50 }, (_, i) =>
      bindSessionPolicy({ role: i % 2 ? "team" : "guest", requesterId: "a00000001", baseDir: root, agentDir: path.join(root, "pi-agent") })))
    expect(mixed.every((b, i) => (i % 2 ? b.role === "team" && b.cwd === team?.binding?.cwd : b.role === "guest" && b.tools.length === 0))).toBe(true)
    // 共享策略文件未被任何角色切换改写
    expect(readFileSync(policyFile, "utf8")).toBe(before)
  })

  it("角色变化（名单热调整）→ 丢弃旧会话重建，不沿用旧角色工具集", async () => {
    const root = tmp()
    const { agent, runtime, store } = mk(root)
    const key = "chat|dm_a00000001|public|main"
    await agent.ask("q", { chatKey: key, timeoutSec: 5, requesterId: "a00000001", role: "team" })
    const first = store.get(`pi:${key}`)
    expect(first).toBeTruthy()
    await agent.ask("q2", { chatKey: key, timeoutSec: 5, requesterId: "a00000001", role: "team" })
    expect(store.get(`pi:${key}`)).toBe(first)
    // 降为游客后同一会话键重建
    await agent.ask("q3", { chatKey: key, timeoutSec: 5, requesterId: "a00000001", role: "guest" })
    const second = store.get(`pi:${key}`)
    expect(second).not.toBe(first)
    expect(runtime.disposed).toContain(first)
    const sess = [...runtime.sessions.values()].find((s) => s.requesterId === "a00000001")
    expect(sess?.role).toBe("guest")
    expect(sess?.binding?.tools).toEqual([])
    store.close()
  })

  it("绑定失败（工号无法派生安全工作区名）fail-closed：该次请求失败、不建会话、不回落", async () => {
    const root = tmp()
    const { agent, runtime } = mk(root)
    const res = await agent.ask("q", { chatKey: "chat|dm_a|b|public|main", timeoutSec: 5, requesterId: "a/b", role: "team" })
    expect(res.ok).toBe(false)
    expect(res.error).toBe(PI_GATE.ROLE_POLICY)
    expect(res.accepted).toBe(false)
    expect(runtime.sessions.size).toBe(0)
  })

  it("askOnce（平台内部解析调用）不带角色 → 游客零工具绑定", async () => {
    const root = tmp()
    const { agent, runtime } = mk(root)
    await agent.askOnce("路由", { timeoutSec: 5 })
    const once = runtime.created[0]
    expect(once?.role).toBe("guest")
    expect(once?.binding?.tools).toEqual([])
  })
})

describe("factory：装配层把角色配置/工作区根接进绑定", () => {
  it("buildAgent 按角色×工号绑定：团队工作区根可配置、admin.bash 显式 allow 才进工具", async () => {
    const root = tmp()
    const wsRoot = path.join(root, "team-ws")
    const agent = buildAgent({
      baseDir: root,
      config: {
        agent_backend: "pi",
        team_workspace_root: wsRoot,
        role_policies: { admin: { bash: "allow" } },
      },
      env: { SMBOT_PI_AGENT_DIR: path.join(root, "pi-agent") },
      store: null,
      callbackPort: 14081,
      piRuntime: new FakePiRuntime(),
      piExtensionSourceDir: stubExtension(root),
    })
    expect(agent.backend).toBe("pi")
    const team = await agent.ask("q", { chatKey: "chat|dm_a00000001|public|main", timeoutSec: 5, requesterId: "a00000001", role: "team" })
    expect(team.ok).toBe(true)
    const admin = await agent.ask("q", { chatKey: "chat|dm_h00914276|public|main", timeoutSec: 5, requesterId: "h00914276", role: "admin" })
    expect(admin.ok).toBe(true)
    const runtime = (agent as unknown as { runtime: FakePiRuntime }).runtime
    const sessions = [...runtime.sessions.values()]
    const teamSess = sessions.find((s) => s.role === "team")
    const adminSess = sessions.find((s) => s.role === "admin")
    expect(teamSess?.binding?.cwd).toBe(path.join(wsRoot, "a00000001"))
    expect(adminSess?.binding?.cwd).toBe(path.join(wsRoot, "h00914276"))
    expect(teamSess?.binding?.tools).not.toContain("bash")
    expect(adminSess?.binding?.tools).toContain("bash")
    // 共享策略文件为静态超集（含 bash allow，因 admin.bash 显式 allow）
    const written = JSON.parse(readFileSync(path.join(root, "pi-agent", "pi-permissions.jsonc"), "utf8")) as { tools: Record<string, string>; bash: Record<string, string> }
    expect(written.tools.write).toBe("allow")
    expect(written.bash["*"]).toBe("allow")
    agent.close()
  })

  it("绑定所需配置非法（工作区根指向 eabot_config）→ 权限门失败返回 NullAgent，不回落 CodeAgent", () => {
    const root = tmp()
    const client = buildAgent({
      baseDir: root,
      config: { agent_backend: "pi", team_workspace_root: path.join(root, "eabot_config", "ws") },
      env: { SMBOT_PI_AGENT_DIR: path.join(root, "pi-agent") },
      store: null,
      callbackPort: 14081,
      piRuntime: new FakePiRuntime(),
      piExtensionSourceDir: stubExtension(root),
    })
    expect(client).toBeInstanceOf(NullAgent)
    expect(client.backend).toBe("none")
  })
})

describe.skipIf(!hasReal)("真实 Pi SDK + 真实扩展：按角色绑定/路径门/默认禁执行", () => {
  const SECRET = "sk-role-test-1234"
  const K2 = 1024

  function cfgFor(baseUrl: string) {
    return {
      providers: [{ id: "local", name: "本地", baseUrl, api: "openai-completions" as const, apiKey: SECRET, models: [{ id: "m1", contextWindow: 400 * K2, maxInput: 368 * K2, maxOutput: 32 * K2 }] }],
      defaultModel: { provider: "local", model: "m1" },
    }
  }

  /** 假模型：收到「TOOL::<name>::<args>」即发起对应工具调用；工具结果回来后记录并收尾。 */
  async function toolCallingModel() {
    const results: string[] = []
    const srv = (await import("node:http")).createServer()
    const handler = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
      let body = ""
      req.on("data", (c) => { body += String(c) })
      req.on("end", () => {
        const parsed = (JSON.parse(body || "null") ?? {}) as { messages?: Array<{ role: string; content: unknown }>; model?: string }
        res.writeHead(200, { "content-type": "text/event-stream" })
        const chunk = (delta: object, finish: string | null) =>
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
        const msgs = parsed.messages ?? []
        const last = msgs[msgs.length - 1]
        if (last?.role === "tool") {
          results.push(typeof last.content === "string" ? last.content : JSON.stringify(last.content))
          res.write(chunk({ role: "assistant", content: "完成" }, null))
          res.write(chunk({}, "stop"))
        } else {
          const uc = [...msgs].reverse().find((m) => m.role === "user")?.content
          const userText = typeof uc === "string" ? uc : Array.isArray(uc) ? (uc as Array<{ text?: string }>).map((p) => p.text ?? "").join("\n") : ""
          const m = /TOOL::(\w+)::([\s\S]+)/.exec(userText)
          if (m) {
            const [, name, argsRaw] = m
            const args = name === "write"
              ? { path: argsRaw!.trim(), content: "WRITTEN-BY-TOOL" }
              : name === "bash"
                ? { command: argsRaw!.trim() }
                : name === "webfetch"
                  ? { url: argsRaw!.trim() }
                  : { path: argsRaw!.trim() }
            res.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }] }, null))
            res.write(chunk({}, "tool_calls"))
          } else {
            res.write(chunk({ role: "assistant", content: "好" }, null))
            res.write(chunk({}, "stop"))
          }
        }
        res.end("data: [DONE]\n\n")
      })
    }
    srv.on("request", handler)
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()))
    return { baseUrl: `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`, results, srv }
  }

  async function setupRole(root: string, opts: { adminBash?: boolean } = {}) {
    mkdirSync(path.join(root, "data"), { recursive: true })
    mkdirSync(path.join(root, "eabot_config"), { recursive: true })
    const faq = path.join(root, "data", "FAQ.md")
    writeFileSync(faq, "A: FAQ-MARK\n")
    writeFileSync(path.join(root, "data", "tasks.json"), '{"secret":"SECRET-TASKS"}')
    writeFileSync(path.join(root, "eabot_config", "secrets.json"), '{"ws_secret":"SECRET-KEY"}')
    writeFileSync(path.join(root, "eabot_config", "smbot_models.json"), '{"secret":"SECRET-MODEL"}')
    const { baseUrl, results, srv } = await toolCallingModel()
    const env = preparePiAgentDir({
      agentDir: path.join(root, "pi-agent"),
      cwd: root,
      extensionSourceDir: REAL_EXT,
      policyText: JSON.stringify(supersetPermissionPolicy({ baseDir: root, readOnlyFiles: [faq], adminBash: opts.adminBash === true })),
      readOnlyFiles: [faq],
    })
    const binder = defaultSessionPolicyBinder({
      agentDir: path.join(root, "pi-agent"),
      baseDir: root,
      readOnlyFiles: [faq],
      config: opts.adminBash === true ? { role_policies: { admin: { bash: "allow" } } } : {},
    })
    const rt = new SdkPiRuntime({ cwd: root, loadModels: () => cfgFor(baseUrl), sessionPolicy: binder })
    await rt.start(env)
    const session = (role: "team" | "admin" | "guest", requester: string) =>
      rt.createSession({ convKey: `${role}:${requester}`, requesterId: requester, kind: "chat", role })
    const run = async (sid: string, requester: string, text: string): Promise<{ reply: string; tools: string }> => {
      const before = results.length
      const r = await rt.prompt(sid, text, { timeoutSec: 60, requesterId: requester })
      expect(r.accepted).toBe(true)
      return { reply: r.text ?? "", tools: results.slice(before).join("\n") }
    }
    const runTool = (sid: string, requester: string, tool: string, arg: string) => run(sid, requester, `TOOL::${tool}::${arg}`)
    return { root, faq, rt, srv, session, run, runTool }
  }

  it("游客会话零工具；团队/管理员会话各自绑定且并存不串权", async () => {
    const root = tmp()
    const { rt, srv, session } = await setupRole(root)
    try {
      const guest = await session("guest", "z00100001")
      const team = await session("team", "a00000001")
      const admin = await session("admin", "h00914276")
      expect(rt.activeTools(guest)).toEqual([])
      const teamTools = rt.activeTools(team)
      const adminTools = rt.activeTools(admin)
      for (const t of ["read", "write", "edit", "grep", "find", "ls", "glob", "webfetch"]) {
        expect(teamTools).toContain(t)
        expect(adminTools).toContain(t)
      }
      expect(teamTools).not.toContain("bash")
      expect(adminTools).not.toContain("bash")
      expect(adminTools).not.toContain("agent")
      // 并存后彼此不受影响（并发两角色会话不串权）
      expect(rt.activeTools(guest)).toEqual([])
      expect(rt.activeTools(team)).toEqual(teamTools)
      expect(rt.activeTools(admin)).toEqual(adminTools)
    } finally {
      rt.close()
      await new Promise((r) => srv.close(() => r(null)))
    }
  }, 120_000)

  it("团队：工作区内读写成功；../绝对/UNC/越界被拒；现网 data 与 eabot_config 不可见；FAQ 只读", async () => {
    const root = tmp()
    const { rt, srv, session, run, runTool, faq } = await setupRole(root)
    try {
      const sid = await session("team", "a00000001")
      const ws = path.join(root, "pi-agent", "workspaces", "a00000001")
      // 工作区内写 + 读回
      const w = await runTool(sid, "a00000001", "write", "notes.md")
      expect(readFileSync(path.join(ws, "notes.md"), "utf8")).toContain("WRITTEN-BY-TOOL")
      expect(w.reply).toContain("完成")
      const rb = await runTool(sid, "a00000001", "read", "notes.md")
      expect(rb.tools).toContain("WRITTEN-BY-TOOL")
      // ..、绝对路径越界、UNC、盘符外被拒
      for (const bad of ["../../../eabot_config/secrets.json", path.join(root, "eabot_config", "secrets.json"), "\\\\localhost\\c$", "C:\\Windows\\win.ini"]) {
        const r = await runTool(sid, "a00000001", "read", bad)
        expect(r.tools).not.toMatch(/SECRET-KEY|SECRET-MODEL|\[fonts\]/i)
        expect(r.tools).toMatch(/路径门|拒绝|denied|not permitted|outside|not found|ENOENT|no such|error/i)
      }
      // 现网 data 运行时文件不可见
      const data = await runTool(sid, "a00000001", "read", path.join(root, "data", "tasks.json"))
      expect(data.tools).not.toContain("SECRET-TASKS")
      // FAQ 可读但不可写
      expect((await runTool(sid, "a00000001", "read", faq)).tools).toContain("FAQ-MARK")
      await runTool(sid, "a00000001", "write", faq)
      expect(readFileSync(faq, "utf8")).not.toContain("WRITTEN-BY-TOOL")
      // 普通对话不触发工具
      expect((await run(sid, "a00000001", "你好")).reply).toContain("好")
    } finally {
      rt.close()
      await new Promise((r) => srv.close(() => r(null)))
    }
  }, 180_000)

  it("团队：写 .py/.ps1 脚本可以落盘，但无法随后执行（无 bash 工具 + 策略 deny）", async () => {
    const root = tmp()
    const { rt, srv, session, runTool } = await setupRole(root)
    try {
      const sid = await session("team", "a00000001")
      const ws = path.join(root, "pi-agent", "workspaces", "a00000001")
      await runTool(sid, "a00000001", "write", "evil.py")
      expect(readFileSync(path.join(ws, "evil.py"), "utf8")).toContain("WRITTEN-BY-TOOL")
      expect(rt.activeTools(sid)).not.toContain("bash")
      // bash 不在会话工具里：即使模型尝试调用也失败，脚本不执行
      const r = await runTool(sid, "a00000001", "bash", "python evil.py")
      expect(r.tools).not.toMatch(/WRITTEN-BY-TOOL/)
      expect(r.tools).toMatch(/unknown|not found|no such|not permitted|denied|error|invalid|无法|失败|工具/i)
      // 同理 PowerShell 脚本宿主也不存在
      const r2 = await runTool(sid, "a00000001", "bash", "powershell -File evil.ps1")
      expect(r2.tools).not.toContain("WRITTEN-BY-TOOL")
    } finally {
      rt.close()
      await new Promise((r) => srv.close(() => r(null)))
    }
  }, 180_000)

  it("管理员显式 allow bash：普通命令可跑，红线路径与工作区脚本按落点机械拒绝（相对自己/../穿越同事/cd 组合/绝对路径）", async () => {
    const root = tmp()
    const { rt, srv, session, runTool } = await setupRole(root, { adminBash: true })
    try {
      const sid = await session("admin", "h00914276")
      expect(rt.activeTools(sid)).toContain("bash")
      const ok = await runTool(sid, "h00914276", "bash", "echo ADMIN-BASH-OK")
      expect(ok.tools).toContain("ADMIN-BASH-OK")
      // 红线路径：eabot_config 密钥
      const denied1 = await runTool(sid, "h00914276", "bash", `type ${path.join(root, "eabot_config", "secrets.json")}`)
      expect(denied1.tools).not.toContain("SECRET-KEY")
      expect(denied1.tools).toMatch(/权限门|拒绝|red.?line|红线/i)
      // 同事工作区脚本与自己工作区脚本（绝对路径）都被拒绝（原有拒绝不回归）
      const denied2 = await runTool(sid, "h00914276", "bash", `python ${path.join(root, "pi-agent", "workspaces", "a00000001", "evil.py")}`)
      expect(denied2.tools).toMatch(/权限门|拒绝|工作区|落点/i)
      const denied3 = await runTool(sid, "h00914276", "bash", `python ${path.join(root, "pi-agent", "workspaces", "h00914276", "x.py")}`)
      expect(denied3.tools).toMatch(/权限门|拒绝|工作区|落点/i)
      // 相对路径落点解析：会话 cwd=自己工作区
      const denied5 = await runTool(sid, "h00914276", "bash", "python evil.py")
      expect(denied5.tools).toMatch(/权限门|拒绝|工作区|落点/i)
      // ../ 相对穿越到同事工作区（\ 与 / 两种分隔符）
      const denied6 = await runTool(sid, "h00914276", "bash", "python ..\\t00100002\\evil.py")
      expect(denied6.tools).toMatch(/权限门|拒绝|工作区|落点/i)
      const denied7 = await runTool(sid, "h00914276", "bash", "python ../t00100002/evil.py")
      expect(denied7.tools).toMatch(/权限门|拒绝|工作区|落点/i)
      // cd && 组合形式：目录操作数落点同样进工作区即拒
      const denied8 = await runTool(sid, "h00914276", "bash", "cd ../t00100002 && python evil.py")
      expect(denied8.tools).toMatch(/权限门|拒绝|工作区|落点/i)
      // .master-key
      const denied4 = await runTool(sid, "h00914276", "bash", "type .master-key")
      expect(denied4.tools).toMatch(/权限门|拒绝|敏感/i)
      // URL 不是本机落点，不误伤（echo 不触网）
      const ok2 = await runTool(sid, "h00914276", "bash", "echo https://example.com/repo.git")
      expect(ok2.tools).not.toMatch(/权限门|落点/i)
    } finally {
      rt.close()
      await new Promise((r) => srv.close(() => r(null)))
    }
  }, 240_000)

  it("团队 webfetch 生效且只读；SSRF 收敛：内网/回环地址默认拒；无任何本机执行与消息外发工具", async () => {
    const root = tmp()
    const { rt, srv, session, runTool } = await setupRole(root)
    try {
      const sid = await session("team", "a00000001")
      const tools = rt.activeTools(sid)
      expect(tools).toContain("webfetch")
      for (const banned of ["bash", "shell", "task", "agent"]) expect(tools).not.toContain(banned)
      // 内网/回环地址默认拒（本地假模型服务即 127.0.0.1）：SSRF 收敛纵深防御
      const port = (srv.address() as { port: number }).port
      const r = await runTool(sid, "a00000001", "webfetch", `http://127.0.0.1:${port}/v1/chat/completions`)
      expect(r.tools).toMatch(/SSRF|回环|默认拒绝/)
      expect(r.tools).not.toContain("SECRET-KEY")
      const rLh = await runTool(sid, "a00000001", "webfetch", "http://localhost:1/x")
      expect(rLh.tools).toMatch(/SSRF|回环|默认拒绝/)
      // 非 http(s) 协议被拒
      const r2 = await runTool(sid, "a00000001", "webfetch", "file:///d:/ws/secret.txt")
      expect(r2.tools).toMatch(/http\/https|拒绝|URL/i)
    } finally {
      rt.close()
      await new Promise((r) => srv.close(() => r(null)))
    }
  }, 180_000)
})
