import { mkdtempSync, mkdirSync, writeFileSync, rmSync, linkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import * as zlib from "node:zlib"
import { afterEach, expect, it } from "vitest"
import { digestText, nextHead } from "../src/session-control.js"
import { harnessDelta, zcodeSnapshot, zcodeDelta, captureNative, readNative } from "../src/native-recovery.js"
import { turnCommand, turnState } from "../../smbot/src/agent/acp/turn-protocol.js"
import { randomUUID } from "node:crypto"

const roots: string[] = []
function workspace() {
  const root = mkdtempSync(join(tmpdir(), "native-evidence-"))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
})
const serialize = (rows: unknown[]) => rows.map((e) => JSON.stringify(e)).join("\n") + "\n"

it("Codex 原线程、原输入、单轮、最终答复与完成事件必须同时成立", () => {
  const root = workspace(),
    id = randomUUID(),
    turn_id = randomUUID()
  const dir = join(root, ".codex", "sessions", "2026", "12", "01")
  mkdirSync(dir, { recursive: true })
  const path = join(dir, "rollout-test-" + id + ".jsonl")
  const prefix = [{ type: "session_meta", payload: { id, cwd: root } }]
  writeFileSync(path, serialize(prefix))
  const proof = captureNative(root, "codex", id, root, "task")!
  const event = (type: string, payload = {}) => ({
    timestamp: new Date().toISOString(),
    type: "event_msg",
    payload: { type, turn_id, ...payload },
  })
  const start = event("task_started")
  const user = event("item_completed", { item: { type: "UserMessage", content: [{ type: "text", text: "task" }] } })
  const answer = event("item_completed", {
    item: { type: "AgentMessage", phase: "final_answer", content: [{ type: "Text", text: "done" }] },
  })
  const end = event("task_complete", { last_agent_message: "done" })
  const read = (...rows: unknown[]) => {
    writeFileSync(path, serialize([...prefix, ...rows]))
    return readNative(root, "codex", id, proof)
  }
  expect(read(start, user, answer, end)).toBe("done")
  expect(read(start, user, answer)).toBeUndefined()
  expect(read(start, user, answer, event("turn_aborted"), end)).toBeUndefined()
  expect(read(start, event("user_message", { message: "wrong" }), answer, end)).toBeUndefined()
  expect(read(start, user, answer, event("task_complete", { last_agent_message: "forged" }))).toBeUndefined()
  expect(read(start, user, answer, end, start)).toBeUndefined()
  expect(
    read(start, user, answer, event("task_complete", { turn_id: "other", last_agent_message: "done" })),
  ).toBeUndefined()
  expect(readNative(root, "codex", "../" + id, proof)).toBeUndefined()
  expect(readNative(root, "codex", randomUUID(), proof)).toBeUndefined()
  expect(readNative(root, "deepseek", id, proof)).toBeUndefined()
  prefix.push({ type: "changed", payload: { id, cwd: root } })
  prefix.reverse()
  expect(() => read(start, user, answer, end)).toThrow()
  linkSync(path, join(root, "duplicate"))
  expect(() => readNative(root, "codex", id, proof)).toThrow("unsafe")
})

it.skipIf(!zlib.zstdCompressSync)("Harness v4 只取原事件序列之后的最终答复，拒绝截断、改写、工具输出与子任务", () => {
  const root = workspace(),
    id = randomUUID()
  const dir = join(root, "sessions", "project", id)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, "session.v4.jsonl.zstd")
  const proof = captureNative(root, "deepseek", id, root, "question", 1)!
  expect(proof).not.toContain("question")
  expect(proof).not.toContain(root)
  const header = { type: "session", version: 4, id, cwd: root, delegationDepth: 0 }
  const events = [
    { type: "turn/end", data: {} },
    { type: "turn/start", data: { turn: 1 } },
    { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "question" }] } },
    { type: "step/start", data: { step: 1, turn: 1 } },
    {
      type: "assistant/message",
      data: {
        turn: 1,
        step: 1,
        message: {
          role: "assistant",
          content: [
            { type: "reasoning", text: "private" },
            { type: "text", text: "done" },
          ],
        },
      },
    },
    { type: "step/end", data: { turn: 1, step: 1 } },
    { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
  ].map((e, seq) => ({ ...e, seq, time: Date.now() }))
  const read = (rows: unknown[]) => {
    writeFileSync(path, zlib.zstdCompressSync(serialize([header, ...rows])))
    return readNative(root, "deepseek", id, proof)
  }
  expect(read(events)).toBe("done")
  expect(read(events.slice(0, -1))).toBeUndefined()
  expect(read([...events, events[1]])).toBeUndefined()
  expect(read(events.filter((e) => e.seq !== 2))).toBeUndefined()
  expect(
    read([...events.slice(0, -1), { ...events.at(-1), data: { turn: 1, reason: { kind: "aborted" } } }]),
  ).toBeUndefined()
  expect(read(events.map((e) => (e.seq === 4 ? { ...e, type: "tool/result" } : e)))).toBeUndefined()
  header.delegationDepth = 1
  expect(read(events)).toBeUndefined()
  writeFileSync(path, "corrupt")
  expect(() => readNative(root, "deepseek", id, proof)).toThrow()
})

it("ZCode 校验原生轮次、空闲、用户父消息、终止原因和会话归属，证据读取不改变数据库", () => {
  const root = workspace(),
    dir = join(root, ".zcode", "cli", "db")
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, "db.sqlite"))
  try {
    db.exec(`
      CREATE TABLE session(id,directory,parent_id,time_deleted,time_archived);
      CREATE TABLE turn_usage(session_id,turn_id,started_at,completed_at,status,cancelled_by_user,error_type,user_message_id);
      CREATE TABLE message(session_id,id,sequence,data);
      CREATE TABLE part(session_id,message_id,sequence,data);
      CREATE TABLE session_runtime_presence(session_id);
      INSERT INTO message VALUES('s','u',1,'{"role":"user"}'),('s','a',2,'{"role":"assistant","mode":"yolo","parentID":"u","finish":"stop"}');
      INSERT INTO part VALUES('s','u',1,'{"type":"text","text":"input"}'),('s','a',2,'{"type":"text","text":"answer"}');`)
    db.prepare("INSERT INTO session VALUES('s',?,NULL,NULL,NULL)").run(root)
    const proof = captureNative(root, "zcode", "s", root, "input")!
    const read = () => readNative(root, "zcode", "s", proof)
    db.prepare("INSERT INTO turn_usage VALUES('s','turn',?,?, 'completed',0,NULL,'u')").run(Date.now(), Date.now())
    expect(read()).toBe("answer")
    const head = nextHead("input", "")
    const mirror = () => zcodeDelta(join(root, ".zcode"), "s", root, head)
    expect(mirror()).toBeUndefined()
    db.exec(`
      INSERT INTO message VALUES('s','human',3,'{"role":"user"}'),('s','hidden',4,'{"role":"user","synthetic":true}'),
        ('s','bot',5,'{"role":"assistant","parentID":"human","finish":"stop"}');
      INSERT INTO part VALUES('s','human',1,'{"type":"text","text":"visible"}'),('s','hidden',1,'{"type":"text","text":"private"}'),
        ('s','bot',1,'{"type":"reasoning","text":"secret"}'),('s','bot',2,'{"type":"text","text":"public"}');`)
    expect(mirror).toThrow()
    db.exec("INSERT INTO turn_usage VALUES('s','two',1,2,'completed',0,NULL,'human')")
    expect(mirror()).toEqual({ question: "visible", answer: "public", next: nextHead("visible", head.chain!) })
    db.exec("UPDATE message SET data=json_set(data,'$.parentID','other') WHERE id='bot'")
    expect(mirror).toThrow()
    db.exec(
      "DELETE FROM message WHERE sequence>2; DELETE FROM part WHERE message_id IN ('human','hidden','bot'); DELETE FROM turn_usage WHERE turn_id='two'",
    )
    db.exec("INSERT INTO session_runtime_presence VALUES('s')")
    expect(read()).toBeUndefined()
    db.exec("DELETE FROM session_runtime_presence; UPDATE turn_usage SET cancelled_by_user=1")
    expect(read()).toBeUndefined()
    db.exec(
      "UPDATE turn_usage SET cancelled_by_user=0; UPDATE message SET data=json_set(data,'$.parentID','other') WHERE id='a'",
    )
    expect(read()).toBeUndefined()
    db.exec("UPDATE message SET data=json_set(data,'$.parentID','u') WHERE id='a'; UPDATE session SET time_archived=1")
    expect(() => read()).toThrow()
    expect(db.prepare("SELECT time_archived FROM session").get()?.time_archived).toBe(1)
  } finally {
    db.close()
  }
})

it("恢复请求不接受旧协议、无代次或带终态正文的伪造预备状态", () => {
  const key = { id: randomUUID(), scope: "f".repeat(64) }
  const state = {
    t: "turn.state",
    ...key,
    seq: 2,
    generation: 1,
    queued: true,
    status: "running",
    text: "",
    recovery: "ready",
  }
  expect(turnState.safeParse(state).success).toBe(true)
  for (const change of [
    { status: "complete" },
    { text: "done" },
    { generation: undefined },
    { stop: "pending" },
    { queued: false },
  ])
    expect(turnState.safeParse({ ...state, ...change }).success).toBe(false)
  const start = {
    t: "turn.start",
    ...key,
    preset: "codex",
    text: "go",
    history: "",
    required: false,
    deadline: Date.now() + 1000,
    cwd: "/tmp",
  }
  expect(turnCommand.safeParse(start).success).toBe(true)
  expect(turnCommand.safeParse({ ...start, resumeSeq: 1 }).success).toBe(false)
  expect(turnCommand.safeParse({ ...start, recoverable: true }).success).toBe(false)
})

it.skipIf(!zlib.zstdCompressSync)("Harness desktop delta requires original cursor and complete visible text", () => {
  const root = workspace(),
    id = randomUUID(),
    dir = join(root, "sessions", "project", id)
  mkdirSync(dir, { recursive: true })
  const header = { type: "session", id, version: 4, cwd: root, delegationDepth: 0 }
  const turn = (turn: number, text: string) => [
    { type: "turn/start", data: { turn } },
    { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text }] } },
    {
      type: "user/message",
      data: { source: { kind: "runtime-context" }, content: [{ type: "text", text: "hidden" }] },
    },
    {
      type: "assistant/message",
      data: {
        turn,
        step: 1,
        message: {
          role: "assistant",
          content: [
            { type: "reasoning", text: "secret" },
            { type: "text", text: "reply" },
          ],
        },
      },
    },
    { type: "turn/end", data: { turn, reason: { kind: "completed" } } },
  ]
  const entries = [...turn(1, "initial"), ...turn(2, "visible")].map((v, seq) => ({ ...v, seq }))
  const head = {
    digest: digestText("initial"),
    client: null,
    event: digestText(JSON.stringify([id, 2, entries[2]!.type, entries[2]!.data])),
  }
  const read = (rows: unknown[]) => {
    writeFileSync(join(dir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(serialize([header, ...rows])))
    return harnessDelta(root, id, root, head)
  }
  expect(read(entries.slice(0, 5))).toBeUndefined()
  expect(()=>read([...entries.slice(0,5),{type:"agent/inbox/spliced",seq:5,data:{
    target:"next-step",start:0,inserted:[{id:"local-only"}]}}])).toThrow()
  expect(read(entries)).toMatchObject({ question: "visible", answer: "reply" })
  writeFileSync(join(dir,"session.v4.jsonl.zstd"), Buffer.concat([header,...entries].map(e=>zlib.zstdCompressSync(JSON.stringify(e)+"\n"))))
  expect(harnessDelta(root,id,root,head)).toMatchObject({question:"visible",answer:"reply"})
  expect(() => read(entries.slice(0, -1))).toThrow()
  expect(() => read(entries.filter((e) => e.seq !== 7))).toThrow()
  expect(() => read(entries.map((e) => (e.seq === 2 ? { ...e, data: {} } : e)))).toThrow()
  expect(() => read(entries.map((e) => (e.seq === 8 ? { ...e, type: "tool/result" } : e)))).toThrow()
})
it("ZCode mirrors an active native turn, groups promoted guides and blocks new writes while another runtime is present", () => {
  const root = workspace(),
    dir = join(root, "cli", "db")
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, "db.sqlite"))
  try {
    db.exec(`CREATE TABLE session(id,directory,parent_id,time_deleted,time_archived);
   CREATE TABLE turn_usage(session_id,turn_id,status,cancelled_by_user,error_type,user_message_id,completed_at);
   CREATE TABLE message(session_id,id,sequence,data);
   CREATE TABLE part(session_id,message_id,sequence,data);
   CREATE TABLE session_runtime_presence(session_id,process_id);
   CREATE TABLE session_input(id,session_id,delivery,status,promoted_message_id,payload,admitted_sequence);
   INSERT INTO message VALUES('s','a',1,'{"role":"user"}'),('s','b',2,'{"role":"user"}');
   INSERT INTO part VALUES('s','a',1,'{"type":"text","text":"first"}'),('s','b',1,'{"type":"text","text":"new"}');
   INSERT INTO turn_usage VALUES('s','t1','completed',0,NULL,'a',1),('s','t2','running',0,NULL,'b',NULL);
   INSERT INTO session_runtime_presence VALUES('s',123);
   INSERT INTO session_input VALUES('i','s','guide','admitted',NULL,'{"text":"add"}',1);`)
    db.prepare("INSERT INTO session VALUES('s',?,NULL,NULL,NULL)").run(root)
    const head = nextHead("first", "")
    const read = () => zcodeSnapshot(root, "s", root, head)
    expect(read().busy).toBe(true)
    db.exec(`INSERT INTO message VALUES('s','preview',3,'{"role":"assistant","parentID":"b"}');
     INSERT INTO part VALUES('s','preview',1,'{"type":"reasoning","text":"hidden"}'),
       ('s','preview',2,'{"type":"text","text":"public"}');`)
    expect(read().live?.preview).toBe("public")
    expect(JSON.stringify(read().live)).not.toContain("hidden")
    db.exec("DELETE FROM message WHERE id='preview'; DELETE FROM part WHERE message_id='preview'")
    expect(read().live?.inputs.map((v) => v.text)).toEqual(["new", "add"])
    db.exec(`UPDATE session_input SET status='promoted', promoted_message_id='c';
     INSERT INTO message VALUES('s','c',3,'{"role":"user"}'),('s','d',4,'{"role":"assistant","parentID":"c","finish":"stop"}');
     INSERT INTO part VALUES('s','c',1,'{"type":"text","text":"add"}'),('s','d',1,'{"type":"text","text":"final"}');
     UPDATE turn_usage SET status='completed',completed_at=2 WHERE turn_id='t2';`)
    const view = read()
    expect(view.delta).toMatchObject({ question: "new", additions: [{ text: "add" }], answer: "final" })
    expect(zcodeSnapshot(root, "s", root, view.delta!.next).delta).toBeUndefined()
    expect(() => zcodeSnapshot(root, "s", "/other", head)).toThrow()
    db.exec("UPDATE turn_usage SET status='cancelled',cancelled_by_user=1 WHERE turn_id='t2'")
    expect(read().delta).toMatchObject({ question: "new", outcome: "interrupted", answer: "已中断" })
    db.exec("UPDATE part SET data='{}' WHERE message_id='c'")
    expect(read).toThrow()
  } finally {
    db.close()
  }
})
