import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, onTestFinished } from "vitest"
import { AttachmentStore } from "../src/personal-assistant/attachments.js"
import { requestBinding } from "../src/personal-assistant/harness.js"
import { documentContext } from "../src/personal-assistant/context.js"

it("restricts the model payload and binds each request to the chosen document pages", () => {
  const data = { text: "核对", model: "test", modelRevision: 1 }
  const id = randomUUID()
  const binding = (ref: string, page: number, text: string) =>
    requestBinding({ ...data, documents: [{ id: ref, pages: [{ page, text }] }] })
  const first = binding(id, 2, "示例")
  expect(first).toBe(binding(id, 2, "示例"))
  expect(first).not.toBe(binding(id, 1, "示例"))
  expect(first).not.toBe(binding(id, 2, "改写"))
  expect(first).not.toBe(binding(randomUUID(), 2, "示例"))
  const context = documentContext([{ name: "图片.jpg" }, { name: "文档.pdf", pages: [{ page: 2, text: "示例" }] }])
  expect(context.text).toBe("图片.jpg（仅预览，未读取内容）\n\n文档.pdf\n第 2 页\n示例")
})

it("rejects interchanged encrypted chunks and access by another member", () => {
  const root = mkdtempSync(join(tmpdir(), "attachment-test-"))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const store = new AttachmentStore(root, 1)
  const data = Buffer.from("private data ".repeat(90000))
  const item = store.put("私有.pdf", data)
  const chunk = (i: number) => join(root, "attachments", item.id, i + ".enc")
  expect(readFileSync(chunk(0), "utf8")).not.toContain(data.toString("base64").slice(0, 100))
  expect(store.get(item).equals(data)).toBe(true)
  expect(() => new AttachmentStore(root, 2).get(item)).toThrow()
  writeFileSync(chunk(1), readFileSync(chunk(0)))
  expect(() => store.get(item)).toThrow()
  store.remove(item)
  expect(() => store.get(item)).toThrow()
})
