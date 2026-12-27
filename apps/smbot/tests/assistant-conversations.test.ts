import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, onTestFinished } from "vitest"
import { activate, conversations, rotate } from "../src/personal-assistant/conversations.js"
import { History } from "../src/personal-assistant/history.js"
import { space, type Workspace } from "../src/personal-assistant/workspace.js"
import { ModelStorage } from "../src/model-config/storage.js"

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "conversation-pages-"))
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }))
  const history = new History(dir, 1)
  const store = new ModelStorage(dir)
  const doc: Workspace = {
    version: 2, revision: 1, rooms: [], files: [], model: "", modelRevision: 0, memory: "",
    memories: [{ source: "member", text: "长期偏好", paused: true, scope: "项目" }],
  }
  store.write(1, doc)
  return { dir, history, store, doc }
}

it("keeps every room reachable across multiple pages and a failed publication, including the pinned main room", () => {
  const { history, store, doc } = fixture()
  for (let n = 0; n < 103; n++) {
    const id = randomUUID()
    doc.main ??= id
    doc.rooms.unshift({ id, title: "项目" + n, messages: [{ role: "assistant", text: "批复" + n }] })
    rotate(doc, history)
  }
  store.write(1, doc)
  const restored = space.parse(store.read(1))
  const a = conversations(restored, history)
  const b = conversations(restored, history, "", a.next)
  const c = conversations(restored, history, "", b.next)
  expect([a.items.length, b.items.length, c.items.length]).toEqual([40, 40, 23])
  expect(c.next).toBeUndefined()
  expect([...a.items, ...b.items, ...c.items].map(i => i.title)).toEqual([
    "项目0", ...Array.from({ length: 102 }, (_, i) => "项目" + (102 - i)),
  ])
  const old = c.items.at(-1)!
  activate(restored, history, old.id)
  restored.rooms[0]!.messages[0]!.text = "未提交"
  rotate(restored, history, old.id)
  const previous = space.parse(store.read(1))
  activate(previous, history, old.id)
  expect(previous.rooms[0]?.messages[0]?.text).toBe("批复1")
  expect(previous.memories).toEqual(doc.memories)
})

it("rotates by bytes before 40, resumes a search within encrypted segments, and fails closed on damage", () => {
  const { dir, history, doc } = fixture()
  const id = randomUUID()
  const old: Workspace["rooms"][number] = { id, title: "长会话", messages: [] }
  for (let i = 0; i < 44; i++) {
    old.messages.push(...Array.from({ length: 66 - old.messages.length }, () => ({ role: "user" as const, text: "问" })))
    if (!i) old.messages[0]!.text = "原记录"
    history.compact(old)
  }
  doc.rooms = [{ id: randomUUID(), title: "新会话", messages: [] }, old]
  rotate(doc, history, undefined, 512)
  expect(doc.archive).toEqual([id])
  const start = conversations(doc, history, "原记录")
  expect(start.items).toEqual([])
  expect(start.next?.page).toBeGreaterThan(0)
  expect(conversations(doc, history, "原记录", start.next).items).toMatchObject([{ id, page: 1 }])
  writeFileSync(join(dir, "history", "1", id, "1025.enc"), "broken")
  expect(() => activate(doc, history, id)).toThrow()
  expect(doc.archive).toEqual([id])
  expect(doc.rooms).toHaveLength(1)
})
