/**
 * 角色绑定 v3 工作区（Windows Daemon 电脑）ACP Agent 的策略层验收（acl/access-policy.ts 与 config/loader.ts）。
 *
 * 全部使用临时目录与合成数据：工作区文件写在临时配置目录，不启动任何 agent 进程。
 * 验收口径：
 * - 显式绑定即启用：管理员与自定义角色在「启用 Agent」时可以绑定；游客不能；绑定与能力必须同时开/关；
 * - 绑定唯一性：同一个 Agent 只能绑定一个角色，角色也不能夹带启动参数；
 * - v1 兼容：capabilities.schedule/tools/workspace 与 push.scheduled 读取时兼容校验、归一移除，
 *   正常保存把 canonical 形态落盘（授权代次不变）；既有 agent=true 无 agentId 可读且无授权；
 * - 黑名单优先：被拉黑的人员即使绑定了 ACP 角色也拿不到角色与授权，保存时一并撤销相关引用；
 * - 保存时只对照「新增/变更」的绑定与有效工作区：登记损坏时仍可独立撤权/解绑；
 * - 配置 schema（eabot_config/config.schema.json）对绑定的描述与运行时规则一致。
 *
 * 保存流程的既有口径：首次保存只把人员加入白名单并一律指派游客，角色要在之后的保存里指派。
 * 涉及「某人已持有 ACP 角色」的用例因此都先经过两次保存，与后台的实际操作顺序一致。
 */
import { createRequire } from "node:module"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import {
  accessGrantFingerprint,
  accessRoleFor,
  authorizePush,
  canBindAcp,
  emptyAccessPolicy,
  newAccessRole,
  validateAccessPolicy,
  type AccessPolicy,
  type AccessRole,
} from "../src/acl/access-policy.js"
import { ACP_AGENT_ID } from "../src/agent/acp/registry.js"
import { ACP_WORKSPACE_FILE } from "../src/agent/acp/workspace.js"
import { ConfigLoader, accessPolicyRevision } from "../src/config/loader.js"
import { acpWorkspace, MEMBER_OWNER_ID } from "./fixtures/acp-workspace-fixtures.js"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const REVIEWER = "60001002"
const SECOND = "ew30001003"
const OPERATORS = new Set(["1"])
const BIND_ERROR = "绑定 ACP 助手时必须启用 Agent，且游客角色不能绑定"

/** 满足绑定条件的角色能力。 */
const BINDABLE: AccessRole["capabilities"] = { agent: true, behaviorPrompt: "" }
const PUSH: AccessRole["push"] = { scope: "selected", recipients: [], immediate: true }

function boundRole(agentId: string, overrides: Partial<AccessRole> = {}): AccessRole {
  return { ...newAccessRole("复核"), agentId, capabilities: { ...BINDABLE }, ...overrides }
}

/** v1 遗留形态：开了 Agent 能力但没有绑定（读取可过、无 ACP 授权）。 */
function unboundRole(name = "成员"): AccessRole {
  return { ...newAccessRole(name), capabilities: { ...BINDABLE } }
}

/** 一份带默认绑定角色 reviewer 的合成策略；people 缺省为两人使用该角色。 */
function policy(roles: Record<string, AccessRole> = {}, people: Record<string, string> = { [REVIEWER]: "reviewer", [SECOND]: "reviewer" }): AccessPolicy {
  const base = emptyAccessPolicy()
  return { ...base, roles: { ...base.roles, reviewer: boundRole("reviewer"), ...roles }, people: { ...people } }
}

const temps: string[] = []
let clock = 0
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 临时运行目录：config.json 只放与策略无关的合成键，v3 工作区按参数写入。 */
function setup(registry: "missing" | "invalid" | string[] = ["reviewer", "writer"]): ConfigLoader {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "smbot-acp-policy-"))
  temps.push(baseDir)
  clock = 0
  const loader = new ConfigLoader(baseDir)
  loader.acpRegistry.isAdminOwner = ownerId => ownerId === 1
  mkdirSync(loader.configDir(), { recursive: true })
  writeFileSync(loader.configPath(), JSON.stringify({ admins: ["wx001004"], bot_display_name: "合成机器人" }), "utf8")
  loader.load()
  if (Array.isArray(registry)) putWorkspace(loader, JSON.stringify(acpWorkspace(registry.map((id) => ({ id })))))
  else if (registry === "invalid") putWorkspace(loader, "{broken")
  return loader
}

/** 写 v2 工作区并固定修改时间：同一测试内多次改写时，读取方一定重新解析。 */
function putWorkspace(loader: ConfigLoader, content: string): void {
  const file = path.join(loader.configDir(), ACP_WORKSPACE_FILE)
  clock += 1
  writeFileSync(file, content, "utf8")
  const at = new Date(Date.UTC(2026, 0, 1) + clock * 1000)
  utimesSync(file, at, at)
}

const workspaceFile = (loader: ConfigLoader): Buffer => readFileSync(path.join(loader.configDir(), ACP_WORKSPACE_FILE))
const revision = (loader: ConfigLoader): string => accessPolicyRevision(loader.readFileConfig())
const save = (loader: ConfigLoader, value: unknown) => loader.writeAccessPolicy(value, revision(loader), OPERATORS)
type Saved = Extract<ReturnType<ConfigLoader["writeAccessPolicy"]>, { ok: true }>

/** 断言保存成功并返回已保存的策略；失败时把拒绝原因带进断言信息。 */
function saved(result: ReturnType<ConfigLoader["writeAccessPolicy"]>): Saved {
  if (!result.ok) throw new Error(`保存应当成功，却被拒绝：${result.errors.join("；")}`)
  return result
}

/** 两次保存后得到「两人都持有 ACP 角色」的已保存策略；可选地同时开放收件范围与后台账号绑定。 */
function assigned(loader: ConfigLoader, withRecipients = false): AccessPolicy {
  const first = saved(save(loader, policy()))
  return saved(save(loader, {
    ...first.policy,
    roles: { ...first.policy.roles, reviewer: boundRole("reviewer", withRecipients ? { push: { ...PUSH, recipients: [REVIEWER] } } : {}) },
    people: { [REVIEWER]: "reviewer", [SECOND]: "reviewer" },
    adminBindings: withRecipients ? { "1": REVIEWER } : {},
  })).policy
}

describe("绑定条件 canBindAcp", () => {
  it("启用 Agent 的自定义角色可以绑定：定时/工具/工作区条件已随瘦模型一并移除", () => {
    expect(canBindAcp("reviewer", BINDABLE)).toBe(true)
    expect(canBindAcp("reviewer", { ...BINDABLE, behaviorPrompt: "回答保持简洁" })).toBe(true)
    expect(canBindAcp("reviewer", { ...BINDABLE, agent: false })).toBe(false)
  })

  it("内置管理员可以绑定；游客不能", () => {
    expect(canBindAcp("admin", BINDABLE)).toBe(true)
    expect(canBindAcp("guest", BINDABLE)).toBe(false)
  })

  it("行为提示与主动推送不参与绑定条件", () => {
    const role = boundRole("reviewer", { capabilities: { ...BINDABLE, behaviorPrompt: "回答保持简洁" }, push: PUSH })
    expect(canBindAcp("reviewer", role.capabilities)).toBe(true)
    expect(validateAccessPolicy(policy({ reviewer: role })).errors).toEqual([])
  })
})

describe("策略校验：角色的 Agent 绑定", () => {
  it("合法绑定通过校验，agentId 原样保留；未绑定的角色不带 agentId 字段", () => {
    const { policy: saved, errors } = validateAccessPolicy(policy({ reviewer: boundRole("reviewer"), plain: newAccessRole("普通") }))
    expect(errors).toEqual([])
    expect(saved?.roles.reviewer?.agentId).toBe("reviewer")
    expect(Object.hasOwn(saved!.roles.plain!, "agentId")).toBe(false)
  })

  it("agentId 必须是单个字符串并符合工作区的 ID 语法", () => {
    for (const agentId of ["Reviewer", "1reviewer", "reviewer bot", "a".repeat(49), "", null, ["reviewer", "writer"], 7]) {
      const result = validateAccessPolicy(policy({ reviewer: boundRole(agentId as string) }))
      expect(result.policy, `agentId=${JSON.stringify(agentId)}`).toBeNull()
      expect(result.errors, `agentId=${JSON.stringify(agentId)}`).toContain("角色 reviewer 配置或能力无效")
    }
    expect(validateAccessPolicy(policy({ reviewer: boundRole("a".repeat(48)) })).errors).toEqual([])
  })

  it("内置管理员在启用 Agent 后同样可以绑定", () => {
    const admin = { ...boundRole("writer"), name: "管理员" }
    const { policy: saved, errors } = validateAccessPolicy(policy({ admin }))
    expect(errors).toEqual([])
    expect(saved?.roles.admin?.agentId).toBe("writer")
    expect(saved?.roles.reviewer?.agentId).toBe("reviewer")
  })

  it("游客不能绑定；能力不满足（未启用 Agent）时拒绝并指出角色", () => {
    const guest = validateAccessPolicy(policy({ guest: { ...newAccessRole("游客"), agentId: "reviewer" } }))
    expect(guest.policy).toBeNull()
    expect(guest.errors).toContain(`角色 guest ${BIND_ERROR}`)
    // 开了 Agent 的游客直接按角色能力无效处理（游客必须零能力）。
    const capable = validateAccessPolicy(policy({ guest: { ...newAccessRole("游客"), agentId: "reviewer", capabilities: { ...BINDABLE } } }))
    expect(capable.policy).toBeNull()
    expect(capable.errors).toContain("角色 guest 配置或能力无效")

    const disabled = validateAccessPolicy(policy({ reviewer: boundRole("reviewer", { capabilities: { agent: false, behaviorPrompt: "" } }) }))
    expect(disabled.policy).toBeNull()
    expect(disabled.errors).toEqual([`角色 reviewer ${BIND_ERROR}`])
  })

  it("同一个 Agent 只能绑定一个角色：后出现的角色报错，整份策略无效", () => {
    const result = validateAccessPolicy(policy({ duty: { ...boundRole("reviewer"), name: "值班" } }))
    expect(result.policy).toBeNull()
    expect(result.errors).toEqual(["ACP Agent reviewer 已由角色 reviewer 绑定，不能同时绑定角色 duty"])
  })

  it("不同的 Agent 可以分别绑定不同的角色", () => {
    const { policy: saved, errors } = validateAccessPolicy(policy({ duty: { ...boundRole("writer"), name: "值班" } }))
    expect(errors).toEqual([])
    expect(saved?.roles.reviewer?.agentId).toBe("reviewer")
    expect(saved?.roles.duty?.agentId).toBe("writer")
  })

  it("角色不能夹带启动参数：出现未约定的字段即整体无效", () => {
    for (const field of ["command", "args", "cwd", "env", "shell", "timeoutSec"]) {
      const role: Record<string, unknown> = { ...boundRole("reviewer"), [field]: "synthetic" }
      const result = validateAccessPolicy(policy({ reviewer: role as unknown as AccessRole }))
      expect(result.policy, field).toBeNull()
      expect(result.errors, field).toContain("角色 reviewer 配置或能力无效")
    }
  })

  it("授权指纹随绑定变化：改绑或解除绑定都会让原有授权失效", () => {
    const bound = validateAccessPolicy(policy()).policy!
    const rebound = validateAccessPolicy(policy({ reviewer: boundRole("writer") })).policy!
    const unbound = validateAccessPolicy(policy({ reviewer: unboundRole("复核") })).policy!
    const fingerprints = [bound, rebound, unbound].map((item) => accessGrantFingerprint(item, REVIEWER))
    expect(new Set(fingerprints).size).toBe(3)
    // v1 遗留形态：解绑后角色仍是 agent=true，可读；只是没有绑定，运行时按 acp_agent_unbound 拒绝。
    expect(accessRoleFor(unbound, REVIEWER)?.role.capabilities.agent).toBe(true)
    expect(accessRoleFor(unbound, REVIEWER)?.role.agentId).toBeUndefined()
  })

  it("直接改配置文件造成不合规的绑定时，整份策略按无效处理，而不是只忽略出问题的角色", () => {
    const loader = setup()
    const config = JSON.parse(readFileSync(loader.configPath(), "utf8")) as Record<string, unknown>
    config.access_policy = policy({ duty: { ...boundRole("reviewer"), name: "值班" } })
    writeFileSync(loader.configPath(), JSON.stringify(config), "utf8")
    loader.load()
    expect(loader.accessPolicy()).toBeNull()

    config.access_policy = policy()
    writeFileSync(loader.configPath(), JSON.stringify(config), "utf8")
    loader.load()
    expect(loader.accessPolicy()?.roles.reviewer?.agentId).toBe("reviewer")
  })
})

describe("v1 旧字段的兼容与归一", () => {
  /** 带 v1 旧字段的角色原始片段。 */
  function legacyRole(agentId?: string): Record<string, unknown> {
    return {
      name: "复核",
      ...(agentId ? { agentId } : {}),
      push: { scope: "reply_only", recipients: [], immediate: false, scheduled: true },
      capabilities: { agent: true, schedule: true, tools: ["read", "grep"], workspace: "read", behaviorPrompt: "" },
    }
  }

  it("capabilities.schedule/tools/workspace 与 push.scheduled 读取时兼容校验并归一移除", () => {
    const value = policy()
    ;(value.roles.reviewer as unknown as Record<string, unknown>) = legacyRole("reviewer")
    const { policy: saved, errors } = validateAccessPolicy(value)
    expect(errors).toEqual([])
    const role = saved?.roles.reviewer!
    expect(role).toEqual({ name: "复核", agentId: "reviewer", push: { scope: "reply_only", recipients: [], immediate: false }, capabilities: { agent: true, behaviorPrompt: "" } })
    expect(Object.hasOwn(role.push, "scheduled")).toBe(false)
    expect(Object.hasOwn(role.capabilities, "schedule")).toBe(false)
    expect(Object.hasOwn(role.capabilities, "tools")).toBe(false)
    expect(Object.hasOwn(role.capabilities, "workspace")).toBe(false)
  })

  it("旧字段的类型或取值不合法时仍按无效处理（兼容不等于放松校验）", () => {
    for (const patch of [
      { capabilities: { agent: true, behaviorPrompt: "", schedule: "yes" } },
      { capabilities: { agent: true, behaviorPrompt: "", tools: ["rm"] } },
      { capabilities: { agent: true, behaviorPrompt: "", tools: "read" } },
      { capabilities: { agent: true, behaviorPrompt: "", workspace: "w" } },
      { push: { scope: "reply_only", recipients: [], immediate: false, scheduled: "yes" } },
      // v1 跨字段约束：非可写工作区不能带写类工具。
      { capabilities: { agent: true, behaviorPrompt: "", tools: ["write"], workspace: "read" } },
    ]) {
      const value = policy()
      Object.assign(value.roles.reviewer as unknown as Record<string, unknown>, patch)
      const result = validateAccessPolicy(value)
      expect(result.policy, JSON.stringify(patch)).toBeNull()
      expect(result.errors, JSON.stringify(patch)).toContain("角色 reviewer 配置或能力无效")
    }
  })

  it("游客不允许借旧字段留下任何能力", () => {
    const value = policy()
    ;(value.roles.guest as unknown as Record<string, unknown>) = {
      name: "游客",
      push: { scope: "reply_only", recipients: [], immediate: false },
      capabilities: { agent: false, behaviorPrompt: "", schedule: true, tools: [], workspace: "none" },
    }
    expect(validateAccessPolicy(value).policy).toBeNull()
  })

  it("既有 agent=true 无 agentId 的角色可读（无绑定即无授权），保存时同样归一", () => {
    const value = policy({ reviewer: unboundRole("复核") as AccessRole })
    const raw = { ...value, roles: { ...value.roles, reviewer: legacyRole() } }
    const normalized = validateAccessPolicy(raw)
    expect(normalized.errors).toEqual([])
    expect(normalized.policy?.roles.reviewer?.capabilities.agent).toBe(true)
    expect(normalized.policy?.roles.reviewer?.agentId).toBeUndefined()

    const loader = setup()
    const stored = JSON.parse(readFileSync(loader.configPath(), "utf8")) as Record<string, unknown>
    stored.access_policy = { ...raw, generation: "legacy-keep" }
    writeFileSync(loader.configPath(), JSON.stringify(stored), "utf8")
    loader.load()
    expect(loader.accessPolicy()?.roles.reviewer?.capabilities.agent).toBe(true)
    // 正常保存落下 canonical 清理：旧字段消失，授权代次沿用，指纹不变。
    const before = accessGrantFingerprint(loader.accessPolicy(), REVIEWER)
    const result = saved(save(loader, loader.accessPolicy()))
    expect(result.policy.roles.reviewer).toEqual({ name: "复核", push: { scope: "reply_only", recipients: [], immediate: false }, capabilities: { agent: true, behaviorPrompt: "" } })
    expect(result.policy.generation).toBe("legacy-keep")
    expect(accessGrantFingerprint(loader.accessPolicy(), REVIEWER)).toBe(before)
    const onDisk = JSON.parse(readFileSync(loader.configPath(), "utf8")) as { access_policy: { roles: Record<string, Record<string, unknown>> } }
    expect(onDisk.access_policy.roles.reviewer).toEqual({ name: "复核", push: { scope: "reply_only", recipients: [], immediate: false }, capabilities: { agent: true, behaviorPrompt: "" } })
    // 再保存一次：内容与形态都没变，不再写盘，代次稳定。
    const settled = JSON.stringify(onDisk)
    const again = saved(save(loader, loader.accessPolicy()))
    expect(again.policy.generation).toBe("legacy-keep")
    expect(JSON.parse(readFileSync(loader.configPath(), "utf8"))).toEqual(JSON.parse(settled))
  })
})

describe("黑名单优先于 ACP 角色绑定", () => {
  it("被拉黑的人员不再持有 ACP 角色的指派：校验不报错，角色本身与其他在册人员不受影响", () => {
    const value = policy()
    value.blocked.push(REVIEWER)
    const { policy: saved, errors } = validateAccessPolicy(value)
    expect(errors).toEqual([])
    expect(saved?.people).toEqual({ [SECOND]: "reviewer" })
    expect(saved?.roles.reviewer?.agentId).toBe("reviewer")
    expect(accessRoleFor(saved, SECOND)?.role.agentId).toBe("reviewer")
  })

  it("被拉黑的人员拿不到角色与授权指纹，也不能继续作为主动推送的收件人", () => {
    const value = policy({ reviewer: boundRole("reviewer", { push: { ...PUSH, recipients: [REVIEWER] } }) })
    value.blocked.push(REVIEWER)
    // 提交的内容里还留着这个收件人：被拉黑的人不在生效白名单内，不能作为收件人保存。
    expect(validateAccessPolicy(value).errors).toEqual([`角色 reviewer 的收件人 ${REVIEWER} 不在已生效的人员白名单`])

    value.roles.reviewer!.push.recipients = []
    const saved = validateAccessPolicy(value).policy
    expect(saved?.roles.reviewer?.push.recipients).toEqual([])
    expect(accessRoleFor(saved, REVIEWER)).toBeNull()
    expect(accessGrantFingerprint(saved, REVIEWER)).toBeNull()
    expect(authorizePush(saved, SECOND, "immediate", REVIEWER)).toEqual({ ok: false, reason: "recipient_not_allowed" })
    expect(accessGrantFingerprint(saved, SECOND)).toEqual(expect.stringMatching(/^[0-9a-f]{64}$/))
  })

  it("拉黑按归一后的工号匹配：大小写与首尾空白不影响结果", () => {
    const value = policy({}, { [REVIEWER.toUpperCase()]: "reviewer" })
    value.blocked.push(` ${REVIEWER.toLowerCase()} `)
    const saved = validateAccessPolicy(value).policy
    expect(saved?.people).toEqual({})
    expect(accessRoleFor(saved, REVIEWER)).toBeNull()
  })

  it("保存时拉黑：指派、收件人与后台账号绑定一并撤销，角色绑定保留", () => {
    const loader = setup()
    const before = assigned(loader, true)
    const original = accessGrantFingerprint(before, REVIEWER)
    expect(accessRoleFor(before, REVIEWER)?.role.agentId).toBe("reviewer")
    expect(before.adminBindings).toEqual({ "1": REVIEWER })

    const result = saved(save(loader, { ...before, blocked: [REVIEWER] }))
    const after = result.policy
    expect(after.people).toEqual({ [SECOND]: "reviewer" })
    expect(after.roles.reviewer?.agentId).toBe("reviewer")
    expect(after.roles.reviewer?.push.recipients).toEqual([])
    expect(after.adminBindings).toEqual({})
    expect(accessRoleFor(after, REVIEWER)).toBeNull()
    expect(accessGrantFingerprint(after, REVIEWER)).toBeNull()
    expect(accessRoleFor(after, SECOND)?.role.agentId).toBe("reviewer")
    expect(original).toEqual(expect.stringMatching(/^[0-9a-f]{64}$/))
  })

  it("解黑后重新加白只回到游客，不会恢复原来的 ACP 角色、收件范围与后台账号绑定", () => {
    const loader = setup()
    const before = assigned(loader, true)
    const original = accessGrantFingerprint(before, REVIEWER)
    const blocked = saved(save(loader, { ...before, blocked: [REVIEWER] }))

    // 把拉黑前的收件人与后台绑定原样提交回来：被拒绝，解黑不能顺带恢复旧授权。
    const revived = save(loader, { ...before, blocked: [], people: { [REVIEWER]: "reviewer", [SECOND]: "reviewer" } })
    expect(revived).toMatchObject({ ok: false, errors: expect.arrayContaining([`角色 reviewer 的收件人 ${REVIEWER} 不在已生效的人员白名单`]) })

    const restored = saved(save(loader, { ...blocked.policy, blocked: [], people: { [REVIEWER]: "reviewer", [SECOND]: "reviewer" } }))
    expect(restored.policy.people[REVIEWER]).toBe("guest")
    expect(accessRoleFor(restored.policy, REVIEWER)?.role.agentId).toBeUndefined()
    expect(accessRoleFor(restored.policy, REVIEWER)?.role.capabilities.agent).toBe(false)
    expect(accessGrantFingerprint(restored.policy, REVIEWER)).not.toBe(original)
  })

  it("工作区损坏不影响拉黑判断：拉黑的人员始终拿不到授权", () => {
    const loader = setup("invalid")
    const stored = JSON.parse(readFileSync(loader.configPath(), "utf8")) as Record<string, unknown>
    writeFileSync(loader.configPath(), JSON.stringify({ ...stored, access_policy: policy() }), "utf8")
    loader.load()
    const current = loader.accessPolicy()!
    expect(accessRoleFor(current, REVIEWER)?.role.agentId).toBe("reviewer")
    const blocked = validateAccessPolicy({ ...current, blocked: [REVIEWER] }, current).policy
    expect(accessRoleFor(blocked, REVIEWER)).toBeNull()
  })
})

describe("保存策略时对照工作区（仅新增/变更绑定）", () => {
  it("绑定未登记的 Agent：拒绝保存，错误指明角色与 Agent，config.json 保持原样", () => {
    const loader = setup()
    const original = readFileSync(loader.configPath(), "utf8")
    const result = save(loader, policy({ reviewer: boundRole("ghost") }))
    expect(result).toEqual({ ok: false, status: 400, errors: ["角色 reviewer 绑定了未登记的 ACP Agent ghost"] })
    expect(readFileSync(loader.configPath(), "utf8")).toBe(original)
    expect(loader.accessPolicy()).toBeNull()
  })

  it("工作区文件无法解析：新增绑定的保存被拒绝并说明无法校验", () => {
    const loader = setup("invalid")
    const result = save(loader, policy())
    expect(result).toEqual({ ok: false, status: 400, errors: ["ACP 登记配置无效，无法校验角色 reviewer 的绑定"] })
    expect(readFileSync(loader.configPath(), "utf8")).not.toContain("access_policy")
  })

  it("工作区文件不存在：按未登记处理", () => {
    const loader = setup("missing")
    expect(save(loader, policy())).toEqual({ ok: false, status: 400, errors: ["角色 reviewer 绑定了未登记的 ACP Agent reviewer"] })
  })

  it("已登记：保存成功，绑定落盘，重新加载后仍能读到", () => {
    const loader = setup()
    const result = saved(save(loader, policy()))
    expect(result.policy.roles.reviewer?.agentId).toBe("reviewer")
    expect(result.revision).toBe(revision(loader))

    const stored = JSON.parse(readFileSync(loader.configPath(), "utf8")) as { access_policy: { roles: Record<string, { agentId?: string }> } }
    expect(stored.access_policy.roles.reviewer?.agentId).toBe("reviewer")
    const reloaded = new ConfigLoader(loader.baseDir)
    reloaded.load()
    expect(reloaded.accessPolicy()?.roles.reviewer?.agentId).toBe("reviewer")
  })

  it("内容未变的重复保存沿用原授权代次；改绑后换新代次并改变授权指纹", () => {
    const loader = setup()
    const before = assigned(loader)
    const again = saved(save(loader, before))
    expect(again.policy.generation).toBe(before.generation)
    expect(again.revision).toBe(revision(loader))

    const rebound = saved(save(loader, { ...before, roles: { ...before.roles, reviewer: boundRole("writer") } }))
    expect(rebound.policy.generation).not.toBe(before.generation)
    expect(rebound.policy.roles.reviewer?.agentId).toBe("writer")
    expect(accessGrantFingerprint(rebound.policy, REVIEWER)).not.toBe(accessGrantFingerprint(before, REVIEWER))
    // 两个 Agent 各绑定一个角色时不会互相挤占。
    const both = saved(save(loader, { ...rebound.policy, roles: { ...rebound.policy.roles, duty: { ...boundRole("reviewer"), name: "值班" } } }))
    expect(Object.values(both.policy.roles).filter((role) => role.agentId === "reviewer").map((role) => role.name)).toEqual(["值班"])
  })

  it("保存策略只改 access_policy：config.json 的其他键与工作区文件保持原样", () => {
    const loader = setup()
    const registryBefore = workspaceFile(loader)
    expect(save(loader, policy()).ok).toBe(true)
    const stored = JSON.parse(readFileSync(loader.configPath(), "utf8")) as Record<string, unknown>
    expect(stored.admins).toEqual(["wx001004"])
    expect(stored.bot_display_name).toBe("合成机器人")
    expect(Object.keys(stored).sort()).toEqual(["access_policy", "admins", "bot_display_name"])
    expect(workspaceFile(loader).equals(registryBefore)).toBe(true)
  })

  it("工作区变为不可用后：既有绑定原样保存成功（canonical 维持），新增或改绑被拒绝并说明原因", () => {
    const loader = setup()
    const before = assigned(loader)
    putWorkspace(loader, "{broken")

    expect(loader.acpRegistry.catalog().status).toBe("invalid")
    expect(loader.accessPolicy()?.roles.reviewer?.agentId).toBe("reviewer")
    const unchanged = saved(save(loader, before))
    expect(unchanged.policy.generation).toBe(before.generation)

    const rebound = save(loader, { ...before, roles: { ...before.roles, reviewer: boundRole("writer") } })
    expect(rebound).toEqual({ ok: false, status: 400, errors: ["ACP 登记配置无效，无法校验角色 reviewer 的绑定"] })
    const added = save(loader, { ...before, roles: { ...before.roles, duty: { ...boundRole("writer"), name: "值班" } } })
    expect(added).toEqual({ ok: false, status: 400, errors: ["ACP 登记配置无效，无法校验角色 duty 的绑定"] })
  })

  it("工作区损坏时可独立解绑（含禁用 Agent）：修复后的策略不依赖工作区", () => {
    const loader = setup()
    const before = assigned(loader)
    putWorkspace(loader, "{broken")

    const unbound: AccessPolicy = { ...before, roles: { ...before.roles, reviewer: newAccessRole("复核") } }
    const repaired = saved(save(loader, unbound))
    expect(Object.hasOwn(repaired.policy.roles.reviewer!, "agentId")).toBe(false)
    expect(loader.accessPolicy()?.roles.reviewer?.capabilities.agent).toBe(false)
  })

  it("工作区恢复后，可以重新绑定同一个 Agent 或换绑", () => {
    const loader = setup()
    const before = assigned(loader)
    putWorkspace(loader, "{broken")
    expect(save(loader, { ...before, roles: { ...before.roles, reviewer: boundRole("writer") } }).ok).toBe(false)

    putWorkspace(loader, JSON.stringify(acpWorkspace([{ id: "reviewer" }, { id: "writer" }])))
    expect(saved(save(loader, before)).policy.roles.reviewer?.agentId).toBe("reviewer")
  })
  it("成员名下的个人助手不能绑定共享角色，config.json 保持原样", () => {
    const loader = setup()
    putWorkspace(loader, JSON.stringify(acpWorkspace([
      { id: "reviewer", ownerId: MEMBER_OWNER_ID }, { id: "writer" },
    ])))
    const original = readFileSync(loader.configPath(), "utf8")
    expect(save(loader, policy())).toEqual({
      ok: false, status: 400,
      errors: ["角色 reviewer 不能绑定个人助手（仅管理员名下的助手可用于共享角色）"],
    })
    expect(readFileSync(loader.configPath(), "utf8")).toBe(original)
  })
})

describe("配置 schema 对绑定的描述", () => {
  const schema = JSON.parse(readFileSync(path.join(REPO_ROOT, "eabot_config", "config.schema.json"), "utf8")) as {
    properties: Record<string, { properties?: Record<string, Record<string, unknown>> }>
  }
  const accessPolicySchema = schema.properties.access_policy!
  const roleSchema = (accessPolicySchema.properties!.roles!.additionalProperties ?? {}) as {
    required?: string[]
    properties?: Record<string, { required?: string[]; properties?: Record<string, unknown>; additionalProperties?: boolean }>
    additionalProperties?: boolean
  }
  // 用本机已有的 JSON Schema 校验器（Fastify 依赖的 ajv）编译 schema；这里只声明用到的部分。
  const Validator = createRequire(import.meta.url)("ajv") as new (options: { strict: boolean }) => { compile(schema: unknown): (data: unknown) => boolean }
  const validate = new Validator({ strict: false }).compile(accessPolicySchema)

  it("schema 的 agentId 语法与运行时的 Agent ID 规则一致", () => {
    expect(roleSchema.properties?.agentId).toMatchObject({ type: "string", pattern: ACP_AGENT_ID.source })
  })

  it("角色只允许 name、agentId、push、capabilities 四个字段，不接受启动参数", () => {
    expect(Object.keys(roleSchema.properties ?? {}).sort()).toEqual(["agentId", "capabilities", "name", "push"])
    expect(roleSchema.additionalProperties).toBe(false)
    expect(validate(policy())).toBe(true)
    for (const field of ["command", "args", "cwd", "env"]) {
      expect(validate(policy({ reviewer: { ...boundRole("reviewer"), [field]: "synthetic" } as unknown as AccessRole })), field).toBe(false)
    }
    expect(validate(policy({ reviewer: boundRole("Bad-ID") }))).toBe(false)
    // 运行时规则与 schema 一致：同样的一份内容同样被拒。
    expect(validateAccessPolicy(policy({ reviewer: boundRole("Bad-ID") })).policy).toBeNull()
  })

  it("push 与 capabilities 是瘦模型：只保留即时推送与 Agent 能力", () => {
    const push = roleSchema.properties?.push ?? {}
    const capabilities = roleSchema.properties?.capabilities ?? {}
    expect(Object.keys(push.properties ?? {}).sort()).toEqual(["immediate", "recipients", "scope"])
    expect((push.required ?? []).sort()).toEqual(["immediate", "recipients", "scope"])
    expect(Object.keys(capabilities.properties ?? {}).sort()).toEqual(["agent", "behaviorPrompt"])
    expect((capabilities.required ?? []).sort()).toEqual(["agent", "behaviorPrompt"])
    // v1 旧字段在 canonical 配置里没有位置；运行时读取时兼容归一，保存时清理落盘。
    const legacy = policy({ reviewer: boundRole("reviewer") }) as unknown as { roles: Record<string, { push: Record<string, unknown>; capabilities: Record<string, unknown> }> }
    legacy.roles.reviewer!.push.scheduled = true
    expect(validate(legacy)).toBe(false)
    legacy.roles.reviewer!.push = { scope: "reply_only", recipients: [], immediate: false }
    legacy.roles.reviewer!.capabilities.schedule = false
    expect(validate(legacy)).toBe(false)
  })

  it("工作区不是 config.json 的键：schema 没有任何 ACP 登记相关的顶层配置项", () => {
    expect(Object.keys(schema.properties).some((key) => /acp/i.test(key))).toBe(false)
    expect(Object.keys(schema.properties)).toContain("access_policy")
  })
})
