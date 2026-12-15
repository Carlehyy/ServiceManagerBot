/** 显式运行的真实 ACP 验收。只在已获授权的隔离环境中使用，见 docs/architecture/local-acp.md。 */
import assert from "node:assert/strict"
import { randomInt } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { emptyAccessPolicy, newAccessRole } from "../dist/smbot/acl/access-policy.js"
import { parseWorkspace } from "../dist/smbot/agent/acp/workspace.js"
import { buildAgent } from "../dist/smbot/agent/factory.js"
import { AgentService } from "../dist/smbot/agent/service.js"
import { AgentSessionStore } from "../dist/smbot/agent/session-store.js"
import { Messenger, OutboxTransport } from "../dist/smbot/chat/sender.js"
import { accessPolicyRevision, atomicWriteJson, ConfigLoader } from "../dist/smbot/config/loader.js"
import { handleSession } from "../dist/smbot/features/intent/handlers.js"
import { SessionRouter } from "../dist/smbot/session/router.js"
import { JsonTemplates } from "../dist/smbot/templates/store.js"

const [flag, location, preset, model, cwd, target, port] = process.argv.slice(2)
if (flag !== "--isolated" || !["local", "ssh", "wsl"].includes(location) || !preset || !model || !cwd ||
    (location === "local" ? target !== undefined : !target) || (port !== undefined && location !== "ssh") || process.argv.length > 9) {
  throw new Error("用法：node scripts/acp-session-smoke.mjs --isolated <local|ssh|wsl> <预设> <模型ID> <工作目录> [主机或发行版] [SSH端口]")
}
const workspace = parseWorkspace({
  version: 1,
  hosts: target ? [{ id: "lab", name: "隔离主机", kind: location, target, ...(port ? { port: Number(port) } : {}) }] : [],
  profiles: [{ id: "assistant", name: "隔离助手", preset, model, cwd, ...(target ? { hostId: "lab" } : {}) }],
})
const a = "a00000001", b = "b00000002"
const dm = person => `dm_${person}`
const baseDir = mkdtempSync(path.join(os.tmpdir(), "smbot-acp-smoke-"))
let store, client
try {
  const loader = new ConfigLoader(baseDir)
  mkdirSync(loader.configDir())
  atomicWriteJson(loader.acpRegistry.workspace.file, workspace)
  assert.equal(loader.acpRegistry.catalog().status, "ready")
  const save = policy => {
    const result = loader.writeAccessPolicy(policy, accessPolicyRevision(loader.readFileConfig(true)), new Set())
    assert.ok(result.ok, "合成策略保存失败")
    return result.policy
  }
  const first = save({ ...emptyAccessPolicy(), people: { [a]: "guest", [b]: "guest" } })
  assert.deepEqual(Object.values(first.people), ["guest", "guest"])
  const role = newAccessRole("验收成员")
  role.agentId = "assistant"
  role.capabilities.agent = true
  const policy = save({ ...first, roles: { ...first.roles, member: role }, people: { [a]: "member", [b]: "member" } })
  const accessPolicy = () => loader.accessPolicy()
  store = new AgentSessionStore(path.join(baseDir, "state.json"), undefined, path.join(baseDir, "sessions.db"))
  client = buildAgent({ baseDir, config: loader.current, accessPolicy, acpRegistry: loader.acpRegistry, store })
  const agent = new AgentService(client, 120)
  const router = new SessionRouter(store)
  const deps = {
    live: (key, fallback) => loader.get(key, fallback), agent, router, store,
    templates: new JsonTemplates(path.resolve(import.meta.dirname, "../templates")),
    messenger: new Messenger(new OutboxTransport(), { accessPolicy }),
  }
  function command(question, topic) {
    const reply = handleSession(deps, { question, chatKey: dm(a), sender: a })
    assert.ok(reply.answer.includes(topic), `话题命令响应异常：${question}`)
    assert.equal(router.currentTopic(dm(a), "chat"), topic)
    assert.equal(router.currentTopic(dm(b), "chat"), "main")
  }
  function ask(person, text) {
    const convKey = dm(person)
    return agent.askResult(text, router.key(convKey, "chat"), {
      requesterId: person, source: { convKey, tier: "public", stillAllowed: client.captureRoute(person) },
    })
  }
  async function denied(person) {
    const result = await ask(person, "This request must be denied.")
    assert.ok(!result.ok && !result.accepted && result.error === "access_denied" && !result.sessionId, "未授权请求应在发送前拒绝")
  }
  await denied("c00000003")
  const marks = new Set()
  while (marks.size < 3) marks.add(String(randomInt(100000, 1000000)))
  const [main, peer, topic] = marks
  const sessions = new Map()
  async function turn(person, mark, recall = false) {
    const slot = router.key(dm(person), "chat")
    const label = `${person === a ? "A" : "B"}/${router.currentTopic(dm(person), "chat")}/${recall ? "recall" : "seed"}`
    const started = Date.now()
    const result = await ask(person, recall
      ? "What is the six-digit number I gave you earlier in this conversation? Reply with the number only. Do not use tools."
      : `Remember this six-digit number for this conversation: ${mark}. Reply with the number only. Do not use tools.`)
    assert.ok(result.ok && result.accepted && result.sessionId, `${label} 请求失败 ${result.error}`)
    assert.equal(result.meta.agentId, "assistant")
    assert.equal(result.meta.stopReason, "end_turn")
    assert.ok(client.hasSession(slot), `${label} 会话未保留`)
    if (recall) assert.ok(sessions.get(slot) === result.sessionId, `${label} 未复用原会话`)
    else {
      assert.ok(!sessions.has(slot) && ![...sessions.values()].includes(result.sessionId), `${label} 复用了其他会话`)
      sessions.set(slot, result.sessionId)
    }
    for (const other of marks) if (other !== mark) assert.ok(!result.text.includes(other), `${label} 出现其他会话的标记`)
    assert.ok(result.text.match(/\b\d{6}\b/g)?.includes(mark), `${label} 未答出本会话的标记`)
    console.log(`${label} OK (${Date.now() - started} ms)`)
  }
  await turn(a, main)
  await turn(b, peer)
  command("/新话题", "t1")
  await turn(a, topic)
  command("/会话 切 main", "main")
  await turn(a, main, true)
  await turn(b, peer, true)
  command("/会话 切 t1", "t1")
  await turn(a, topic, true)
  assert.equal(sessions.size, 3)
  assert.deepEqual(router.listSessions().map(s => s.key).sort(), [...sessions.keys()].sort())
  save({ ...policy, blocked: [a] })
  await denied(a)
  const deadline = Date.now() + 5000
  while (router.listSessions(dm(a)).length && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(router.listSessions(dm(a)).length, 0, "撤权后主话题和分支话题的会话记录仍未清除")
  assert.ok([...sessions.keys()].filter(key => key.split("|")[1] === dm(a)).every(key => !client.hasSession(key)))
  console.log(`PASS ${location}/${preset} · 3 个独立会话 · 3 次原会话续聊 · 名单外和撤权请求均被拒绝`)
} finally {
  client?.close()
  store?.close()
  rmSync(baseDir, { recursive: true, force: true, maxRetries: 5 })
}
