/**
 * v1 访问策略（acl/access-policy.ts，access_policy）→ Pi 会话绑定边界测试（Pi 专用）：
 * - 授权解析（resolveAccessGrant）：策略缺失/损坏（null=关）、未列名、黑名单、角色未开 agent 一律 fail-closed；
 * - 能力映射（bindAccessSessionPolicy）：workspace none/read/write → 读/写允许根；工具 ∩ 已装配安全工具集，
 *   写类仅 workspace=write；未知工具/未知 workspace 一律拒绝；bash 永不出现（配置变更不能启用任意执行）；
 * - PiAgent（FakePiRuntime）：排队前/出队后/结果交付前三重检查；授权指纹变化（含降权）即丢弃重建会话，
 *   绝不沿用旧上下文/工具；askOnce 仅保留平台内部零工具路径；
 * - factory 治理模式：accessPolicy 注入后只允许 Pi/none（http/codeagent 拒绝，禁止无闸回退），
 *   超集不含 bash、pi_cwd/role_policies.admin.bash 旧放行不再生效；未注入时兼容分支保持旧行为；
 * - 真实本地扩展（无需真模型密钥）：钉死扩展强制加载 + 授权工具集逐会话生效 + behaviorPrompt 注入系统提示。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ConcurrencyGate } from "../src/agent/gate.js"
import { AgentSessionStore } from "../src/agent/session-store.js"
import { HttpAgent, NullAgent, PrintAgent } from "../src/agent/clients.js"
import { buildAgent } from "../src/agent/factory.js"
import { emptyAccessPolicy, readAccessPolicy, type AccessPolicy, type AccessRole } from "../src/acl/access-policy.js"
import {
  FakePiRuntime,
  PI_GATE,
  PiAgent,
  PiGateError,
  SdkPiRuntime,
  bindAccessSessionPolicy,
  bindSessionPolicy,
  defaultAccessSessionBinder,
  failClosedSessionPolicyBinder,
  preparePiAgentDir,
  resolveAccessGrant,
  supersetPermissionPolicy,
  type AccessGrant,
  type AccessSessionBinding,
  type SessionPolicyBinding,
} from "../src/agent/pi/index.js"

const temps: string[] = []
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "smbot-access-"))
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

const ADMIN_ID = "h00914276"
const TEAM_ID = "a00000001"
const OUTSIDER = "z00100001"

/** 构造一份能通过主线程 readAccessPolicy 校验的 access_policy 原始配置（真实契约路径）。 */
function rawPolicy(o: {
  people?: Record<string, string>
  roles?: Record<string, Record<string, unknown>>
  blocked?: string[]
  generation?: string
} = {}): Record<string, unknown> {
  return {
    version: 1,
    people: o.people ?? {},
    blocked: o.blocked ?? [],
    roles: {
      admin: {
        name: "管理员",
        push: { scope: "reply_only", recipients: [], immediate: false, scheduled: false },
        capabilities: { agent: true, schedule: true, tools: ["read", "grep", "find", "ls", "glob"], workspace: "read", behaviorPrompt: "" },
      },
      guest: {
        name: "游客",
        push: { scope: "reply_only", recipients: [], immediate: false, scheduled: false },
        capabilities: { agent: false, schedule: false, tools: [], workspace: "none", behaviorPrompt: "" },
      },
      ...(o.roles ?? {}),
    },
    adminBindings: {},
    ...(o.generation ? { generation: o.generation } : {}),
  }
}

/** 经真实契约（readAccessPolicy → validateAccessPolicy）解析出的 AccessPolicy；无效输入返回 null。 */
function readPolicy(o: Parameters<typeof rawPolicy>[0] = {}): AccessPolicy | null {
  return readAccessPolicy({ access_policy: rawPolicy(o) })
}

/** 手工授权（仅测试拒未知能力用：先取真实授权，再覆盖角色/工号以构造 readRole 校验不可能出现的形态）。 */
function grantOf(personId: string, roleId: string, role: unknown): AccessGrant {
  const out = resolveAccessGrant(() => readPolicy({ people: { a00000001: "admin" } }), "a00000001")
  if (!out.ok) throw new Error("测试夹具授权失败")
  return { ...out.grant, personId, roleId, role: role as AccessRole }
}

describe("resolveAccessGrant：策略缺失/未授权 fail-closed，授权带指纹", () => {
  it("策略缺失（null=关）与 accessor 抛异常一律按 access_policy_missing", () => {
    expect(resolveAccessGrant(() => null, ADMIN_ID)).toEqual({ ok: false, reason: PI_GATE.ACCESS_POLICY })
    expect(resolveAccessGrant(() => {
      throw new Error("boom")
    }, ADMIN_ID)).toEqual({ ok: false, reason: PI_GATE.ACCESS_POLICY })
  })

  it("未列名/黑名单/无效工号一律 access_denied；列名且角色开 agent 才授权", () => {
    const people = { [ADMIN_ID]: "admin", [TEAM_ID]: "guest" }
    expect(resolveAccessGrant(() => readPolicy({ people }), OUTSIDER)).toEqual({ ok: false, reason: PI_GATE.ACCESS_DENIED })
    expect(resolveAccessGrant(() => readPolicy({ people }), "")).toEqual({ ok: false, reason: PI_GATE.ACCESS_DENIED })
    expect(resolveAccessGrant(() => readPolicy({ people: { [ADMIN_ID]: "admin" }, blocked: [ADMIN_ID] }), ADMIN_ID))
      .toEqual({ ok: false, reason: PI_GATE.ACCESS_DENIED })
    expect(resolveAccessGrant(() => readPolicy({ people: { [ADMIN_ID]: "admin" }, blocked: [ADMIN_ID] }), ADMIN_ID))
      .toEqual({ ok: false, reason: PI_GATE.ACCESS_DENIED })
    // 角色未开 agent（guest）：授权解析本身给出该角色（agent 能力开闸在 PiAgent.agentGrant，见下组测试）
    const guest = resolveAccessGrant(() => readPolicy({ people }), TEAM_ID)
    expect(guest.ok).toBe(true)
    if (guest.ok) expect(guest.grant.role.capabilities.agent).toBe(false)
    const ok = resolveAccessGrant(() => readPolicy({ people }), ADMIN_ID)
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.grant.personId).toBe(ADMIN_ID)
      expect(ok.grant.roleId).toBe("admin")
      expect(ok.grant.role.capabilities.workspace).toBe("read")
      expect(ok.grant.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it("授权指纹随工号/角色/角色能力/generation 变化（策略每次实际修改都换指纹）", () => {
    const people = { [ADMIN_ID]: "admin", [TEAM_ID]: "admin" }
    const g1 = resolveAccessGrant(() => readPolicy({ people, generation: "g1" }), ADMIN_ID)
    const g2 = resolveAccessGrant(() => readPolicy({ people, generation: "g1" }), ADMIN_ID)
    const gGen = resolveAccessGrant(() => readPolicy({ people, generation: "g2" }), ADMIN_ID)
    const gPerson = resolveAccessGrant(() => readPolicy({ people, generation: "g1" }), TEAM_ID)
    const gTools = resolveAccessGrant(() => readPolicy({
      people,
      generation: "g1",
      roles: {
        admin: {
          name: "管理员",
          push: { scope: "reply_only", recipients: [], immediate: false, scheduled: false },
          capabilities: { agent: true, schedule: true, tools: ["read"], workspace: "read", behaviorPrompt: "" },
        },
      },
    }), ADMIN_ID)
    expect(g1.ok && g2.ok && gGen.ok && gPerson.ok && gTools.ok).toBe(true)
    if (g1.ok && g2.ok && gGen.ok && gPerson.ok && gTools.ok) {
      expect(g2.grant.fingerprint).toBe(g1.grant.fingerprint)
      expect(gGen.grant.fingerprint).not.toBe(g1.grant.fingerprint)
      expect(gPerson.grant.fingerprint).not.toBe(g1.grant.fingerprint)
      expect(gTools.grant.fingerprint).not.toBe(g1.grant.fingerprint)
    }
  })
})

describe("bindAccessSessionPolicy：能力 → 会话策略绑定（拒未知能力、无 bash）", () => {
  function base(root: string) {
    return { baseDir: root, agentDir: path.join(root, "pi-agent"), readOnlyFiles: [path.join(root, "data", "FAQ.md")] }
  }

  it("默认管理员角色：工号显式加入 people 后仅个人工作区读 + 安全读工具，无 bash（默认 admin 工号在明确添加后启用 agent/schedule）", () => {
    const root = tmp()
    const policy = emptyAccessPolicy()
    policy.people = { [ADMIN_ID]: "admin" }
    const out = resolveAccessGrant(() => policy, ADMIN_ID)
    expect(out.ok).toBe(true)
    if (!out.ok) return
    const b = bindAccessSessionPolicy({ grant: out.grant, ...base(root) })
    expect(b.roleId).toBe("admin")
    expect(b.requesterId).toBe(ADMIN_ID)
    expect(b.access.agent).toBe(true)
    expect(b.access.schedule).toBe(true)
    expect([...b.tools].sort()).toEqual(["find", "glob", "grep", "ls", "read"])
    expect(b.cwd).toBe(path.join(root, "pi-agent", "workspaces", ADMIN_ID))
    expect(b.gate.readRoots).toEqual([b.cwd, path.join(root, "data", "FAQ.md")])
    expect(b.gate.writeRoots).toEqual([])
    expect(b.workspace).toBe(b.cwd)
    // 快照层同样没有 bash（v1 治理下 bash 永不出现）
    expect(b.policy.tools.bash).toBe("deny")
    expect(b.policy.bash["*"]).toBe("deny")
    expect(b.fingerprint).toBe(out.grant.fingerprint)
  })

  it("workspace=write 角色才保留写类工具；workspace=read 即使声明写工具也被剔除（拒未知/越权能力）", () => {
    const root = tmp()
    const dev = bindAccessSessionPolicy({
      grant: grantOf(TEAM_ID, "dev", {
        name: "开发", push: { scope: "reply_only", recipients: [], immediate: false, scheduled: false },
        capabilities: { agent: true, schedule: false, tools: ["read", "write", "edit", "grep"], workspace: "write", behaviorPrompt: "行为提示-唯一标记-ABC" },
      }),
      ...base(root),
    })
    expect([...dev.tools].sort()).toEqual(["edit", "grep", "read", "write"])
    expect(dev.gate.writeRoots).toEqual([dev.cwd])
    expect(dev.policy.tools.write).toBe("allow")
    expect(dev.policy.tools.edit).toBe("allow")
    const reader = bindAccessSessionPolicy({
      grant: grantOf(TEAM_ID, "dev", {
        name: "开发", push: { scope: "reply_only", recipients: [], immediate: false, scheduled: false },
        capabilities: { agent: true, schedule: false, tools: ["read", "write"], workspace: "read", behaviorPrompt: "" },
      }),
      ...base(root),
    })
    expect(reader.tools).toEqual(["read"])
    expect(reader.gate.writeRoots).toEqual([])
    expect(reader.policy.tools.write).toBe("deny")
  })

  it("workspace=none：无个人工作区，读类工具只能触及只读单文件白名单（FAQ）；behaviorPrompt/push/schedule 快照随绑定", () => {
    const root = tmp()
    const b = bindAccessSessionPolicy({
      grant: grantOf(TEAM_ID, "faq-only", {
        name: "答疑", push: { scope: "selected", recipients: [ADMIN_ID], immediate: true, scheduled: true },
        capabilities: { agent: true, schedule: true, tools: ["read", "grep"], workspace: "none", behaviorPrompt: "只答 FAQ" },
      }),
      ...base(root),
    })
    expect(b.workspace).toBeNull()
    expect(b.workspacesRoot).toBeNull()
    expect(b.cwd).toBe(path.join(root, "pi-agent", "guest-sandbox"))
    expect(b.gate.readRoots).toEqual([path.join(root, "data", "FAQ.md")])
    expect(b.gate.writeRoots).toEqual([])
    expect(b.tools).toEqual(["read", "grep"])
    expect(b.access.behaviorPrompt).toBe("只答 FAQ")
    expect(b.access.schedule).toBe(true)
    expect(b.access.push).toEqual({ scope: "selected", recipients: [ADMIN_ID], immediate: true, scheduled: true })
  })

  it("未知工具（bash/task/agent/任意执行类）与未知 workspace 一律拒绝：配置变更不能启用任意执行", () => {
    const root = tmp()
    const b = bindAccessSessionPolicy({
      grant: grantOf(TEAM_ID, "dev", {
        name: "开发", push: { scope: "reply_only", recipients: [], immediate: false, scheduled: false },
        // readRole 校验不可能放行的越权形态：bash/task 进工具表、workspace 未知值
        capabilities: { agent: true, schedule: false, tools: ["read", "bash", "task", "agent", "notool"], workspace: "full", behaviorPrompt: "" },
      }),
      ...base(root),
    })
    expect(b.tools).toEqual(["read"])
    // 未知 workspace 按 none=零工作区处理
    expect(b.workspace).toBeNull()
    expect(b.gate.writeRoots).toEqual([])
    expect(b.policy.tools.bash).toBe("deny")
    expect(b.policy.bash["*"]).toBe("deny")
    expect(b.policy.tools.task).toBe("deny")
  })

  it("工号无法派生安全工作区名时 fail-closed（PiGateError，不建会话）", () => {
    const root = tmp()
    const bad = grantOf("a/b", "dev", {
      name: "开发", push: { scope: "reply_only", recipients: [], immediate: false, scheduled: false },
      capabilities: { agent: true, schedule: false, tools: ["read"], workspace: "read", behaviorPrompt: "" },
    })
    expect(() => bindAccessSessionPolicy({ grant: bad, ...base(root) })).toThrow(PiGateError)
  })

  it("failClosedSessionPolicyBinder：任何 role/requesterId 输入一律 PiGateError 拒绝（旧 role 字符串口径在治理态兜底不可用）", () => {
    const binder = failClosedSessionPolicyBinder()
    for (const o of [
      { role: "admin", requesterId: ADMIN_ID },
      { role: "team", requesterId: TEAM_ID },
      { role: "guest", requesterId: "once" },
      { requesterId: "x" },
    ]) {
      expect(() => binder(o as { role?: unknown; requesterId?: unknown }), JSON.stringify(o)).toThrow(PiGateError)
      expect(() => binder(o as { role?: unknown; requesterId?: unknown })).toThrow(/binding|fail-closed/)
    }
  })
})

describe("PiAgent v1：三重检查 + 授权指纹会话归属 + askOnce 零工具内部路径", () => {
  function mk(root: string, policy: () => AccessPolicy | null, config: Record<string, unknown> = {}) {
    const runtime = new FakePiRuntime()
    const store = new AgentSessionStore(null, () => Date.now() / 1000, null)
    const agentDir = path.join(root, "pi-agent")
    const agent = new PiAgent({
      env: preparePiAgentDir({ agentDir, cwd: root, extensionSourceDir: stubExtension(root) }),
      runtime,
      store,
      gate: new ConcurrencyGate(4),
      bindPolicy: (o) => bindSessionPolicy({ ...o, baseDir: root, agentDir, config, readOnlyFiles: [path.join(root, "data", "FAQ.md")] }),
      accessPolicy: policy,
      bindAccess: defaultAccessSessionBinder({ baseDir: root, agentDir, config, readOnlyFiles: [path.join(root, "data", "FAQ.md")] }),
    })
    return { agent, runtime, store }
  }

  const KEY = "chat|dm_a00000001|public|main"

  it("策略缺失（null=关）：access_policy_missing、不启动 Pi、不建会话", async () => {
    const root = tmp()
    const { agent, runtime } = mk(root, () => null)
    const res = await agent.ask("q", { chatKey: KEY, timeoutSec: 5, requesterId: ADMIN_ID, role: "admin" })
    expect(res.ok).toBe(false)
    expect(res.error).toBe(PI_GATE.ACCESS_POLICY)
    expect(res.accepted).toBe(false)
    expect(runtime.started).toBe(false)
    expect(runtime.created).toHaveLength(0)
  })

  it("未列名/黑名单/角色未开 agent（普通游客只 FAQ）：access_denied，不启动 Pi、不占会话", async () => {
    const root = tmp()
    const holder = { current: readPolicy({ people: { [ADMIN_ID]: "admin", [TEAM_ID]: "guest" } }) }
    const { agent, runtime } = mk(root, () => holder.current)
    // 名单外工号与 guest 角色（agent=false）都不拉起 Pi
    for (const who of [OUTSIDER, TEAM_ID]) {
      const res = await agent.ask("q", { chatKey: `chat|dm_${who}|public|main`, timeoutSec: 5, requesterId: who, role: "admin" })
      expect(res.ok, who).toBe(false)
      expect(res.error, who).toBe(PI_GATE.ACCESS_DENIED)
    }
    // 已授权工号先正常，随后移入黑名单（策略实际修改）→ 同样拒绝
    const ok = await agent.ask("q", { chatKey: "chat|dm_h00914276|public|main", timeoutSec: 5, requesterId: ADMIN_ID })
    expect(ok.ok).toBe(true)
    holder.current = readPolicy({ people: { [ADMIN_ID]: "admin" }, blocked: [ADMIN_ID] })
    const res = await agent.ask("q2", { chatKey: "chat|dm_h00914276|public|main", timeoutSec: 5, requesterId: ADMIN_ID })
    expect(res.ok).toBe(false)
    expect(res.error).toBe(PI_GATE.ACCESS_DENIED)
    expect(runtime.started).toBe(true)
    expect(runtime.created).toHaveLength(1) // 只有已授权那次建了会话
  })

  it("授权用户建会话：绑定来自访问策略（忽略旧 role 参数与 role_policies），meta 沟通 roleId/授权指纹", async () => {
    const root = tmp()
    const devRole = {
      name: "开发",
      push: { scope: "reply_only", recipients: [], immediate: false, scheduled: false },
      capabilities: { agent: true, schedule: false, tools: ["read", "grep", "find", "ls"], workspace: "read", behaviorPrompt: "" },
    }
    const { agent, runtime } = mk(
      root,
      () => readPolicy({ people: { [TEAM_ID]: "dev" }, roles: { dev: devRole } }),
      { role_policies: { admin: { bash: "allow" } }, team_workspace_root: path.join(root, "team-ws") },
    )
    const res = await agent.ask("q", { chatKey: KEY, timeoutSec: 5, requesterId: TEAM_ID, role: "admin" })
    expect(res.ok).toBe(true)
    const created = runtime.created[0]
    // 旧 role 参数与 role_policies.admin.bash 一律不生效：绑定按角色 ID=dev、能力映射、无 bash
    expect(created?.role).toBe("dev")
    const binding = created?.binding as AccessSessionBinding
    expect(binding.roleId).toBe("dev")
    expect([...binding.tools].sort()).toEqual(["find", "grep", "ls", "read"])
    expect(binding.tools).not.toContain("bash")
    expect(binding.cwd).toBe(path.join(root, "team-ws", TEAM_ID))
    expect(binding.gate.writeRoots).toEqual([])
    // meta 沟通政策指纹（入站同伴按指纹处理近轮历史）
    expect(res.meta.roleId).toBe("dev")
    expect(res.meta.grantFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(res.meta.policyVersion).toBe(1)
  })

  it("同一授权（指纹不变）复用会话；generation/能力变化即丢弃重建，不沿用旧上下文/工具", async () => {
    const root = tmp()
    const holder = { current: readPolicy({ people: { [TEAM_ID]: "admin" }, generation: "g1" }) }
    const { agent, runtime, store } = mk(root, () => holder.current)
    await agent.ask("q1", { chatKey: KEY, timeoutSec: 5, requesterId: TEAM_ID })
    const first = store.get(`pi:${KEY}`)
    await agent.ask("q2", { chatKey: KEY, timeoutSec: 5, requesterId: TEAM_ID })
    expect(store.get(`pi:${KEY}`)).toBe(first)
    expect(runtime.created).toHaveLength(1)
    // generation 变化（策略实际修改）→ 新指纹 → 重建
    holder.current = readPolicy({ people: { [TEAM_ID]: "admin" }, generation: "g2" })
    await agent.ask("q3", { chatKey: KEY, timeoutSec: 5, requesterId: TEAM_ID })
    const second = store.get(`pi:${KEY}`)
    expect(second).not.toBe(first)
    expect(runtime.disposed).toContain(first)
    expect(runtime.created).toHaveLength(2)
    // 能力变化（工具收窄）同样换指纹重建
    holder.current = readPolicy({
      people: { [TEAM_ID]: "admin" },
      generation: "g2",
      roles: {
        admin: {
          name: "管理员",
          push: { scope: "reply_only", recipients: [], immediate: false, scheduled: false },
          capabilities: { agent: true, schedule: true, tools: ["read"], workspace: "read", behaviorPrompt: "" },
        },
      },
    })
    await agent.ask("q4", { chatKey: KEY, timeoutSec: 5, requesterId: TEAM_ID })
    expect(store.get(`pi:${KEY}`)).not.toBe(second)
    expect(runtime.disposed).toContain(second)
    const last = runtime.created[runtime.created.length - 1]?.binding as AccessSessionBinding
    expect([...last.tools]).toEqual(["read"])
  })

  it("降权（移出名单→未授权）：拒绝请求并丢弃旧会话（不复用旧 Pi 上下文/工具）", async () => {
    const root = tmp()
    const holder = { current: readPolicy({ people: { [TEAM_ID]: "admin" } }) }
    const { agent, runtime, store } = mk(root, () => holder.current)
    await agent.ask("q1", { chatKey: KEY, timeoutSec: 5, requesterId: TEAM_ID })
    const first = store.get(`pi:${KEY}`)
    expect(first).toBeTruthy()
    holder.current = readPolicy({ people: {} })
    const res = await agent.ask("q2", { chatKey: KEY, timeoutSec: 5, requesterId: TEAM_ID })
    expect(res.ok).toBe(false)
    expect(res.error).toBe(PI_GATE.ACCESS_DENIED)
    expect(runtime.disposed).toContain(first)
    expect(store.get(`pi:${KEY}`)).toBe("")
  })

  it("结果交付前复查：执行期间撤销授权 → 结果不交付（access_revoked）、会话丢弃", async () => {
    const root = tmp()
    const holder = { current: readPolicy({ people: { [TEAM_ID]: "admin" } }) }
    class DeferredPiRuntime extends FakePiRuntime {
      private pending: Array<(r: { accepted: boolean; text?: string; error?: string }) => void> = []
      override async prompt(sessionId: string, text: string, opts: { requesterId: string }) {
        this.prompts.push({ sessionId, text, requesterId: opts.requesterId })
        return await new Promise<{ accepted: boolean; text?: string; error?: string }>((resolve) => { this.pending.push(resolve) })
      }
      get pendingCount(): number { return this.pending.length }
      release(r: { accepted: boolean; text?: string; error?: string }): void {
        for (const p of this.pending.splice(0)) p(r)
      }
    }
    const runtime = new DeferredPiRuntime()
    const store = new AgentSessionStore(null, () => Date.now() / 1000, null)
    const agentDir = path.join(root, "pi-agent")
    const agent = new PiAgent({
      env: preparePiAgentDir({ agentDir, cwd: root, extensionSourceDir: stubExtension(root) }),
      runtime,
      store,
      gate: new ConcurrencyGate(4),
      bindPolicy: (o) => bindSessionPolicy({ ...o, baseDir: root, agentDir }),
      accessPolicy: () => holder.current,
      bindAccess: defaultAccessSessionBinder({ baseDir: root, agentDir }),
    })
    const pending = agent.ask("慢问题", { chatKey: KEY, timeoutSec: 30, requesterId: TEAM_ID })
    for (let i = 0; i < 100 && runtime.pendingCount === 0; i += 1) await new Promise((r) => setTimeout(r, 10))
    expect(runtime.pendingCount).toBe(1)
    holder.current = null // 执行期间策略被移除（关）
    runtime.release({ accepted: true, text: "不应交付的答案" })
    const res = await pending
    expect(res.ok).toBe(false)
    expect(res.error).toBe(PI_GATE.ACCESS_REVOKED)
    expect(res.accepted).toBe(false)
    expect(runtime.disposed).toHaveLength(1)
    expect(store.get(`pi:${KEY}`)).toBe("")
  })

  it("askOnce：平台内部零工具路径（不携带角色、不解析授权），策略全关时仍可用于意图路由", async () => {
    const root = tmp()
    const { agent, runtime } = mk(root, () => null)
    const res = await agent.askOnce("路由", { timeoutSec: 5 })
    expect(res.ok).toBe(true)
    const once = runtime.created[0]
    expect(once?.kind).toBe("once")
    expect(once?.requesterId).toBe("once")
    // askOnce 治理内部零工具**显式**绑定（guest 形态）：binding 必显式携带，不依赖运行时兜底绑定器
    expect(once?.binding).toBeTruthy()
    expect(once?.binding?.tools).toEqual([])
    expect(once?.binding?.workspace ?? null).toBeNull()
    // 用完即弃
    expect(runtime.disposed).toHaveLength(1)
    // 有策略时 askOnce 仍走同一零工具内部路径（不解析任何工号授权）
    const holder = { current: readPolicy({ people: { [TEAM_ID]: "admin" } }) }
    const again = mk(tmp(), () => holder.current)
    const res2 = await again.agent.askOnce("路由2", { timeoutSec: 5 })
    expect(res2.ok).toBe(true)
    expect(again.runtime.created[0]?.binding?.tools).toEqual([])
  })
})

describe("factory 治理模式（accessPolicy 注入即生效）", () => {
  const HTTP_CFG = { smbot_llm_base_url: "http://llm", smbot_llm_model: "m" }
  const policy = (): AccessPolicy | null => readPolicy({ people: { [ADMIN_ID]: "admin" } })

  it("v1 只允许 Pi/none：http/codeagent 一律拒绝（禁止无闸回退备用后端）", () => {
    const root = tmp()
    const http = buildAgent({
      baseDir: root, config: { agent_backend: "http", ...HTTP_CFG }, env: { SMBOT_LLM_API_KEY: "sk-x" },
      store: null, callbackPort: 14081, fetch: (async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" })) as never,
      accessPolicy: policy,
    })
    expect(http).toBeInstanceOf(NullAgent)
    expect((http as NullAgent).reason).toBe("agent_backend_not_allowed")

    const codeagent = buildAgent({
      baseDir: root, config: { agent_backend: "codeagent", codeagent: path.join(root, "codeagent.exe") },
      env: { SMBOT_AGENT_BACKEND: "codeagent" }, store: null, callbackPort: 14081, exists: () => true, runner: async () => "ok",
      accessPolicy: policy,
    })
    expect(codeagent).toBeInstanceOf(NullAgent)
    expect((codeagent as NullAgent).reason).toBe("agent_backend_not_allowed")
  })

  it("v1 auto：即使 http 三件套齐全也一律走 Pi（授权只在 Pi 会话边界内生效）", () => {
    const root = tmp()
    const a = buildAgent({
      baseDir: root,
      config: { ...HTTP_CFG },
      env: { SMBOT_LLM_API_KEY: "sk-x", SMBOT_PI_AGENT_DIR: path.join(root, "pi-agent") },
      store: null, callbackPort: 14081,
      piRuntime: new FakePiRuntime(), piExtensionSourceDir: stubExtension(root),
      accessPolicy: policy,
    })
    expect(a.backend).toBe("pi")
  })

  it("v1 超集与绑定不再受 role_policies.admin.bash / pi_cwd 影响（配置变更不能启用任意执行）", async () => {
    const root = tmp()
    const extra = path.join(root, "legacy-src")
    mkdirSync(extra, { recursive: true })
    const a = buildAgent({
      baseDir: root,
      config: { agent_backend: "pi", role_policies: { admin: { bash: "allow" } }, pi_cwd: extra },
      env: { SMBOT_PI_AGENT_DIR: path.join(root, "pi-agent") },
      store: null, callbackPort: 14081,
      piRuntime: new FakePiRuntime(), piExtensionSourceDir: stubExtension(root),
      accessPolicy: policy,
    })
    expect(a.backend).toBe("pi")
    // 共享超集策略文件：bash 全 deny（v1 治理下无 bash）
    const written = JSON.parse(readFileSync(path.join(root, "pi-agent", "pi-permissions.jsonc"), "utf8")) as { tools: Record<string, string>; bash: Record<string, string> }
    expect(written.tools.bash).toBe("deny")
    expect(written.bash["*"]).toBe("deny")
    // 授权会话绑定：工具来自访问策略角色（无 bash），读根不含 pi_cwd 旧放行
    const res = await a.ask("q", { chatKey: "chat|dm_h00914276|public|main", timeoutSec: 5, requesterId: ADMIN_ID, role: "admin" })
    expect(res.ok).toBe(true)
    const runtime = (a as unknown as { runtime: FakePiRuntime }).runtime
    const binding = runtime.created[0]?.binding as AccessSessionBinding
    expect(binding.roleId).toBe("admin")
    expect(binding.tools).not.toContain("bash")
    expect(binding.gate.readRoots.some((p) => p.startsWith(extra))).toBe(false)
    a.close()
  })

  it("未注入 accessPolicy（兼容分支）：auto+http 三件套仍走 HttpAgent，codeagent 显式回退保持 -p（旧行为不变，不放新权）", () => {
    const root = tmp()
    const http = buildAgent({
      baseDir: root, config: HTTP_CFG, env: { SMBOT_LLM_API_KEY: "sk-x" },
      store: null, callbackPort: 14081,
      fetch: (async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" })) as never,
    })
    expect(http).toBeInstanceOf(HttpAgent)
    const print = buildAgent({
      baseDir: root, config: { codeagent: path.join(root, "codeagent.exe") }, env: { SMBOT_AGENT_BACKEND: "codeagent" },
      store: null, callbackPort: 14081, exists: () => true, runner: async () => "ok",
    })
    expect(print).toBeInstanceOf(PrintAgent)
  })

  /** 读出 buildAgent 内构造的 SdkPiRuntime 兜底 sessionPolicy（私有 opts，仅接线断言用）。 */
  function runtimeBinderOf(client: { backend: string }): ((o: { role?: unknown; requesterId?: unknown }) => SessionPolicyBinding) | undefined {
    const runtime = (client as unknown as { runtime?: unknown }).runtime
    const opts = runtime as { opts?: { sessionPolicy?: (o: { role?: unknown; requesterId?: unknown }) => SessionPolicyBinding } } | undefined
    return opts?.opts?.sessionPolicy
  }

  it("治理态 SDK 兜底绑定器 fail-closed：无显式 binding 的 createSession 用的 sessionPolicy 一律拒绝（旧 role 字符串口径不可达）", () => {
    const root = tmp()
    const a = buildAgent({
      baseDir: root,
      config: { agent_backend: "pi" },
      env: { SMBOT_PI_AGENT_DIR: path.join(root, "pi-agent") },
      store: null, callbackPort: 14081,
      piExtensionSourceDir: stubExtension(root),
      accessPolicy: policy,
    })
    expect(a.backend).toBe("pi")
    const binder = runtimeBinderOf(a)
    expect(typeof binder).toBe("function")
    // 旧 role 字符串口径（admin/team/guest/缺失）在治理态兜底一律 fail-closed
    for (const o of [{ role: "admin", requesterId: ADMIN_ID }, { role: "team", requesterId: TEAM_ID }, { role: "guest", requesterId: "once" }, { requesterId: "x" }]) {
      expect(() => binder!(o), JSON.stringify(o)).toThrow(PiGateError)
      expect(() => binder!(o)).toThrow(/binding|fail-closed/)
    }
  })

  it("非治理（未注入 accessPolicy）SDK 兜底绑定器保留 defaultSessionPolicyBinder 旧口径（历史非治理单测兼容）", () => {
    const root = tmp()
    const a = buildAgent({
      baseDir: root,
      config: { agent_backend: "pi" },
      env: { SMBOT_PI_AGENT_DIR: path.join(root, "pi-agent") },
      store: null, callbackPort: 14081,
      piExtensionSourceDir: stubExtension(root),
    })
    expect(a.backend).toBe("pi")
    const binder = runtimeBinderOf(a)
    expect(typeof binder).toBe("function")
    const guest = binder!({ role: "guest", requesterId: TEAM_ID })
    expect(guest).toBeTruthy()
    expect(guest!.tools).toEqual([])
    const admin = binder!({ role: "admin", requesterId: ADMIN_ID })
    expect(admin!.tools).toContain("read") // 旧口径绑定照常（历史行为不变）
    a.close()
  })
})

const REAL_EXT = path.resolve("node_modules", "pi-permission-system")
const REAL_SDK = path.resolve("node_modules", "@earendil-works", "pi-coding-agent")
const hasReal = existsSync(path.join(REAL_EXT, "package.json")) && existsSync(path.join(REAL_SDK, "package.json"))

describe.skipIf(!hasReal)("真实本地扩展（无需真模型密钥）：钉死扩展 + 授权工具集 + behaviorPrompt", () => {
  const K2 = 1024

  function cfgFor(baseUrl: string, apiKey = "sk-local-test") {
    return {
      providers: [{ id: "local", name: "本地", baseUrl, api: "openai-completions" as const, apiKey, models: [{ id: "m1", contextWindow: 400 * K2, maxInput: 368 * K2, maxOutput: 32 * K2 }] }],
      defaultModel: { provider: "local", model: "m1" },
    }
  }

  /** 本地假模型（无真密钥）：记录系统提示；收到 TOOL::<name>::<args> 发起工具调用；工具结果落 results。 */
  async function recordingModel() {
    const systems: string[] = []
    const results: string[] = []
    const srv = (await import("node:http")).createServer()
    const handler = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
      let body = ""
      req.on("data", (c) => { body += String(c) })
      req.on("end", () => {
        const parsed = (JSON.parse(body || "null") ?? {}) as { messages?: Array<{ role: string; content: unknown }> }
        res.writeHead(200, { "content-type": "text/event-stream" })
        const chunk = (delta: object, finish: string | null) =>
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
        const msgs = parsed.messages ?? []
        const sys = msgs.filter((m) => m.role === "system").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n")
        if (sys) systems.push(sys)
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
            const args = name === "bash" ? { command: argsRaw!.trim() } : { path: argsRaw!.trim() }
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
    return { baseUrl: `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`, systems, results, srv }
  }

  async function setupAccess(root: string, baseUrl: string, behaviorPrompt: string, governed = false) {
    mkdirSync(path.join(root, "data"), { recursive: true })
    const faq = path.join(root, "data", "FAQ.md")
    writeFileSync(faq, "A: FAQ-ACCESS-MARK\n")
    const env = preparePiAgentDir({
      agentDir: path.join(root, "pi-agent"),
      cwd: root,
      extensionSourceDir: REAL_EXT,
      policyText: JSON.stringify(supersetPermissionPolicy({ baseDir: root, readOnlyFiles: [faq] })),
      readOnlyFiles: [faq],
    })
    const holder = readPolicy({
      people: { [TEAM_ID]: "dev" },
      roles: {
        dev: {
          name: "开发",
          push: { scope: "reply_only", recipients: [], immediate: false, scheduled: false },
          capabilities: { agent: true, schedule: false, tools: ["read", "grep", "find", "ls", "glob"], workspace: "read", behaviorPrompt },
        },
      },
    })
    // 治理态：兜底 sessionPolicy = fail-closed（与 factory 治理分支同构，无显式 binding 的 createSession 拒绝）
    const rt = new SdkPiRuntime({ cwd: root, loadModels: () => cfgFor(baseUrl), ...(governed ? { sessionPolicy: failClosedSessionPolicyBinder() } : {}) })
    await rt.start(env)
    const bindingOf = (person: string): AccessSessionBinding => {
      const out = resolveAccessGrant(() => holder, person)
      if (!out.ok) throw new Error("夹具授权失败")
      return bindAccessSessionPolicy({ grant: out.grant, baseDir: root, agentDir: path.join(root, "pi-agent"), readOnlyFiles: [faq] })
    }
    return { rt, env, bindingOf, faq }
  }

  it("钉死扩展强制加载 + 授权工具集逐会话生效（读工具按角色能力，无 write/edit/bash）", async () => {
    const root = tmp()
    const { srv } = await recordingModel()
    const { rt, bindingOf } = await setupAccess(root, `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`, "")
    try {
      expect(rt.loadedExtensions()).toContain("pi-permission-system")
      const sid = await rt.createSession({ convKey: `dev:${TEAM_ID}`, requesterId: TEAM_ID, kind: "chat", binding: bindingOf(TEAM_ID) })
      const tools = rt.activeTools(sid)
      expect([...tools].sort()).toEqual(["find", "glob", "grep", "ls", "read"])
      expect(tools).not.toContain("write")
      expect(tools).not.toContain("edit")
      expect(tools).not.toContain("bash")
    } finally {
      rt.close()
      await new Promise((r) => srv.close(() => r(null)))
    }
  }, 120_000)

  it("behaviorPrompt 逐会话注入系统提示（角色能力 → Pi 会话人设）", async () => {
    const root = tmp()
    const { srv, systems } = await recordingModel()
    const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`
    const { rt, bindingOf } = await setupAccess(root, baseUrl, "行为提示-唯一标记-XYZ：只做开发答疑")
    try {
      const sid = await rt.createSession({ convKey: `dev:${TEAM_ID}`, requesterId: TEAM_ID, kind: "chat", binding: bindingOf(TEAM_ID) })
      const r = await rt.prompt(sid, "你好", { timeoutSec: 60, requesterId: TEAM_ID })
      expect(r.accepted).toBe(true)
      expect(systems.join("\n")).toContain("行为提示-唯一标记-XYZ")
      expect(systems.join("\n")).toContain("服务经理Bot")
    } finally {
      rt.close()
      await new Promise((r) => srv.close(() => r(null)))
    }
  }, 120_000)

  it("治理态兜底绑定器 fail-closed：无显式 binding 的 createSession 拒绝；显式授权绑定与 askOnce 零工具内部绑定照常创建", async () => {
    const root = tmp()
    const { srv } = await recordingModel()
    const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`
    const { rt, bindingOf } = await setupAccess(root, baseUrl, "", true)
    try {
      expect(rt.loadedExtensions()).toContain("pi-permission-system")
      // 1) 无显式 binding（含试图带旧 role 字符串）——兜底绑定器 fail-closed，拒绝创建该次会话
      await expect(rt.createSession({ convKey: "no-binding", requesterId: TEAM_ID, kind: "chat", role: "admin" })).rejects.toThrow(/binding|fail-closed/)
      await expect(rt.createSession({ convKey: "no-binding", requesterId: TEAM_ID, kind: "chat" })).rejects.toThrow(PiGateError)
      // 2) 显式授权绑定（治理态 PiAgent 用户会话路径）照常创建，工具按角色能力
      const sid = await rt.createSession({ convKey: `dev:${TEAM_ID}`, requesterId: TEAM_ID, kind: "chat", binding: bindingOf(TEAM_ID) })
      expect([...rt.activeTools(sid)].sort()).toEqual(["find", "glob", "grep", "ls", "read"])
      // 3) askOnce 治理内部零工具**显式**绑定（guest/once 形态，即 PiAgent.once 路径构造的绑定）照常创建
      const internal = bindSessionPolicy({ role: "guest", requesterId: "once", baseDir: root, agentDir: path.join(root, "pi-agent") })
      const once = await rt.createSession({ convKey: "once:x", requesterId: "once", kind: "once", role: "guest", binding: internal })
      expect(rt.activeTools(once)).toEqual([])
    } finally {
      rt.close()
      await new Promise((r) => srv.close(() => r(null)))
    }
  }, 120_000)

  it("读角色发起写工具调用：工具未注册即失败，工作区无落盘（授权外的能力不可达）", async () => {
    const root = tmp()
    const { srv, results } = await recordingModel()
    const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`
    const { rt, bindingOf } = await setupAccess(root, baseUrl, "")
    try {
      const sid = await rt.createSession({ convKey: `dev:${TEAM_ID}`, requesterId: TEAM_ID, kind: "chat", binding: bindingOf(TEAM_ID) })
      const r = await rt.prompt(sid, "TOOL::write::notes.md", { timeoutSec: 60, requesterId: TEAM_ID })
      expect(r.accepted).toBe(true)
      expect(results.join("\n")).not.toContain("WRITTEN")
      expect(results.join("\n")).toMatch(/unknown|not found|no such|not permitted|denied|error|invalid|无法|失败|工具/i)
      expect(existsSync(path.join(root, "pi-agent", "workspaces", TEAM_ID, "notes.md"))).toBe(false)
    } finally {
      rt.close()
      await new Promise((r) => srv.close(() => r(null)))
    }
  }, 180_000)
})
