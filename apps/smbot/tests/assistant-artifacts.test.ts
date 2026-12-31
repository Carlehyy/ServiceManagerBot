import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, onTestFinished } from "vitest"
import { Artifacts, fileBlocks } from "../src/personal-assistant/artifacts.js"
import { ModelStorage } from "../src/model-config/storage.js"
import { space, type Workspace } from "../src/personal-assistant/workspace.js"

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "personal-files-"))
  onTestFinished(() => rmSync(root, { recursive:true, force:true }))
  const id = randomUUID()
  const doc: Workspace = { version:2, owner:"demo", revision:1, model:"", modelRevision:1, memory:"",
    files:[], rooms:[{id, title:"合成会话", messages:[]}] }
  const file = { name:"交付.tsv", text:"日期\t数量" }
  const store = new Artifacts(root, 1)
  const request = randomUUID()
  const reply = { role:"assistant", requestId:request, text:"正文",
    outcome:{ goal:"fulfilled", evidence:"artifact", effect:"none" } } as const
  return { doc, file, store, root, id, request, reply }
}

it("does not publish a staged version until the matching successful reply commits", () => {
  const { doc, file, store, root, id, request, reply } = fixture()
  const initial = structuredClone(doc)
  store.prepare(doc, id, request, file)
  const reopened = new Artifacts(root, 1)
  expect(reopened.list(initial)).toEqual([])
  doc.revision++
  const room = doc.rooms[0]!
  room.messages.push({ ...reply, outcome:{ goal:"interrupted", evidence:"none", effect:"none" } })
  expect(reopened.list(doc)).toEqual([])
  room.messages = [reply]
  expect(reopened.list(doc)).toMatchObject([{ request, version:1 }])
  reopened.reconcile(doc)
  expect(space.parse(doc)).toEqual(doc)
  expect(new Artifacts(root,2).list(doc)).toEqual([])
  expect(store.list({ ...doc, owner:"different" })).toEqual([])
  expect(store.list({ ...doc, rooms:[], archive:[id] })).toHaveLength(1)
  expect(store.list({ ...doc, rooms:[] })).toEqual([])
  expect(store.revision(doc,id,"再增加一行")?.request).toBe(request)
  expect(store.revision(doc,id,"改为输出另一份.tsv 文件")).toBeUndefined()
  expect(store.revision(doc,randomUUID(),"修改上一份文件")).toBeUndefined()
  expect(store.revision(doc,id,"不要修改上一份文件")).toBeUndefined()
  expect(() => store.prepare(doc, id, randomUUID(), { ...file, text:"覆盖" })).toThrow(/重名/)
  expect(doc.files[0]).toEqual(file)
})

it("retains original text and hides inaccessible or unknown snapshots", () => {
  const { doc, file, store, root, id, request, reply } = fixture()
  new ModelStorage(join(root, "artifacts")).write(1, { version:99, items:[file] })
  const items = store.list(doc)
  expect(items).toEqual([])
  expect(fileBlocks(items,id,reply)).toMatchObject({ text:"正文" })
  expect(() => store.prepare(doc, id, request, file)).toThrow()
  expect(doc.files).toEqual([])
})

it("folds only duplicate file text, preserving warnings and the original body", () => {
  const { file, id, request, reply } = fixture()
  const items = [{ ...file, id: randomUUID(), series: randomUUID(), version: 1, room: id, request }]
  const fenced = ["```tsv", file.text, "```"].join("\n")
  for (const text of [file.text, fenced]) {
    expect(fileBlocks(items, id, { ...reply, text })).toMatchObject({ text, duplicateArtifact: true })
  }
  for (const text of ["注意，数据不完整。\n" + fenced, file.text + "\n附注"]) {
    expect(fileBlocks(items, id, { ...reply, text })).not.toMatchObject({ duplicateArtifact: true })
  }
  expect(fileBlocks(items, randomUUID(), { ...reply, text: file.text })).not.toMatchObject({ duplicateArtifact: true })
})
