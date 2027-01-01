import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"
import { desktopHistory, desktopTurn, withEmployeeWriter, type DesktopClient } from "../src/codex-desktop.js"
import { nextHead } from "../src/session-control.js"
import type { TurnStart } from "../../smbot/src/agent/acp/turn-protocol.js"

it("只同步原始文字和终稿，核对同轮多题、可选答案与回执来源", async () => {
  const ask = { type: "agentMessage", id: "call", delivery: "async",
    questions: [{ title: "甲" }, { title: "乙" }, { title: "丙\n" + "𠮷".repeat(520) }] }
  const user = (text: string) => ({ type: "userMessage", id: randomUUID(), clientId: randomUUID(), content: [{ type: "text", text }] })
  const part = (index: number, question: string) => ({
    answer: "已确认", question, questionItemId: JSON.stringify(["request_user_input_async", ask.id, index]),
  })
  const receipt = (...parts: ReturnType<typeof part>[]) =>
    user("<send_user_message_question_reply>\n" + JSON.stringify(parts) + "\n</send_user_message_question_reply>")
  const first = part(0, "甲"), last = part(2, "丙 " + "𠮷".repeat(510))
  const original = user("桌面输入"), reply = receipt(first, last)
  const final = { type: "agentMessage", phase: "final_answer", text: "终稿" }
  const check = (...items: unknown[]) => desktopHistory({
    close() {},
    async call() { return { data: [
      { id: "two", status: "completed", items: [original, ...items, final] },
      { id: "one", status: "completed", items: [user("已知问题")] },
    ] } },
  }, "thread", nextHead("已知问题", ""), undefined, undefined, true)
  expect((await check(ask, reply)).delta).toMatchObject({ question: "桌面输入", answer: "终稿" })
  for (const items of [
    [reply], [reply, ask], [{ ...ask, id: "other" }, reply], [{ ...ask, delivery: "sync" }, reply],
    [ask, user("> 甲\n\n已确认")], [ask, { ...reply, clientId: original.clientId }],
    [ask, receipt(part(0, "伪造"))], [ask, receipt(last, first)], [ask, receipt(first, first)],
    [ask, receipt(part(3, "额外问题"))], [ask, reply, receipt(first)], [ask, reply, user("另外输入")],
  ]) await expect(check(...items)).rejects.toThrow()
})

it("空摘要只接受完整记录确认的独立压缩，保留最新轮次和原输入摘要", async () => {
  const head = nextHead("hi", "")
  const check = (type: string) => desktopHistory({
    close() {},
    async call(_, params) {
      return { data: [
        { id: "two", status: "completed", items: params.itemsView === "full" ? [{ type }] : [] },
        { id: "one", status: "completed", items: [{ type: "userMessage", content: [{ type: "text", text: "hi" }] }] },
      ] }
    },
  }, "thread", head)
  expect(await check("contextCompaction")).toMatchObject({ latest: "two", chain: head.chain })
  await expect(check("commandExecution")).rejects.toThrow()
})

function fixture() {
  const threadId = randomUUID(), id = randomUUID(), queuedId = randomUUID()
  const frame: TurnStart = {
    t: "turn.start", id, preset: "codex", model: "m", scope: "d".repeat(64), required: true,
    cwd: "/fixture", text: "question " + id, history: "", deadline: Date.now() + 90000,
  }
  const thread = { status: { type: "idle" }, id: threadId, cwd: frame.cwd, model: "m", reasoningEffort: "max" }
  const controller = new AbortController()
  const authorize = vi.fn()
  const user = { type: "userMessage", clientId: id, content: [{ type: "text", text: frame.text }] }
  const turn = { id: randomUUID(), status: "completed", items: [
    user, { type: "agentMessage", phase: "commentary", text: "working" },
    { type: "agentMessage", phase: "final_answer", text: id },
  ] }
  let enqueued = false
  const options = { queue: [] as unknown[], turn: (): unknown[] => [turn], lost: false }
  const call = vi.fn<DesktopClient["call"]>(async (method, p) => {
    if (p.threadId !== threadId) throw Error("wrong thread")
    if (method === "thread/read") return { thread }
    if (method === "thread/queue/list") return { data: options.queue, nextCursor: null }
    if (method === "thread/queue/add") {
      enqueued = true
      if (options.lost) throw Error("reply lost")
      return { queuedSubmission: { id: queuedId, clientUserMessageId: p.clientUserMessageId } }
    }
    if (method === "thread/turns/list") return { data: enqueued ? options.turn() : [] }
    if (method === "thread/queue/delete") return { deleted: true }
    throw Error("unexpected RPC")
  })
  const close = vi.fn()
  const run = () => desktopTurn(async () => ({ call, close }), threadId, frame, controller.signal, authorize)
  return { run, thread, frame, turn, options, authorize, user, call, close, queuedId, threadId, controller }
}

function sharedFixture() {
  const s = fixture()
  s.frame.thought = "high"
  s.frame.platformControls = true
  s.frame.codexOwner = { conversationId: randomUUID(), agentName: "demo" }
  const thread = { ...s.thread, status: { type: "idle" } }
  const sync = vi.fn(() => { thread.reasoningEffort = "high" })
  const call = vi.fn<DesktopClient["call"]>(async (method, params) => {
    if (method === "thread/read") return { thread: { ...thread } }
    if (method === "model/list") return { data: [{ model: "m", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] }
    if (method === "thread/settings/update") { sync(); return {} }
    return s.call(method, params)
  })
  const run = () => desktopTurn(async () => ({ call, close: s.close, shared: true as const }),
    s.threadId, s.frame, s.controller.signal, s.authorize)
  return { ...s, thread, call, sync, run }
}

it("桌面命令的在执行状态来自当前消息的实时回读，静默轮询不伪造进展", async () => {
  const s = fixture()
  const command = vi.fn(), activity = vi.fn()
  let reads = 0
  s.options.turn = () => {
    if (++reads === 3) return [s.turn]
    const item = {type:"commandExecution", status:"inProgress"}
    return [{...s.turn,status:"inProgress",items:[s.user,item]}]
  }
  await desktopTurn(async () => ({call:s.call,close:s.close}), s.threadId, s.frame,
    s.controller.signal, s.authorize, undefined, undefined, undefined, activity, command)
  expect(command.mock.calls).toEqual([[true],[true],[false]])
  expect(activity).toHaveBeenCalledTimes(2)
})

it("原桌面会话只在本轮内容变化时续期，轮询同一快照不续期", async () => {
  const s = fixture()
  const activity = vi.fn()
  let reads = 0
  s.options.turn = () => {
    reads++
    if (reads === 3) return [s.turn]
    return [{...s.turn,status:"inProgress",items:s.turn.items.slice(0,2)}]
  }
  const result = await desktopTurn(async () => ({call:s.call,close:s.close}), s.threadId, s.frame,
    s.controller.signal, s.authorize, undefined, undefined, undefined, activity)
  expect(result).toBe(s.frame.id)
  expect(activity).toHaveBeenCalledTimes(2)
  expect(s.call.mock.calls.filter(([m]) => m === "thread/queue/add")).toHaveLength(1)
})

it("仅更新原会话的思考深度，回读通过后只提交一次", async () => {
  const s = sharedFixture()
  expect(await s.run()).toBe(s.frame.id)
  const calls = s.call.mock.calls
  expect(calls.filter(([m]) => m === "thread/settings/update")).toEqual([
    ["thread/settings/update", { threadId: s.threadId, effort: "high" }],
  ])
  expect(calls.filter(([m]) => m === "thread/queue/add")).toHaveLength(1)
  expect(s.authorize).toHaveBeenCalledTimes(2)
  const unchanged = sharedFixture()
  unchanged.thread.reasoningEffort = "high"
  expect(await unchanged.run()).toBe(unchanged.frame.id)
  expect(unchanged.sync).not.toHaveBeenCalled()
})

it("未授权、换模型、不支持档位、忙或已有排队时不改设置也不提交", async () => {
  for (const mutate of [
    (s: ReturnType<typeof sharedFixture>) => s.frame.syncedSettings = true,
    (s: ReturnType<typeof sharedFixture>) => s.frame.codexOwner = undefined,
    (s: ReturnType<typeof sharedFixture>) => s.thread.status.type = "active",
    (s: ReturnType<typeof sharedFixture>) => s.thread.status.type = "notLoaded",
    (s: ReturnType<typeof sharedFixture>) => s.thread.model = "other",
    (s: ReturnType<typeof sharedFixture>) => s.frame.thought = "invalid",
    (s: ReturnType<typeof sharedFixture>) => s.options.queue.push({ id: randomUUID() }),
    (s: ReturnType<typeof sharedFixture>) => s.authorize.mockImplementation(() => { throw Error("revoked") }),
  ]) {
    const s = sharedFixture()
    mutate(s)
    await expect(s.run()).rejects.toThrow()
    expect(s.sync).not.toHaveBeenCalled()
    expect(s.call.mock.calls.map(([m]) => m)).not.toContain("thread/queue/add")
  }
})

it("改档后重新核对授权、设置与排队情况，失败时不重发", async () => {
  for (const fail of ["readback", "queue", "revoke", "lost"]) {
    const s = sharedFixture()
    s.sync.mockImplementation(() => {
      if (fail === "lost") throw Error("lost")
      if (fail !== "readback") s.thread.reasoningEffort = "high"
      if (fail === "queue") s.options.queue.push({})
      if (fail === "revoke") s.authorize.mockImplementation(() => { throw Error("revoked") })
    })
    await expect(s.run()).rejects.toThrow()
    expect(s.sync).toHaveBeenCalledOnce()
    expect(s.call.mock.calls.map(([m]) => m)).not.toContain("thread/queue/add")
  }
})

it("isolates 32 concurrent sessions over 50 batches with identical-looking unrelated replies", async () => {
  for (let batch = 0; batch < 50; batch++) {
    const sessions = Array.from({ length: 32 }, fixture)
    for (const [i, s] of sessions.entries()) s.options.turn = () => [sessions[(i + 1) % 32]!.turn, s.turn]
    expect(await Promise.all(sessions.map(s => s.run()))).toEqual(sessions.map(s => s.frame.id))
    for (const s of sessions) {
      expect(s.close).toHaveBeenCalledOnce()
      expect(s.call.mock.calls.filter(([method]) => method === "thread/queue/add")).toHaveLength(1)
    }
  }
}, 15000)

it("waits for a persisted completion even when another reader reports interrupted", async () => {
  const s = fixture()
  let reads = 0
  s.options.turn = () => [++reads === 1 ? { ...s.turn, status: "interrupted", items: [s.user], completedAt: null } : s.turn]
  expect(await s.run()).toBe(s.frame.id)
  expect(reads).toBe(2)
})

it("stops before enqueue on wrong identity, directory, model, revocation or a preexisting queue", async () => {
  for (const mutate of [
    (s: ReturnType<typeof fixture>) => s.thread.id = randomUUID(),
    (s: ReturnType<typeof fixture>) => s.thread.cwd = "/another",
    (s: ReturnType<typeof fixture>) => s.thread.model = "other",
    (s: ReturnType<typeof fixture>) => s.authorize.mockImplementation(() => { throw Error("revoked") }),
    (s: ReturnType<typeof fixture>) => s.options.queue.push({ id: randomUUID() }),
  ]) {
    const s = fixture()
    mutate(s)
    await expect(s.run()).rejects.toThrow()
    expect(s.call.mock.calls.map(([m]) => m)).not.toContain("thread/queue/add")
    expect(s.close).toHaveBeenCalledOnce()
  }
})

it("does not resend uncertain submissions or accept edited or mixed turns", async () => {
  for (const mode of ["lost", "edited", "mixed"]) {
    const s = fixture()
    if (mode === "lost") s.options.lost = true
    if (mode === "edited") s.user.content[0]!.text = "edited"
    if (mode === "mixed") s.turn.items.push(fixture().user)
    await expect(s.run()).rejects.toMatchObject({ code: "codex_desktop_pending", accepted: true })
    expect(s.call.mock.calls.filter(([m]) => m === "thread/queue/add")).toHaveLength(1)
    expect(s.call.mock.calls.map(([m]) => m)).not.toContain("thread/queue/delete")
  }
})

it("withdraws only its own unstarted submission on cancellation", async () => {
  const s = fixture()
  s.options.turn = () => { s.controller.abort(); return [] }
  await expect(s.run()).rejects.toThrow()
  expect(s.call).toHaveBeenLastCalledWith("thread/queue/delete", { threadId: s.threadId, queuedSubmissionId: s.queuedId })
  expect(s.close).toHaveBeenCalledOnce()
})

it("delivers a durable terminal answer while desktop housekeeping delays turn completion", async () => {
  const s = fixture()
  let reads = 0
  s.options.turn = () => {
    const item = { type: "agentMessage", text: "finished", phase: "final_answer", completedAtMs: 100 }
    if (++reads === 1) return [{ ...s.turn, status: "interrupted", items: [s.user, item] }]
    return [s.turn]
  }
  expect(await s.run()).toBe("finished")
  expect(reads).toBe(1)
})

it("never promotes a partial answer or an explicitly interrupted turn to a successful reply", async () => {
  const s = fixture()
  let reads = 0
  s.options.turn = () => {
    const item = { type: "agentMessage", text: "unfinished", phase: reads ? "final_answer" : "partial_answer", completedAtMs: 100 }
    return [{ ...s.turn, status: "interrupted", completedAt: reads++ ? 101 : null, items: [s.user, item] }]
  }
  await expect(s.run()).rejects.toMatchObject({ code: "incomplete" })
  expect(reads).toBe(2)
})

it("keeps a confirmed follow-up queued while the prior desktop turn takes over 45 seconds to finish", async () => {
  const s = fixture()
  let reads = 0
  const now = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(now)
  try {
    s.options.turn = () => {
      if (++reads > 1) return [s.turn]
      s.options.queue.push({ id: s.queuedId, clientUserMessageId: s.frame.id })
      clock.mockReturnValue(now + 46000)
      return []
    }
    expect(await s.run()).toBe(s.frame.id)
    expect(s.call.mock.calls.filter(([method]) => method === "thread/queue/list")).toHaveLength(3)
    expect(s.call.mock.calls.map(([m]) => m)).not.toContain("thread/queue/delete")
  } finally { clock.mockRestore() }
})

it("checks again before submitting when the user starts a turn during preflight", async () => {
  const s = fixture()
  const call = async (method: string, params: Record<string, unknown>) => {
    if (method === "thread/turns/list") s.thread.status.type = "active"
    return s.call(method, params)
  }
  await expect(desktopTurn(async () => ({ call, close: s.close }), s.threadId, s.frame,
    s.controller.signal, s.authorize)).rejects.toMatchObject({ code: "codex_session_busy" })
  expect(s.call.mock.calls.map(([m]) => m)).not.toContain("thread/queue/add")
})

it.each(["active", "unknown"])("never adds a question while the owner thread is %s even when settings match", async status => {
  const s = sharedFixture()
  s.frame.syncedSettings = true
  s.thread.reasoningEffort = "high"
  s.thread.status.type = status
  await expect(s.run()).rejects.toMatchObject({ code: "codex_session_busy" })
  expect(s.call.mock.calls.map(([method]) => method)).not.toContain("thread/queue/add")
})

it.each(["ok","mode","approval","plan","model","effort","nested","missing"] as const)(
  "数字员工桌面代发在入队前核对实时权限、协作模式与选择 %s", async scenario => {
    const s = fixture()
    s.frame.employee = {conversationId:randomUUID(),ownerId:1,agentOwnerId:1,hostId:"mac",agentId:"demo"}
    let reads = 0
    const call: DesktopClient["call"] = async (method,p) => {
      if (method !== "thread/resume") return s.call(method,p)
      expect(p).toEqual({threadId:s.threadId,excludeTurns:true})
      const change = ++reads < 2 ? "ok" : scenario
      if (change === "missing") return {}
      return {thread:s.thread,cwd:s.thread.cwd,model:change==="model"?"other":"m",reasoningEffort:change==="effort"?"low":"max",
        approvalPolicy:change==="approval"?"on-request":"never",sandbox:{type:change==="mode"?"workspaceWrite":"dangerFullAccess"},
        collaborationMode:{mode:change==="plan"?"plan":"default",
          settings:{model:"m",reasoning_effort:change==="nested"?"low":"max"}}}
    }
    const result = desktopTurn(async()=>({call,close:s.close,shared:true}),s.threadId,s.frame,s.controller.signal,s.authorize)
    if (scenario==="ok") await expect(result).resolves.toBe(s.frame.id)
    else await expect(result).rejects.toMatchObject({code:scenario==="plan"?"employee_plan_unavailable":
      scenario==="model"||scenario==="effort"||scenario==="nested"?"codex_desktop_settings":"employee_mode_unavailable"})
    expect(reads).toBe(scenario==="ok"?3:2)
    expect(s.call.mock.calls.filter(([m])=>m==="thread/queue/add")).toHaveLength(scenario==="ok"?1:0)
  })

it.each(["lost", "later", "drift", "revoked"] as const)("持锁续聊 %s 只入队一次，按原消息找回结果并复核执行条件", async scenario => {
  const s = fixture()
  s.frame.employee = {conversationId:randomUUID(),ownerId:1,agentOwnerId:1,hostId:"mac",agentId:"demo"}
  s.turn.items.push({type:"agentMessage",phase:"",text:"unclassified"})
  let sent = false
  const open = vi.fn(async (): Promise<DesktopClient> => ({
    shared: true, close: vi.fn(),
    async call(method,p) {
      if (method === "thread/resume") return {
        thread:s.thread, cwd:s.frame.cwd, model:"m", reasoningEffort:"max",
        approvalPolicy:sent && scenario==="drift" ? "on-request":"never", sandbox:{type:"dangerFullAccess"},
        collaborationMode:{mode:"default",settings:{model:"m",reasoning_effort:"max"}},
      }
      if (method === "thread/turns/list" && sent && scenario === "later" && !p.cursor)
        return {data:[fixture().turn],nextCursor:"older"}
      const res = await s.call(method,p)
      if (method === "thread/queue/add") {
        sent = true
        if (scenario==="lost") throw Error("lost receipt")
        if (scenario==="revoked") s.authorize.mockImplementation(()=>{throw Error("revoked")})
      }
      return res
    },
  }))
  const result = desktopTurn(open,s.threadId,s.frame,s.controller.signal,s.authorize)
  if (scenario==="revoked" || scenario==="drift") await expect(result).rejects.toMatchObject({accepted:true})
  else await expect(result).resolves.toBe(s.frame.id)
  expect(s.call.mock.calls.filter(([m])=>m==="thread/queue/add")).toHaveLength(1)
  if (scenario==="lost") expect(open).toHaveBeenCalledTimes(2)
})

it("不能确认原写入端时等候自然释放，不向其他进程提交，也不重试已接收的请求", async () => {
  const s = fixture(), {signal} = s.controller
  const run = vi.fn(async () => {})
  const inspect = vi.fn(async (): Promise<"free" | "other"> => "free").mockResolvedValueOnce("other")
  expect(await withEmployeeWriter(s.threadId,signal,s.frame.deadline,run,inspect)).toBe(false)
  expect(inspect).toHaveBeenCalledTimes(2)
  await expect(withEmployeeWriter(s.threadId,signal,Date.now()+5500,run,async () => "other"))
    .rejects.toMatchObject({code:"codex_writer_timeout"})
  expect(run).not.toHaveBeenCalled()
  const {AcpError} = await import("../../smbot/src/agent/acp/stdio.js")
  run.mockRejectedValue(new AcpError("codex_session_busy",true))
  await expect(withEmployeeWriter(s.threadId,signal,s.frame.deadline,run,async () => ({socket:"original"})))
    .rejects.toMatchObject({accepted:true})
  expect(run).toHaveBeenCalledOnce()
})

it("桌面仍在工作时等待，空闲后只交给已验证服务，取消后不再连接", async () => {
  const s = fixture()
  const {AcpError} = await import("../../smbot/src/agent/acp/stdio.js")
  const run = vi.fn(async () => {}).mockRejectedValueOnce(new AcpError("codex_session_busy"))
  const inspect = vi.fn(async () => ({socket:"original"}))
  expect(await withEmployeeWriter(s.threadId,s.controller.signal,s.frame.deadline,run,inspect)).toBe(true)
  expect(run).toHaveBeenCalledTimes(2)
  s.controller.abort()
  await expect(withEmployeeWriter(s.threadId,s.controller.signal,s.frame.deadline,run,inspect)).rejects.toThrow()
  expect(inspect).toHaveBeenCalledTimes(2)
})

it("提交竞态中插入的人工轮次不作为平台上下文确认，也不自动重投", async () => {
  const s = fixture()
  s.options.turn = () => [s.turn, fixture().turn]
  await expect(s.run()).rejects.toMatchObject({ accepted: true })
  expect(s.call.mock.calls.filter(([m]) => m === "thread/queue/add")).toHaveLength(1)
})

it("人工在文件扫描期间完成一轮后即使恢复 idle 也不能投递", async () => {
  const s = fixture()
  let changed = false
  const call: DesktopClient["call"] = (method, params) => {
    if (changed && method === "thread/turns/list") return Promise.resolve({ data: [fixture().turn] })
    return s.call(method, params)
  }
  await expect(desktopTurn(async () => ({ call, close: s.close }), s.threadId, s.frame,
    s.controller.signal, s.authorize, undefined, async () => { changed = true }))
    .rejects.toMatchObject({ code: "desktop_history_changed" })
  expect(s.call.mock.calls.some(([m]) => m === "thread/queue/add")).toBe(false)
})

it("does not enqueue over a local message arriving during the last history scan", async () => {
  const s = fixture()
  let scans = 0
  const call = async (method: string, params: Record<string, unknown>) => {
    if (method === "thread/turns/list" && ++scans === 2) s.options.queue.push({ id: randomUUID(), clientUserMessageId: randomUUID() })
    return s.call(method, params)
  }
  await expect(desktopTurn(async () => ({ call, close: s.close }), s.threadId, s.frame,
    s.controller.signal, s.authorize)).rejects.toMatchObject({ code: "codex_session_busy" })
  expect(s.call.mock.calls.map(([method]) => method)).not.toContain("thread/queue/add")
})

it("重启后只读核对原写入端，拒绝人工插入、错目录、缺少终稿、相同文本不同提交", async () => {
  const { recoverDesktopResult } = await import("../src/codex-desktop.js")
  const { nextHead, digestText } = await import("../src/session-control.js")
  const f = fixture()
  const head = nextHead(f.frame.text, "", f.frame.id)
  const call = vi.fn<DesktopClient["call"]>(async method => {
    if (method === "thread/read") return {thread:f.thread}
    if (method === "thread/queue/list") return {data:[],nextCursor:null}
    if (method === "thread/turns/list") return {data:f.options.turn(),nextCursor:null}
    throw Error("unexpected write")
  })
  const recover=()=>recoverDesktopResult({shared:true,call,close:vi.fn()},f.threadId,head,
    digestText(f.frame.cwd),{model:"m",thought:"max"},f.controller.signal)
  f.turn.status="inProgress"
  expect(await recover()).toBeUndefined()
  f.turn.status="completed"
  expect(await recover()).toBe(f.frame.id)
  f.options.turn=()=>[{...f.turn,id:"different"},f.turn]
  await expect(recover()).rejects.toThrow()
  f.options.turn=()=>[{...f.turn,items:[f.user]}]
  await expect(recover()).rejects.toThrow()
  f.options.turn=()=>[f.turn]
  const original = f.user.clientId
  f.user.clientId=randomUUID()
  await expect(recover()).rejects.toThrow()
  f.user.clientId=original
  f.thread.cwd="/other"
  await expect(recover()).rejects.toThrow()
  expect(call.mock.calls.every(([m])=>["thread/read","thread/turns/list","thread/queue/list"].includes(m))).toBe(true)
})

it("中断后用原线程开始新任务，仅提交一次，避免 Codex 暂停消费队列", async () => {
  const s = fixture()
  const previous = { id: "paused", status: "interrupted", completedAt: 100,
    items: [{ type:"userMessage", id:"old", content:[{type:"text",text:"prior"}] }] }
  s.frame.codexLive = true
  s.frame.employee = { ownerId:1, agentOwnerId:1, agentId:"a", hostId:"h", conversationId:randomUUID() }
  let submitted = false
  const call = vi.fn<DesktopClient["call"]>(async (method, params) => {
    if (method === "thread/resume") return { ...s.thread, thread:s.thread, approvalPolicy:"never",
      sandbox:{ type:"dangerFullAccess" }, collaborationMode:{mode:"default",settings:{model:"m",reasoning_effort:"max"}} }
    if (method === "thread/turns/list") return {data:submitted ? [s.turn,previous] : [previous]}
    if (method === "turn/start") {
      submitted = true
      return { turn:s.turn }
    }
    return s.call(method,params)
  })
  const reply = await desktopTurn(async () => ({call,close:s.close,shared:true}), s.threadId, s.frame,
    s.controller.signal, s.authorize, undefined, undefined, nextHead("prior",""))
  expect(reply).toBe(s.frame.id)
  expect(call.mock.calls.filter(([m]) => m === "turn/start" || m === "thread/queue/add"))
    .toEqual([["turn/start", expect.objectContaining({threadId:s.threadId,clientUserMessageId:s.frame.id})]])
})
