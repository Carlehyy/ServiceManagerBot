import Fastify, { type FastifyInstance } from "fastify"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { emptyAccessPolicy } from "../src/acl/access-policy.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import type { OverviewResponse, OverviewRuntime } from "../src/admin/overview.js"
import { ACP_WORKSPACE_FILE } from "../src/agent/acp/workspace.js"
import { ConfigLoader } from "../src/config/loader.js"
import { acpV2Workspace } from "./acp-v2-fixtures.js"
import { resolvePorts } from "../src/config/ports.js"

const TOKEN = "test-token-value"
const AUTH = { authorization: `Bearer ${TOKEN}` }
const fixtures: Array<{ app: FastifyInstance; baseDir: string }> = []

afterEach(async () => {
  for (const { app, baseDir } of fixtures.splice(0)) {
    await app.close()
    rmSync(baseDir, { recursive: true, force: true })
  }
})

interface FixtureOptions {
  policy?: "valid" | "missing" | "invalid"
  binding?: string | null
  registry?: "ready" | "missing" | "invalid"
  displayName?: string
  runtime?: OverviewRuntime
}

async function appAt(options: FixtureOptions = {}) {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-admin-overview-"))
  const app = Fastify()
  fixtures.push({ app, baseDir })
  const loader = new ConfigLoader(baseDir)
  loader.acpRegistry.isAdminOwner = ownerId => ownerId === 1
  mkdirSync(loader.configDir(), { recursive: true })
  const policy = emptyAccessPolicy()
  const binding = options.binding === undefined ? "reviewer" : options.binding
  if (binding) {
    policy.roles.admin = {
      ...policy.roles.admin!, agentId: binding, capabilities: { agent: true, behaviorPrompt: "" },
    }
  }
  const state = options.policy ?? "valid"
  writeFileSync(loader.configPath(), JSON.stringify({
    bot_display_name: options.displayName ?? "服务经理Bot",
    ...(state === "valid" ? { access_policy: policy } : {}),
    ...(state === "invalid" ? { access_policy: { version: 99 } } : {}),
  }), "utf8")

  const workspacePath = path.join(loader.configDir(), ACP_WORKSPACE_FILE)
  const registry = options.registry ?? "ready"
  if (registry === "ready") writeFileSync(workspacePath, JSON.stringify(acpV2Workspace([{
    id: "reviewer", name: "合成助手", target: "builder@private-command.example.test",
    cwd: "/srv/private-argument", model: "synthetic-secret-value",
  }])), "utf8")
  if (registry === "invalid") writeFileSync(workspacePath, "{bad-registry", "utf8")

  loader.load()
  const env = { SMBOT_DATA_MODE: "isolated" }
  await registerAdminRoutes(app, {
    baseDir, loader, token: TOKEN, hostDiagnostics: false, ports: resolvePorts(env), env,
    accessPolicy: () => loader.accessPolicy(),
    overviewRuntime: options.runtime ?? {
      gateway: () => ({ enabled: false, connected: false, authenticated: false }),
      agent: () => ({ backend: "acp" }),
    },
  })
  const get = () => app.inject({ method: "GET", url: "/api/admin/overview", headers: AUTH })
  const snapshot = async () => (await get()).json<OverviewResponse>()
  return { app, baseDir, loader, workspacePath, get, snapshot }
}

describe("admin overview api", () => {
  it("requires auth and returns a read-only ACP snapshot without launch details", async () => {
    const { app, baseDir, workspacePath, get } = await appAt()
    const denied = await app.inject({ method: "GET", url: "/api/admin/overview" })
    expect(denied.statusCode).toBe(401)
    const before = readFileSync(workspacePath, "utf8")
    const res = await get()
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      ok: true,
      bot: { displayName: "服务经理Bot" },
      meta: { dataMode: "isolated", partial: false },
      health: {
        overall: "ok", gateway: { state: "disabled" }, agent: { state: "ok", backend: "acp" },
        accessPolicy: { state: "ok" },
        assistants: { state: "ready", registered: 1, boundRoles: 1, unavailableBindings: 0 },
      },
      pending: [], errors: [],
    })
    for (const privateValue of [baseDir, "private-command", "private-argument", "ACP_API_KEY", "synthetic-secret-value"]) {
      expect(res.body).not.toContain(privateValue)
    }
    expect(Object.keys(res.json().health).sort()).toEqual(["accessPolicy", "agent", "assistants", "gateway", "overall"])
    expect(readFileSync(workspacePath, "utf8")).toBe(before)
  })

  it("falls back to the product name when displayName is blank", async () => {
    const { snapshot } = await appAt({ displayName: "  " })
    expect((await snapshot()).bot.displayName).toBe("服务经理智能团队")
  })

  it.each([
    [false, true, "disconnected"],
    [true, false, "unauthenticated"],
  ] as const)("uses live gateway connectivity (%s) before authentication (%s)", async (connected, authenticated, state) => {
    const { snapshot } = await appAt({ runtime: {
      gateway: () => ({ enabled: true, connected, authenticated }),
      agent: () => ({ backend: "acp" }),
    } })
    const body = await snapshot()
    expect(body.health.gateway.state).toBe(state)
    expect(body.pending).toContainEqual(expect.objectContaining({ code: `gateway_${state}`, kind: "service" }))
  })

  it("reports global Agent shutdown independently of registered bindings", async () => {
    const { snapshot } = await appAt({ runtime: {
      gateway: () => ({ enabled: false, connected: false, authenticated: false }),
      agent: () => ({ backend: "none", reason: "agent_disabled" }),
    } })
    const body = await snapshot()
    expect(body.health.agent).toEqual({ state: "unavailable", backend: "none", reason: "agent_disabled" })
    expect(body.health.assistants).toMatchObject({ state: "ready", boundRoles: 1 })
    expect(body.pending).toContainEqual(expect.objectContaining({ code: "agent_unavailable" }))
  })

  it.each(["missing", "invalid"] as const)("distinguishes a %s access policy", async (policy) => {
    const { snapshot } = await appAt({ policy })
    const body = await snapshot()
    expect(body.health.accessPolicy.state).toBe(policy)
    expect(body.health.assistants.boundRoles).toBeNull()
    expect(body.pending).toContainEqual(expect.objectContaining({ code: `access_policy_${policy}` }))
    expect(body.health.overall).toBe("attention")
  })

  it.each(["missing", "invalid"] as const)("reports a %s registry with an existing binding as an outage", async (registry) => {
    const { snapshot } = await appAt({ registry })
    const body = await snapshot()
    expect(body.health.assistants).toEqual({ state: registry, registered: null, boundRoles: 1, unavailableBindings: 1 })
    expect(body.pending).toContainEqual({
      code: `acp_registry_${registry}`, area: "assistants", kind: "service", severity: "high",
    })
    expect(body.health.overall).toBe("attention")
  })

  it.each(["missing", "ready"] as const)("reports an unassigned %s registry as a configuration todo", async (registry) => {
    const { snapshot } = await appAt({ registry, binding: null })
    const body = await snapshot()
    expect(body.health.assistants).toMatchObject({ state: registry, boundRoles: 0, unavailableBindings: 0 })
    expect(body.pending).toContainEqual(expect.objectContaining({
      code: registry === "ready" ? "acp_agent_unbound" : "acp_registry_missing", kind: "ops",
    }))
    expect(body.health.overall).toBe("todo")
  })

  it("counts stale bindings even when the registry is readable", async () => {
    const { snapshot } = await appAt({ binding: "removed" })
    const body = await snapshot()
    expect(body.health.assistants).toEqual({ state: "ready", registered: 1, boundRoles: 1, unavailableBindings: 1 })
    expect(body.pending).toContainEqual(expect.objectContaining({ code: "acp_agent_not_registered", count: 1 }))
  })

  it("marks missing runtime observations as partial without leaking exception messages", async () => {
    const { get } = await appAt({ runtime: { agent: () => { throw new Error("internal-runtime-error") } } })
    const res = await get()
    expect(res.body).not.toContain("internal-runtime-error")
    const body = res.json<OverviewResponse>()
    expect(body.meta.partial).toBe(true)
    expect(body.health.overall).toBe("unknown")
    expect(body.errors).toEqual(["gateway", "agent"])
  })
})
