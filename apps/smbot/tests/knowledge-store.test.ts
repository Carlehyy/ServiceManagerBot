import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  KNOWLEDGE_STORE_MAX_BYTES, MAX_GRANTS, MAX_PRIVATE_LIBRARIES, MAX_SHARED_LIBRARIES, KnowledgeStore, KnowledgeStoreError,
  type Library, type PrivateLibrary, type SharedLibrary,
} from "../src/knowledge/store.js"

// The registry counts its two kinds against separate quotas. Synthetic rows only: no account, upstream or gateway.
const BINDING = "0".repeat(64)
const TOP = Number.MAX_SAFE_INTEGER
// An assigned character encoded in 4 UTF-8 bytes: the widest input the text limits admit.
const WIDE = "\u{20000}"
// Outside both owner ranges the generators below produce.
const NEW_OWNER = 5_000_000_000
const dirs: string[] = []

afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }) })

/** A valid row with small fields, or with `wide` every field at the widest value the parser accepts. */
function privateRow(index: number, wide = false): PrivateLibrary {
  return { id: randomUUID(), kind: "private", name: wide ? WIDE.repeat(80) : "我的知识库", description: wide ? WIDE.repeat(240) : "", revision: wide ? TOP : 1, grants: wide ? Array.from({ length: MAX_GRANTS }, (_, i) => ({ userId: TOP - 1000 - i, access: "manage" as const })) : [], ownerId: wide ? TOP - index : index + 1,
    upstreamId: wide ? `p${index}`.padEnd(128, "a") : `p${index}` }
}

function sharedRow(index: number, wide = false): SharedLibrary {
  return { id: randomUUID(), kind: "shared", upstreamId: wide ? `s${index}`.padEnd(128, "a") : `s${index}`,
    // Names must stay distinct, so the first code point carries the index.
    name: wide ? String.fromCodePoint(0x20000 + index) + WIDE.repeat(79) : `库${index}`,
    description: wide ? WIDE.repeat(240) : "", revision: wide ? TOP : 1,
    grants: wide ? Array.from({ length: MAX_GRANTS }, (_, grant) => ({ userId: TOP - grant, access: "manage" as const })) : [] }
}

const privateRows = (count: number, wide = false): Library[] => Array.from({ length: count }, (_, index) => privateRow(index, wide))
const sharedRows = (count: number, wide = false): Library[] => Array.from({ length: count }, (_, index) => sharedRow(index, wide))

function seeded(libraries: Library[]) {
  const dir = mkdtempSync(path.join(tmpdir(), "smbot-knowledge-store-"))
  dirs.push(dir)
  const file = path.join(dir, "libraries.json")
  writeFileSync(file, JSON.stringify({ version: 1, workspaceBinding: BINDING, libraries }))
  return { store: new KnowledgeStore(file), file }
}

/** The store's refusal code, or a description of whatever else happened instead. */
function outcome(run: () => unknown): string {
  try { run(); return "accepted" } catch (error) { return error instanceof KnowledgeStoreError ? error.code : `unexpected ${String(error)}` }
}

it("preserves old rows, reloads typed libraries and refuses a corrupted category", () => {
  const legacy = privateRow(1)
  const { store, file } = seeded([legacy])
  const row = store.reservePrivate(NEW_OWNER, "值班", "", "操作流程")
  store.complete(row.id, "upstream-new")
  const reopened = new KnowledgeStore(file)
  expect(reopened.read()).toEqual([legacy, { ...row, category: "操作流程", upstreamId: "upstream-new" }])
  writeFileSync(file, readFileSync(file, "utf8").replace("操作流程", "非法类型"))
  expect(outcome(() => reopened.read())).toBe("knowledge_unavailable")
})

describe("knowledge registry quotas are partitioned by kind", () => {
  it("lets an administrator fill the shared quota while every private slot is taken, then refuses the next shared library", () => {
    const { store, file } = seeded(privateRows(MAX_PRIVATE_LIBRARIES))
    for (let index = 0; index < MAX_SHARED_LIBRARIES; index++) {
      expect(store.reserveShared(`库${index}`, "", [])).toMatchObject({ kind: "shared", upstreamId: null, revision: 1, grants: [] })
    }
    const ready = store.read().find((row): row is SharedLibrary => row.kind === "shared")!
    store.complete(ready.id, "ready-0")
    expect(store.read()).toHaveLength(MAX_PRIVATE_LIBRARIES + MAX_SHARED_LIBRARIES)
    const before = readFileSync(file, "utf8")
    expect(outcome(() => store.reserveShared("再建一个", "", []))).toBe("library_limit")
    expect(outcome(() => store.reservePrivate(NEW_OWNER))).toBe("library_limit")
    // An existing library, ready or still pending, is reported as such even when the quota is full.
    expect(outcome(() => store.reserveShared(ready.name, "", []))).toBe("library_exists")
    expect(outcome(() => store.reserveShared("库1", "", []))).toBe("library_pending")
    expect(outcome(() => store.reservePrivate(1))).toBe("library_exists")
    expect(readFileSync(file, "utf8")).toBe(before)
  })

  it("lets a member open a private library while every shared slot is taken, then refuses the next shared library", () => {
    const { store, file } = seeded(sharedRows(MAX_SHARED_LIBRARIES))
    expect(store.reservePrivate(NEW_OWNER)).toMatchObject({ kind: "private", ownerId: NEW_OWNER, upstreamId: null })
    const before = readFileSync(file, "utf8")
    expect(outcome(() => store.reserveShared("团队资料", "", []))).toBe("library_limit")
    expect(outcome(() => store.reserveShared("库0", "", []))).toBe("library_exists")
    expect(readFileSync(file, "utf8")).toBe(before)
  })

  it("stops private at its own quota while the registry holds more rows than that quota", () => {
    const { store, file } = seeded([...sharedRows(MAX_SHARED_LIBRARIES), ...privateRows(MAX_PRIVATE_LIBRARIES - 1)])
    expect(store.reservePrivate(NEW_OWNER).kind).toBe("private")
    expect(store.read()).toHaveLength(MAX_PRIVATE_LIBRARIES + MAX_SHARED_LIBRARIES)
    const before = readFileSync(file, "utf8")
    expect(outcome(() => store.reservePrivate(NEW_OWNER + 1))).toBe("library_limit")
    expect(outcome(() => store.reserveShared("团队资料", "", []))).toBe("library_limit")
    expect(outcome(() => store.reservePrivate(NEW_OWNER))).toBe("library_pending")
    expect(outcome(() => store.reservePrivate(1))).toBe("library_exists")
    expect(readFileSync(file, "utf8")).toBe(before)
  })

  it.each([
    { name: "one private row over its quota", libraries: () => privateRows(MAX_PRIVATE_LIBRARIES + 1) },
    { name: "one shared row over its quota", libraries: () => sharedRows(MAX_SHARED_LIBRARIES + 1) },
    { name: "one row over with both quotas already filled", libraries: () => [...privateRows(MAX_PRIVATE_LIBRARIES), ...sharedRows(MAX_SHARED_LIBRARIES), privateRow(MAX_PRIVATE_LIBRARIES)] },
  ])("refuses to read or overwrite a registry that is $name", ({ libraries }) => {
    const { store, file } = seeded(libraries())
    const before = readFileSync(file, "utf8")
    expect(outcome(() => store.read())).toBe("knowledge_unavailable")
    expect(outcome(() => store.reservePrivate(NEW_OWNER))).toBe("knowledge_unavailable")
    expect(outcome(() => store.reserveShared("团队资料", "", []))).toBe("knowledge_unavailable")
    expect(readFileSync(file, "utf8")).toBe(before)
  })

  it("keeps both quotas of the widest valid rows well inside the file cap", () => {
    const libraries = [...privateRows(MAX_PRIVATE_LIBRARIES, true), ...sharedRows(MAX_SHARED_LIBRARIES, true)]
    const { store, file } = seeded(libraries)
    expect(store.read()).toHaveLength(libraries.length)
    // 600 × approximately 10,800 bytes of rows (200 grants with 16-digit ids, an 80-code-point name, a 240-code-point
    // description) come to about 6.3 MiB. At least a third of the file cap has to stay unused.
    const size = statSync(file).size
    expect(size * 3).toBeLessThanOrEqual(KNOWLEDGE_STORE_MAX_BYTES * 2)
    // Those widths are the worst case only while one more character, code point or grant is still refused.
    const sample = sharedRow(0, true)
    for (const wider of [
      { ...sample, upstreamId: `${sample.upstreamId}a` },
      { ...sample, name: sample.name + WIDE },
      { ...sample, description: sample.description + WIDE },
      { ...sample, grants: [...sample.grants, { userId: 1, access: "read" as const }] },
    ]) { expect(outcome(() => seeded([wider]).store.read())).toBe("knowledge_unavailable") }
    const before = readFileSync(file, "utf8")
    expect(outcome(() => store.reservePrivate(NEW_OWNER))).toBe("library_limit")
    expect(outcome(() => store.reserveShared("团队资料", "", []))).toBe("library_limit")
    expect(readFileSync(file, "utf8")).toBe(before)
  })

  it("reads a legacy private row that still carries passphraseHash, ignores the hash, and drops it on the next write", () => {
    const legacyHash = "scrypt$16384$8$1$" + "A".repeat(22) + "==$" + "A".repeat(86) + "=="
    const legacy = { id: randomUUID(), kind: "private", ownerId: 1, upstreamId: "p0", passphraseHash: legacyHash } as unknown as Library
    const { store, file } = seeded([legacy])
    const rows = store.read()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: "private", ownerId: 1, upstreamId: "p0" })
    expect("passphraseHash" in rows[0]!).toBe(false)
    expect(store.reservePrivate(NEW_OWNER).kind).toBe("private")
    expect(readFileSync(file, "utf8")).not.toContain("passphraseHash")
    expect(readFileSync(file, "utf8")).not.toContain(legacyHash)
  })
})
