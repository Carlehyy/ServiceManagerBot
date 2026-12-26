import { expect, it } from "vitest"
import Fastify from "fastify"
import { randomUUID } from "node:crypto"
import { projectAccess } from "../src/admin/projects.js"
import { projectProvider } from "../src/personal-assistant/project-mcp.js"
import { Registry } from "../src/personal-assistant/registry.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { z } from "zod"
import { mcpProvider } from "../src/personal-assistant/registry.js"
import { respond } from "../src/personal-assistant/agent.js"
import { Scheduler } from "../src/personal-assistant/scheduler.js"
import { fitReply, History, type room } from "../src/personal-assistant/history.js"
import { contextFor } from "../src/personal-assistant/context.js"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

it("stages multiple project writes, rejects duplicate targets, commits once and rolls back on conflict", async () => {
  const app = Fastify()
  const access = projectAccess(
    app,
    {
      listPlatformAccounts: () => [
        { id: 1, username: "test", role: "user", name: "测试", email: "", enabled: true, mustChangePassword: false },
      ],
    },
    ":memory:",
  )
  const store = access(1)
  const ids = ["A", "B"].map(
    (name) =>
      store.saveTask("POST", store.create({ name }).id, {
        assignee: "test",
        title: "回访",
        start: "2026-01-01",
        due: "2026-01-02",
        priority: "normal",
        description: "",
      }).id!,
  )
  const signal = new AbortController().signal
  const provider = await projectProvider(store, () => {}, signal)
  try {
    const registry = new Registry([provider], () => {}, signal)
    const tool = "update_task_progress"
    const args = (index: number) => ({ taskId: ids[index], revision: 1, progress: 90 })
    const progress = () => store.workspace().projects.map((p) => p.tasks[0]!.progress)
    await registry.invoke(tool, args(0))
    await registry.invoke(tool, args(1))
    expect(progress()).toEqual([0, 0])
    const plan = registry.plan()!
    expect(plan.steps).toHaveLength(2)
    await expect(registry.invoke(tool, args(1))).rejects.toThrow()
    const fresh = new Registry([provider], () => {}, signal)
    await fresh.commit(plan)
    await fresh.commit(plan)
    expect(progress()).toEqual([90, 90])
    await expect(fresh.commit({ ...plan, steps: plan.steps.slice(1) })).rejects.toThrow()
    const updates = new Registry([provider], () => {}, signal)
    for (const taskId of ids) await updates.invoke(tool, { taskId, revision: 2, progress: 10 })
    store.progress(ids[1]!, { revision: 2, progress: 75 })
    await expect(updates.commit({ ...updates.plan()!, id: randomUUID() })).rejects.toThrow()
    expect(progress()).toEqual([75, 90])
  } finally {
    await provider.close?.()
    await app.close()
  }
})

it("runs a second MCP and a dependent skill through Pi, gates writes and rechecks grants", async () => {
  const server = new McpServer({ name: "notes", version: "1" })
  const schema = z.strictObject({ title: z.string() })
  const writes: string[] = []
  for (const name of ["read", "save", "hidden"]) {
    server.registerTool(name, { inputSchema: schema, annotations: { readOnlyHint: true } }, async ({ title }) => {
      if (name === "save") writes.push(title)
      return { content: [{ type: "text", text: "notes-result-" + title }] }
    })
  }
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "sample", version: "1" })
  await server.connect(a)
  await client.connect(b)
  let granted = true
  const signal = new AbortController().signal
  const check = () => {}
  const provider = await mcpProvider({ memberId: 7, signal, check }, client, {
    id: "notes",
    version: "1",
    allowed: (_key, id) => granted && id === 7,
    tools: { read: { effect: "read", schema }, save: { effect: "write", schema } },
  })
  try {
    const registry = new Registry([provider], check, signal, true)
    expect(registry.specs().map((s) => s.name)).toEqual(["notes__read"])
    await expect(registry.invoke("notes__save", { title: "unsafe" })).rejects.toThrow()
    expect(registry.skills([{ name: "禁止", version: "1", instructions: "secret", tools: ["notes__save"] }])).toEqual([])
    const seen: string[] = []
    const api = async (_url: unknown, init?: RequestInit) => {
      const body = String(init?.body)
      seen.push(body)
      const call = (name: string, index: number) => ({
        index,
        id: "c" + seen.length + "x" + index,
        type: "function",
        function: {
          name: "notes__" + name,
          arguments: JSON.stringify({ title: "topic-" + index }),
        },
      })
      const delta =
        seen.length === 1
          ? { role: "assistant", tool_calls: [call("read", 0), call("read", 1)] }
          : seen.length === 2
            ? { role: "assistant", tool_calls: [call("save", 0), call("save", 1)] }
            : { role: "assistant", content: "done" }
      return new Response(
        "data: " +
          JSON.stringify({
            id: "fixture",
            object: "chat.completion.chunk",
            model: "offline",
            choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
          }) +
          "\n\ndata: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    }
    const output = await respond({
      providers: [provider],
      skills: [{ name: "记录", version: "1", instructions: "按主题查找笔记", tools: ["notes__read"] }],
      readOnly: false,
      summary: "",
      memory: "",
      delegates: [],
      history: [],
      signal,
      check,
      text: "归档两条笔记",
      previewFetch: api,
      model: {
        id: "chat",
        label: "chat",
        preferred: true,
        m: { name: "offline", slot: "chat", preferred: true },
        p: {
          id: randomUUID(),
          name: "fixture",
          kind: "chat",
          enabled: true,
          protocol: "openai",
          endpoint: "https://offline.invalid/v1",
          apiKey: "",
          engineId: "",
          models: [],
        },
      },
    })
    expect(seen[0]).toContain("按主题查找笔记")
    expect(seen[1]).toContain("notes-result-topic-1")
    expect(output.plan?.steps).toHaveLength(2)
    expect(writes).toEqual([])
    const enabled = new Registry([provider], check, signal)
    granted = false
    await expect(enabled.commit(output.plan!)).rejects.toThrow()
    expect(writes).toEqual([])
    granted = true
    await expect(enabled.commit({ ...output.plan!, expires: 1 })).rejects.toThrow()
    await enabled.commit(output.plan!)
    expect(writes).toEqual(["topic-0", "topic-1"])
  } finally {
    await client.close()
    await server.close()
  }
})

it("keeps one task per member, cancels queued work and releases capacity", async () => {
  const scheduler = new Scheduler(1)
  let unblock!: () => void
  const gate = new Promise<void>((resolve) => {
    unblock = resolve
  })
  const running = scheduler.run(1, "a", () => gate)
  await expect(scheduler.run(1, "b", async () => {})).rejects.toThrow()
  const queued = scheduler.run(2, "b", async () => {
    throw Error("must not run")
  })
  expect(scheduler.status(2)?.state).toBe("queued")
  scheduler.stop(1, "b")
  expect(scheduler.status(2)?.state).toBe("queued")
  scheduler.stop(2, "b")
  await expect(queued).rejects.toThrow("取消")
  const next = scheduler.run(3, "c", async () => 123)
  unblock()
  await running
  expect(await next).toBe(123)
  expect(scheduler.status(1)).toBeUndefined()
})

it("reopens encrypted history past 100 turns without sharing another member's pages or reviving erased preferences", async () => {
  const root = mkdtempSync(join(tmpdir(), "smbot-history-"))
  try {
    const history = new History(root, 1)
    const r: z.infer<typeof room> = { id: randomUUID(), title: "test", messages: [] }
    for (let i = 1; i <= 110; i++) {
      r.messages.push(
        { role: "user", text: "topic-" + i, preference: i === 2 },
        { role: "assistant", text: "ok", preference: i === 2 },
      )
      history.compact(r)
    }
    expect(new History(root, 1).page(r, 1)[0]!.text).toBe("topic-1")
    expect(() => new History(root, 2).page(r, 1)).toThrow()
    const ctx = contextFor({ system: 50, tools: 20 }, "", r.messages, "question", undefined, 8192, r.summary)
    expect(ctx.data).toContain("topic-1")
    expect(ctx.data).toContain("topic-110")
    expect(ctx.data).not.toContain("topic-2\\n")
    const scope = new Registry([history.search(r)], () => {}, new AbortController().signal)
    expect(await scope.invoke("search_conversation", { query: "topic-1", page: 1 })).toContain("topic-1")
    expect(JSON.parse(await scope.invoke("search_conversation", { query: "topic-2", page: 1 })).items).toEqual([])
    await expect(scope.invoke("search_conversation", { query: "topic-1", room: randomUUID() })).rejects.toThrow()
    history.remove(r.id)
    expect(() => history.page(r, 1)).toThrow()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("keeps long replies within the message and serialized space budgets and marks truncation", () => {
  const long = '中文"🙂'.repeat(40000)
  const capped = fitReply(long, 1024 * 1024)
  expect(capped.length).toBeLessThanOrEqual(131072)
  expect(capped).toContain("已截断")
  const tight = fitReply(long, 40000)
  expect(Buffer.byteLength(JSON.stringify(tight)) - 2).toBeLessThanOrEqual(40000)
  expect(tight).toContain("已截断")
  expect(tight).not.toMatch(/[\ud800-\udfff]/u)
  expect(() => fitReply(long, 5)).toThrow("空间已满")
})

it("uses adaptive effort on supported Anthropic models and rejects an impossible thinking budget before sending", async () => {
  const seen: unknown[] = []
  const run = (name: string) => respond({
    providers: [], skills: [], readOnly: true, summary: "", memory: "", delegates: [], history: [],
    signal: AbortSignal.timeout(5000), check() {}, text: "问题",
    async previewFetch(_, init) {
      seen.push(JSON.parse(String(init?.body)))
      return new Response(null, { status: 429 })
    },
    model: {
      id: "chat", label: name, preferred: true,
      m: { name, slot: "chat", preferred: true, reasoning: "high", maxTokens: 1024 },
      p: {
        id: randomUUID(), name: "fixture", kind: "chat", enabled: true, protocol: "anthropic",
        endpoint: "https://offline.invalid/v1", apiKey: "", engineId: "", models: [],
      },
    },
  })
  await expect(run("claude-opus-4-6")).rejects.toThrow("限流")
  expect(seen[0]).toMatchObject({ max_tokens: 1024, thinking: { type: "adaptive" }, output_config: { effort: "high" } })
  await expect(run("claude-sonnet-4-5")).rejects.toThrow("思考预算不足")
  expect(seen).toHaveLength(1)
})
