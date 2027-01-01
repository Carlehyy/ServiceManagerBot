import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { expect, it } from "vitest"
import { SessionControl, following, nextHead } from "../src/session-control.js"
import { sessionState } from "../../smbot/src/agent/acp/turn-protocol.js"

it("reconciles a lost pair receipt from hashes alone without ever clearing an in-flight submission", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec(
      "CREATE TABLE bindings(scope TEXT PRIMARY KEY,native TEXT); CREATE TABLE desktop_heads(scope TEXT PRIMARY KEY,digest TEXT,client TEXT); INSERT INTO bindings VALUES('s','n')",
    )
    const ctl = new SessionControl(db),
      cursor = { revision: randomUUID() }
    const head = nextHead("platform", "")
    ctl.submit("s", "n", "start")
    ctl.invalidate("s")
    expect(ctl.frozenCodexHead("s", "n")).toBeUndefined()
    expect(() => ctl.resume("s", "n", cursor)).toThrow()
    ctl.confirm("s", "n", "start", head, () => true)
    ctl.invalidate("s")
    expect(ctl.frozenCodexHead("s", "n")).toEqual(head)
    expect(ctl.frozenCodexHead("s", "wrong")).toBeUndefined()
    expect(() => ctl.restoreCodexHead("s", "n", nextHead("rewrite", ""))).toThrow()
    const delta = following(head, [{ question: "platform" }, { question: "local-secret", answer: "private-answer" }])!
    const pair = ctl.offer("s", "n", head, delta)
    expect(ctl.frozenCodexHead("s", "n")).toBeUndefined()
    expect(() => ctl.restoreCodexHead("s", "n", head)).toThrow()
    expect(JSON.stringify(db.prepare("SELECT * FROM desktop_sync").all())).not.toMatch(/local-secret|private-answer/)
    const restarted = new SessionControl(db)
    expect(restarted.resume("s", "n", cursor)).toEqual(head)
    expect(restarted.offer("s", "n", head, delta)).toEqual(pair)
    expect(() => restarted.offer("s", "n", head, { ...delta, answer: "edit" })).toThrow()
    expect(() => restarted.submit("s", "n", "send", head)).toThrow()
    expect(() => restarted.resume("s", "wrong", { ...cursor, ack: pair.id })).toThrow()
    expect(() => restarted.resume("s", "n", { ...cursor, ack: randomUUID() })).toThrow()
    expect(restarted.resume("s", "n", { ...cursor, ack: pair.id })).toEqual(delta.next)
    expect(() => restarted.resume("s", "n", cursor)).toThrow()
    restarted.submit("s", "n", "send", delta.next)
    expect(() => restarted.resume("s", "n", { ...cursor, ack: pair.id })).toThrow()
  } finally {
    db.close()
  }
})

it("requires the exact user prefix and one complete reply, including repeated identical inputs", () => {
  const base = nextHead("same", nextHead("first", "").chain!, "writer")
  const past = [{ question: "first" }, { question: "same", client: "writer" }]
  const more = { question: "same", answer: "second" }
  expect(following(base, past)).toBeUndefined()
  expect(following(base, [...past, more, { ...more, answer: "third" }])?.answer).toBe("second")
  expect(() => following(base, [{ question: "rewrite" }, ...past.slice(1), more])).toThrow()
  expect(() => following(base, [past[0]!, { question: "same" }, more])).toThrow()
  expect(() => following(base, [...past, { question: "partial" }])).toThrow()
})

it("drops oversized, malformed and control-bearing mirror payloads", () => {
  const frame = { t: "session.state", scope: "a".repeat(64), id: randomUUID(), state: "changed", reason: "syncing" }
  const pair = { id: randomUUID(), question: "user", answer: "reply" }
  expect(sessionState.safeParse({ ...frame, pair }).success).toBe(true)
  for (const bad of [
    { tool: "run" },
    { answer: "\0" },
    { question: " " },
    { id: "bad" },
    { answer: "a".repeat(65537) },
    { answer: "汉".repeat(65536) },
  ])
    expect(sessionState.safeParse({ ...frame, pair: { ...pair, ...bad } }).success).toBe(false)
  expect(sessionState.safeParse({ ...frame, pair, state: "ready" }).success).toBe(false)
})
