import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, onTestFinished } from "vitest"
import { History } from "../src/personal-assistant/history.js"
import { originalFile, reportInput, reportSource, ReportInputs } from "../src/personal-assistant/report-source.js"
import type { Workspace } from "../src/personal-assistant/workspace.js"

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "report-input-"))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const history = new History(root, 1)
  const id = randomUUID()
  const item = { id, series: id, room: randomUUID(), request: randomUUID(), version: 1, text: "# Report", name: "Report.md" }
  const doc: Workspace = {
    version: 2, revision: 2, model: "", modelRevision: 1, memory: "", owner: "member",
    files: [{ name: item.name, text: item.text }], rooms: [{ id: item.room, title: "Report", messages: [] }],
  }
  return { history, item, doc, inputs: new ReportInputs(root, 1) }
}

it("resolves a paged turn in an archived room, keeping only accessible selected pages", () => {
  const { history, item, doc } = fixture()
  const pdf = { id: randomUUID(), name: "Report.pdf", size: 17 }
  doc.media = [pdf]
  const room = doc.rooms[0]!
  room.messages.push({ role: "user", text: "selected", attachments: [pdf.id], excerpts: [{ id: pdf.id, pages: [2, 4] }] },
    { role: "assistant", text: "ok", requestId: item.request, outcome: { goal: "fulfilled", effect: "none", evidence: "artifact" } })
  for (let i = 0; i < 150; i++) {
    room.messages.push({ role: "user", text: "another question" }, { role: "assistant", text: "later" })
    history.compact(room)
  }
  history.archive(room)
  doc.archive = [room.id]
  doc.rooms = []
  const read = (before?: number) => reportSource(doc, [item], item, undefined, history, () => undefined, before)
  const page = read()
  expect(page.next).toBeGreaterThan(0)
  expect(read(page.next)).toMatchObject({ origin: { room: room.id, page: 1, index: 0 }, question: "selected",
    attachments: [{ id: pdf.id, name: pdf.name, pages: [2, 4] }] })
  doc.media = []
  expect(reportSource(doc, [item], item, reportInput(item.id, 0), history, () => undefined))
    .toMatchObject({ question: "selected", unavailable: true, attachments: [] })
  doc.archive = []
  expect(read()).toEqual({ unavailable: true })
})

it("rejects another owner, a changed file, and a removed edition without disclosing archived content", () => {
  const { item, doc, inputs } = fixture()
  const file = { name: "plan.csv", text: "private" }
  doc.files.push(file)
  inputs.reconcile(doc, [item], reportInput(item.id, 0, file))
  const saved = inputs.find(doc, item.id)
  expect(JSON.stringify(saved)).not.toContain("private")
  expect(originalFile(doc, [item], saved?.file)).toEqual(file)
  expect(inputs.find({ ...doc, owner: "other" }, item.id)).toBeUndefined()
  file.text = "different"
  expect(originalFile(doc, [item], saved?.file)).toBeUndefined()
  inputs.reconcile(doc, [])
  expect(inputs.find(doc, item.id)).toBeUndefined()
})
