import { randomBytes } from "node:crypto"
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ModelStorage } from "../src/model-config/storage.js"

describe("model configuration storage", () => {
  let directory: string
  let store: ModelStorage
  const file = (name: string) => path.join(directory, name)
  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "model-config-"))
    store = new ModelStorage(directory)
  })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  it("encrypts the complete account document and reopens after restart", () => {
    expect(store.read(1)).toBeUndefined()
    const doc = { name: "对话模型", value: randomBytes(24).toString("hex") }
    store.write(1, doc)
    const first = readFileSync(file("1.enc"), "utf8")
    expect(first).not.toContain(doc.value)
    expect(Buffer.from(first, "base64").includes(doc.value)).toBe(false)
    expect(store.read(2)).toBeUndefined()
    store.write(1, doc)
    expect(readFileSync(file("1.enc"), "utf8")).not.toEqual(first)
    expect(new ModelStorage(directory).read(1)).toEqual(doc)
    if (process.platform !== "win32") {
      for (const name of ["master.key", "1.enc"]) expect(statSync(file(name)).mode & 0o777).toBe(0o600)
    }
  })

  it("refuses swapped or modified ciphertext and preserves the original on write failure", () => {
    store.write(1, { n: 1 })
    copyFileSync(file("1.enc"), file("2.enc"))
    expect(() => store.read(2)).toThrow("model_storage_unavailable")
    const data = Buffer.from(readFileSync(file("1.enc"), "utf8"), "base64")
    data[0] = data[0]! ^ 1
    writeFileSync(file("1.enc"), data.toString("base64"))
    expect(() => store.read(1)).toThrow("model_storage_unavailable")
    expect(() => store.write(1, {})).toThrow("model_storage_unavailable")
    expect(readFileSync(file("1.enc"), "utf8")).toEqual(data.toString("base64"))
  })

  it("never regenerates a lost key, including for another account after restart", () => {
    store.write(1, { n: 1 })
    const original = readFileSync(file("master.key"))
    rmSync(file("master.key"))
    expect(() => store.read(1)).toThrow("model_storage_unavailable")
    expect(() => new ModelStorage(directory).write(2, {})).toThrow("model_storage_unavailable")
    expect(statSync(file("master.key"), { throwIfNoEntry: false })).toBeUndefined()
    writeFileSync(file("master.key"), randomBytes(32))
    expect(() => store.write(1, {})).toThrow("model_storage_unavailable")
    writeFileSync(file("master.key"), original)
    expect(store.read(1)).toEqual({ n: 1 })
  })

  it("bounds UTF-8 bytes and requires a positive account ID", () => {
    expect(() => store.write(0, {})).toThrow("model_storage_unavailable")
    const edge = "a".repeat(2 * 1024 * 1024 - 2)
    store.write(1, edge)
    expect(() => store.write(1, edge + "中")).toThrow("model_storage_unavailable")
    expect(store.read(1)).toBe(edge)
  })
})
