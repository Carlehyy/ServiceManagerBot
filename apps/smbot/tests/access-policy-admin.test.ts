import Fastify, { type FastifyInstance } from "fastify"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { accessGrantFingerprint, authorizePush, emptyAccessPolicy, newAccessRole, type AccessPolicy } from "../src/acl/access-policy.js"
import { AuthService, SESSION_COOKIE, USERS_FILE } from "../src/admin/auth.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { Messenger, OutboxTransport } from "../src/chat/sender.js"
import { atomicWriteJson, ConfigLoader } from "../src/config/loader.js"
import { resolvePorts } from "../src/config/ports.js"
import type { ActionFrame } from "../src/gateway/protocol.js"
import { runtimeDataPath } from "../src/paths.js"
import { normalizeGroupId, normalizePersonId } from "../src/validators.js"

const ACTOR = "a00001001"
const TARGET = "60001002"
const OTHER = "ew30001003"
const LEGACY_ONLY = "wx001004"
const GROUP = "900010005"
const BEARER = { authorization: "Bearer synthetic-management-token" }

interface PolicyView {
  policy: AccessPolicy
  candidates: string[]
  revision: string
  configured: boolean
  invalid: boolean
  requestingUserId?: number
  migration: { people: Array<{ id: string; sources: string[] }>; tasks: Array<{ id: string; reason: string }> }
}

class TestOutbox extends OutboxTransport {
  afterFrame?: () => void

  override async send(frame: ActionFrame): Promise<boolean> {
    const sent = await super.send(frame)
    this.afterFrame?.()
    return sent
  }
}

function configuredPolicy(): AccessPolicy {
  const policy = emptyAccessPolicy()
  policy.people = { [ACTOR]: "admin", [TARGET]: "guest", [OTHER]: "guest" }
  policy.roles.admin!.push = { scope: "selected", recipients: [TARGET], immediate: true, scheduled: false }
  policy.adminBindings = { "1": ACTOR }
  return policy
}

const fixtures: Array<{ baseDir: string; apps: FastifyInstance[] }> = []
afterEach(async () => {
  for (const { baseDir, apps } of fixtures.splice(0)) {
    await Promise.all(apps.map((app) => app.close()))
    rmSync(baseDir, { recursive: true, force: true })
  }
})

async function setup(policy?: AccessPolicy, withSecondOperator = false) {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-policy-admin-"))
  const fixture = { baseDir, apps: [] as FastifyInstance[] }
  fixtures.push(fixture)
  const loader = new ConfigLoader(baseDir)
  atomicWriteJson(loader.configPath(), {
    admins: [LEGACY_ONLY],
    dm_whitelist: [LEGACY_ONLY],
    group_whitelist: [GROUP],
    ...(policy ? { access_policy: policy } : {}),
  })
  loader.load()
  const env = { SMBOT_ADMIN_PASSWORD: "synthetic-password-for-local-test", SMBOT_DATA_MODE: "isolated" }
  const auth = new AuthService({ dir: loader.configDir(), env })
  if (withSecondOperator) {
    const [first] = auth.listUsers()
    atomicWriteJson(path.join(loader.configDir(), USERS_FILE), {
      users: [first!, { ...first!, id: 2, username: "qa-second" }],
    })
  }
  const cookie = (id: number) => ({ cookie: `${SESSION_COOKIE}=${auth.createSession(id).token}` })
  const operator = cookie(1)
  const outbox = new TestOutbox()
  const accessPolicy = () => loader.accessPolicy()
  const messenger = new Messenger(outbox, { accessPolicy, chunkGapMs: 0, chunkChars: 50 })
  async function adminApp() {
    const app = Fastify()
    fixture.apps.push(app)
    await registerAdminRoutes(app, {
      baseDir, loader, auth, env, token: "synthetic-management-token", ports: resolvePorts(env), accessPolicy,
      hostDiagnostics: false,
      pushDispatch: (text, recipient, actor, recheck) => messenger.push(text, recipient, actor, "immediate", recheck),
    })
    return app
  }
  const app = await adminApp()
  const read = async (target = app, headers = operator): Promise<PolicyView> => {
    const res = await target.inject({ method: "GET", url: "/api/admin/access-policy", headers })
    expect(res.statusCode).toBe(200)
    return res.json<PolicyView>()
  }
  const save = (view: PolicyView, target = app, headers = operator) => target.inject({
    method: "PUT", url: "/api/admin/access-policy", headers, payload: { policy: view.policy, revision: view.revision },
  })
  const dispatch = (recipient: string, text = "synthetic dispatch", headers: Record<string, string> = operator) => app.inject({
    method: "POST", url: "/api/admin/dispatch", headers, payload: { recipient, text, confirm: true },
  })
  return { app, adminApp, baseDir, cookie, loader, messenger, outbox, read, save, dispatch }
}

describe("新版人员、角色和后台派发", () => {
  it("四种工号均可归一；账号包装、名称、群号和数字类型不作为人员工号", () => {
    for (const id of [ACTOR, TARGET, OTHER, LEGACY_ONLY]) expect(normalizePersonId(` ${id.toUpperCase()} `)).toBe(id)
    for (const invalid of [`sip:${ACTOR}`, `${ACTOR}@invalid`, GROUP, Number(TARGET), "显示名"]) expect(normalizePersonId(invalid)).toBeNull()
    expect(normalizeGroupId(TARGET)).toBeNull()
    expect(normalizeGroupId(GROUP)).toBe(GROUP)
  })

  it("初次保存只显式加入人员且默认游客；旧名单与未核实任务只进入预览", async () => {
    const f = await setup()
    atomicWriteJson(runtimeDataPath(f.baseDir, "tasks_user", "isolated"), {
      tasks: [{ id: "legacy-task", cron: "0 9 * * *", action: "agent", instruction: "fixture task", created_by: ACTOR, creator_role: "admin" }],
    })
    const view = await f.read()
    expect(view.configured).toBe(false)
    expect(view.candidates).toEqual([])
    expect(view.migration.people).toContainEqual({ id: LEGACY_ONLY, sources: ["admins", "dm_whitelist"], suggestedRole: "admin" })
    expect(view.migration.tasks).toEqual([expect.objectContaining({ id: "legacy-task" })])
    expect(f.loader.accessPolicy()).toBeNull()
    view.policy.people[ACTOR.toUpperCase()] = "admin"
    view.policy.roles.admin!.push = { scope: "selected", recipients: [ACTOR], immediate: true, scheduled: true }
    expect((await f.save(view)).statusCode).toBe(400)
    view.policy.roles.admin!.push.recipients = []
    expect((await f.save(view)).statusCode).toBe(200)
    const next = await f.read()
    expect(next.policy.people).toEqual({ [ACTOR]: "guest" })
    expect(next.candidates).toEqual([ACTOR])
    expect(next.policy.people).not.toHaveProperty(LEGACY_ONLY)
    expect(authorizePush(next.policy, ACTOR, "immediate", ACTOR).ok).toBe(false)
  })

  it("只允许从已保存的有效人员选择收件人；新策略不能经旧接口或通用配置写入", async () => {
    const f = await setup(configuredPolicy())
    const view = await f.read()
    view.policy.roles.admin!.push.recipients.push(LEGACY_ONLY)
    expect((await f.save(view)).statusCode).toBe(400)
    view.policy.people[LEGACY_ONLY] = "guest"
    expect((await f.save(view)).statusCode).toBe(400)
    view.policy.roles.admin!.push.recipients.pop()
    expect((await f.save(view)).statusCode).toBe(200)
    const fresh = await f.read()
    fresh.policy.roles.admin!.push.recipients.push(LEGACY_ONLY)
    expect((await f.save(fresh)).statusCode).toBe(200)
    const raw = await f.app.inject({ method: "PUT", url: "/api/admin/config", headers: BEARER, payload: { values: { access_policy: {} } } })
    const old = await f.app.inject({ method: "PUT", url: "/api/admin/roles", headers: BEARER, payload: { admins: [LEGACY_ONLY] } })
    expect(raw.statusCode).toBe(400)
    expect(old.statusCode).toBe(410)
    expect(f.loader.accessPolicy()?.people[LEGACY_ONLY]).toBe("guest")
  })

  it("两个后台账号并发保存只有一人成功，审计归到对应账号；同内容保存不换授权代次", async () => {
    const f = await setup(configuredPolicy(), true)
    const second = await f.adminApp()
    const secondCookie = f.cookie(2)
    const a = await f.read()
    const b = await f.read(second, secondCookie)
    expect([a.requestingUserId, b.requestingUserId]).toEqual([1, 2])
    expect(b.revision).toBe(a.revision)
    a.policy.roles.admin!.push.immediate = false
    b.policy.roles.admin!.push.scheduled = true
    const results = await Promise.all([f.save(a), f.save(b, second, secondCookie)])
    expect(results.map((res) => res.statusCode).sort()).toEqual([200, 409])
    const firstWon = results[0].statusCode === 200
    const saved = await f.read()
    expect(saved.revision).not.toBe(a.revision)
    expect(saved.policy.roles.admin!.push).toEqual((firstWon ? a : b).policy.roles.admin!.push)
    expect(readAdminAudit(f.baseDir).filter((r) => r.action === "access-policy-update")).toEqual([
      expect.objectContaining({ operator: firstWon ? "admin" : "qa-second", allowed: true }),
      expect.objectContaining({ operator: firstWon ? "qa-second" : "admin", allowed: false, scope: expect.stringContaining("旧表单") }),
    ])
    const unchanged = (await f.save(saved)).json<PolicyView>()
    expect(unchanged.revision).toBe(saved.revision)
    expect(accessGrantFingerprint(unchanged.policy, ACTOR)).toBe(accessGrantFingerprint(saved.policy, ACTOR))
  })

  it("拉黑先于白名单且撤销指派、收件和绑定；解黑重新加白不恢复旧权限", async () => {
    const policy = configuredPolicy()
    policy.roles.specialist = newAccessRole("专员")
    policy.people[TARGET] = "specialist"
    const f = await setup(policy)
    const initial = await f.read()
    const fingerprint = accessGrantFingerprint(initial.policy, TARGET)
    initial.policy.blocked.push(TARGET.toUpperCase())
    expect((await f.save(initial)).statusCode).toBe(200)
    const blocked = await f.read()
    expect(blocked.candidates).not.toContain(TARGET)
    expect(blocked.policy.roles.admin!.push.recipients).toEqual([])
    expect(accessGrantFingerprint(blocked.policy, TARGET)).toBeNull()
    blocked.policy.blocked = []
    blocked.policy.people[TARGET] = "specialist"
    expect((await f.save(blocked)).statusCode).toBe(200)
    const added = await f.read()
    expect(added.policy.people[TARGET]).toBe("guest")
    expect(accessGrantFingerprint(added.policy, TARGET)).not.toBe(fingerprint)
    expect(authorizePush(added.policy, ACTOR, "immediate", TARGET)).toEqual({ ok: false, reason: "recipient_out_of_scope" })
    added.policy.blocked.push(ACTOR)
    expect((await f.save(added)).statusCode).toBe(200)
    expect((await f.read()).policy.adminBindings).toEqual({})
  })

  it("删除自定义角色时在册人员回游客而不是退出白名单；无效后台账号不能绑定", async () => {
    const policy = configuredPolicy()
    policy.roles.specialist = newAccessRole("专员")
    policy.people[TARGET] = "specialist"
    const f = await setup(policy)
    const view = await f.read()
    delete view.policy.roles.specialist
    view.policy.adminBindings["777"] = TARGET
    expect((await f.save(view)).statusCode).toBe(400)
    delete view.policy.adminBindings["777"]
    expect((await f.save(view)).statusCode).toBe(200)
    const saved = await f.read()
    expect(saved.candidates).toContain(TARGET)
    expect(saved.policy.people[TARGET]).toBe("guest")
    expect(Object.keys(saved.policy.roles).sort()).toEqual(["admin", "guest"])
  })

  it("拒绝令牌、群、非选中人员，授权即时派发只发送私聊且审计不记录被拒正文", async () => {
    const f = await setup(configuredPolicy())
    const deniedText = "synthetic-denied-body-do-not-log"
    expect((await f.dispatch(TARGET, deniedText, BEARER)).statusCode).toBe(403)
    expect((await f.dispatch(GROUP, deniedText)).statusCode).toBe(400)
    expect((await f.dispatch(OTHER, deniedText)).statusCode).toBe(403)
    expect((await f.dispatch(LEGACY_ONLY, deniedText)).statusCode).toBe(403)
    expect(f.outbox.frames).toHaveLength(0)
    expect((await f.dispatch(TARGET)).statusCode).toBe(200)
    expect(f.outbox.frames).toEqual([expect.objectContaining({ action: "im_send_text_message_to_single", params: { account: TARGET, text: "synthetic dispatch" } })])
    expect(JSON.stringify(readAdminAudit(f.baseDir))).not.toContain(deniedText)
  })

  it("后台派发期间解绑操作人，已发分片不可撤回，剩余分片零帧", async () => {
    const f = await setup(configuredPolicy())
    const view = await f.read()
    f.outbox.afterFrame = () => {
      f.outbox.afterFrame = undefined
      view.policy.adminBindings = {}
      expect(f.loader.writeAccessPolicy(view.policy, view.revision, new Set(["1"])).ok).toBe(true)
    }
    const res = await f.dispatch(TARGET, "synthetic multipart content ".repeat(12))
    expect(res.statusCode).toBe(403)
    expect(res.json().reason).toBe("source_revoked")
    expect(f.outbox.frames).toHaveLength(1)
    expect((await f.dispatch(TARGET)).statusCode).toBe(403)
    expect(f.outbox.frames).toHaveLength(1)
  })

  it("策略损坏或删除后立即停止授权，local.json 无权重启旧策略", async () => {
    const f = await setup(configuredPolicy())
    atomicWriteJson(path.join(f.loader.configDir(), "local.json"), { access_policy: configuredPolicy(), group_whitelist: ["900010006"] })
    expect(f.loader.accessPolicy()?.people[ACTOR]).toBe("admin")
    expect(f.loader.get("group_whitelist")).toEqual([GROUP])
    atomicWriteJson(f.loader.configPath(), { access_policy: { version: 99 } })
    expect((await f.read()).invalid).toBe(true)
    expect(f.loader.accessPolicy()).toBeNull()
    writeFileSync(f.loader.configPath(), "{broken", "utf8")
    expect((await f.dispatch(TARGET)).statusCode).toBe(403)
    rmSync(f.loader.configPath())
    expect(f.loader.accessPolicy()).toBeNull()
    expect(f.outbox.frames).toHaveLength(0)
  })
})
