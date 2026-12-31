import { partition } from "./traffic.js"
import { profile, profileVersion, type Profile } from "./profile.js"
import { labeling, type Label, type snapshot } from "./quality.js"
import type { Attempt, Audit } from "./contract.js"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { AccountCipher } from "../config/account-storage.js"
import {
  signatureOf,
  hash,
  keyOf,
  mask,
  type Ref,
  type Sample,
  type Source,
  Sources,
  sources,
} from "./sources.js"
import { rule, type Diagnosis } from "./diagnosis.js"

export const day = 86_400_000
const capacity = 1000
export interface Review {
  id: string
  revision: number
  state: "待复核" | "已确认" | "误报" | "待验证" | "已验证" | "疑似复发"
  change?: { at: number; version: string; description: string; expected: string; passed?: boolean }
  feedback?: string
  events: { at: number; action: string; note: string }[]
}
export interface Entry {
  profile?: Profile
  key: string
  ref: Ref
  signature: string
  status: string
  signal?: string
  elapsed?: number
  environment: string
  unit: string
  issue?: string
  positive?: boolean
  concealed?: boolean
  recheck?: string
  benchmark?: boolean
  attempts?: Attempt[]
  observations?: { kind: string; result: string; issue?: string }[]
  decision?: Diagnosis
  // Extra review threads are sealed inside the original record, never sampled or billed as cases.
  parent?: string
  extras?: Entry[]
  ruleKind?: string
  mode?: string
  previous?: ReturnType<typeof snapshot>
  label?: Label
  audit?: Audit
  labelVersion?: number
  indicators?: string[]
  analysisVersion?: string
  superseded?: boolean
  checks?: string[]
  signalVersion?: number
  aiModel?: string
  ai?: Diagnosis
  checked?: number
  tries: number
  retry?: number
  finding?: Diagnosis
  manual?: boolean
}
export interface Snapshot {
  // Present only on a read-only, expanded snapshot. SQL projections are immutable
  // between generation changes, file-backed sources are always checked in full.
  archive?: { epochs: string[]; first: number; end: number }

  entries: Map<string, Entry>
  reviews: Map<string, Review>
  missing: Set<Source>
  overflow: boolean
  persisted: Map<string, string>
  protected: Set<string>
}
const text = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((s) => mask(s) === s)
const edit = { id: z.uuid(), revision: z.int().nonnegative() }
const key = z.hex().length(64)
export const command = z.discriminatedUnion("action", [
  labeling,
  z.strictObject({
    action: z.literal("设置"),
    model: key.nullable().optional(),
    semantic: z.boolean().optional(),
    groups: z.boolean().optional(),
    includePending: z.boolean().optional(),
    benchmark: z.boolean().optional(),
    recheck: z.array(key).min(1).max(capacity).optional(),
    revision: z.int(),
    paused: z.boolean(),
    limit: z.int().min(1).max(500),
  }),
  z.strictObject({ action: z.literal("分析") }),
  z.strictObject({ action: z.literal("标记"), key, note: text }),
  z.strictObject({
    ...edit,
    action: z.enum(["确认", "纠正", "误报", "回归通过", "回归失败", "验证通过"]),
    note: text,
  }),
  z.strictObject({
    ...edit,
    action: z.literal("登记改动"),
    note: text,
    version: text.pipe(z.string().max(80)),
    expected: text,
  }),
  z.strictObject({ ...edit, action: z.literal("关联反馈"), feedback: z.uuid().nullable() }),
  z.strictObject({ ...edit, action: z.literal("合并"), target: z.uuid(), targetRevision: z.int() }),
  z.strictObject({ ...edit, action: z.enum(["拆分", "符合预期", "复发"]), key, note: text }),
])
export type Command = z.infer<typeof command>
export class Conflict extends Error {}
export const distinct = (rows: Entry[]) => new Set(rows.map((r) => r.unit)).size
export function verification(rows: Entry[], review: Review) {
  const at = review.change?.at ?? Infinity
  const before = rows.filter((r) => r.ref.at <= at && !r.positive)
  const baseline = new Set(before.map((r) => r.unit))
  const after = rows.filter((r) => r.ref.at > at && !baseline.has(r.unit))
  const failed = distinct(after.filter((r) => !r.positive))
  return { before: baseline.size, observed: distinct(after), failed, passed: distinct(after) - failed }
}
export function attach(s: Snapshot, r: Entry, now: number, target?: string, positive = false) {
  let issue = target ? s.reviews.get(target) : undefined
  if (!issue) {
    if (target || positive) throw new Conflict()
    issue = { id: randomUUID(), state: "待复核", revision: 0, events: [] }
    s.reviews.set(issue.id, issue)
  }
  r.issue = issue.id
  r.positive = positive
  issue.revision++
  if (!positive && issue.change && r.ref.at > issue.change.at) {
    issue.state = "疑似复发"
    issue.events.push({ at: now, action: "疑似复发", note: "改动后发现同类问题，需复核新案例" })
  }
  return issue
}

export class Ledger {
  static disable(directory: string) {
    const path = join(directory, "operations.sqlite")
    if (!existsSync(path)) return
    const db = new DatabaseSync(path)
    try {
      db.prepare("INSERT INTO gaps VALUES(?,NULL)").run(Date.now())
    } finally {
      db.close()
    }
  }
  readonly db: DatabaseSync
  readonly cipher: AccountCipher
  readonly since: number
  constructor(
    directory: string,
    readonly sources: Sources,
    now: number,
  ) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.cipher = new AccountCipher(join(directory, "private"), "operations")
    this.db = new DatabaseSync(join(directory, "operations.sqlite"))
    try {
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS operations_refs (k TEXT PRIMARY KEY,at REAL NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS operations_refs_time ON operations_refs(at DESC);
      CREATE TABLE IF NOT EXISTS operations_group_model(id INTEGER PRIMARY KEY,model TEXT);
      CREATE TABLE IF NOT EXISTS gaps (start REAL, end REAL);
      CREATE TABLE IF NOT EXISTS records (k TEXT PRIMARY KEY, at REAL NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reviews (k TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS selection (id INTEGER PRIMARY KEY, model TEXT);
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, since REAL, revision INTEGER, paused INTEGER,quota INTEGER, last REAL);
      CREATE TABLE IF NOT EXISTS calls (date INTEGER PRIMARY KEY, n INTEGER);
      CREATE TABLE IF NOT EXISTS operations_syntheses (id INTEGER PRIMARY KEY, date INTEGER, model TEXT, at REAL, status TEXT);
      CREATE INDEX IF NOT EXISTS operations_syntheses_date ON operations_syntheses(date);
      CREATE TABLE IF NOT EXISTS operations_health (id INTEGER PRIMARY KEY, seen TEXT);
      CREATE TABLE IF NOT EXISTS searches (date INTEGER PRIMARY KEY,n INTEGER,empty INTEGER);`)
      this.db.prepare("INSERT OR IGNORE INTO settings VALUES(1,?,0,0,30,0)").run(now)
      this.db.prepare("UPDATE gaps SET end=? WHERE end IS NULL").run(now)
      this.since = Number(this.settings().since)
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  settings() {
    return this.db.prepare("SELECT * FROM settings WHERE id=1").get()!
  }
  selection(): string | null | undefined {
    return this.db.prepare("SELECT model FROM selection WHERE id=1").get()?.model as string | null | undefined
  }
  groups() {
    const bound = this.db.prepare("SELECT model FROM operations_group_model WHERE id=1").get()?.model
    return !!bound && this.selection() === bound
  }
  configure(
    revision: number,
    paused: boolean,
    quota: number,
    selected: string | null,
    changed: boolean,
    updates: Entry[] = [],
    groups = false,
  ) {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = this.db
        .prepare(
          "UPDATE settings SET revision=revision+1,paused=?,quota=?,last=CASE WHEN ? THEN 0 ELSE last END WHERE revision=?",
        )
        .run(Number(paused), quota, Number(changed), revision)
      if (!result.changes) throw new Conflict()
      this.db.prepare("INSERT OR REPLACE INTO selection VALUES (1,?)").run(selected)
      this.db
        .prepare("INSERT OR REPLACE INTO operations_group_model VALUES (1,?)")
        .run(groups ? selected : null)
      const update = this.db.prepare("UPDATE records SET data=? WHERE k=?")
      for (const row of updates)
        if (!update.run(this.cipher.seal(1, row, true), row.key).changes) throw new Conflict()
      this.db.exec("COMMIT")
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }
  remember(ref: Ref) {
    const key = keyOf(ref)
    const data = this.cipher.seal(1, { key, ref }, true)
    this.db.prepare("INSERT OR IGNORE INTO operations_refs VALUES(?,?,?)").run(key, ref.at, data)
    this.db.prepare("INSERT OR IGNORE INTO records VALUES(?,?,?)").run(key, ref.at, data)
  }
  // Membership and source existence are rechecked before every disclosure and after inference.
  reconcile(now: number): Snapshot {
    const db = this.db
    const since = Math.max(now - 28 * day, this.since)
    const members = this.sources.members()
    const gaps = db.prepare("SELECT * FROM gaps WHERE end>=?").all(since)
    const s: Snapshot = {
      entries: new Map(),
      reviews: new Map(),
      missing: new Set(),
      overflow: false,
      persisted: new Map(),
      protected: new Set(),
    }
    const refs = new Map<string, Ref>()
    for (const source of sources.slice(1)) {
      try {
        const rows = this.sources.discover(source, since, capacity + 1)
        if (rows.length > capacity) s.overflow = true
        for (const row of rows) {
          const uid = Number(row.uid),
            at = Number(row.at),
            user = members.get(uid)
          if (
            !user ||
            !(at >= user.created && at <= now) ||
            gaps.some((g) => at >= Number(g.start) && at <= Number(g.end))
          )
            continue
          const ref = {
            source,
            id: String(row.id),
            uid,
            at,
            started: row.started ? Number(row.started) : undefined,
            owner: hash(user.owner),
          }
          refs.set(keyOf(ref), ref)
        }
      } catch {
        s.missing.add(source)
      }
    }
    const saved = new Map<string, Entry>()
    for (const row of db
      .prepare("SELECT * FROM records WHERE at>=? ORDER BY at DESC LIMIT ?")
      .all(since, capacity + 1)) {
      const entry = this.cipher.open(1, String(row.data)) as Entry
      if (entry.key !== row.k || entry.key !== keyOf(entry.ref)) throw Error("index")
      saved.set(entry.key, entry)
      s.persisted.set(entry.key, hash(entry))
      if (entry.ref.source === "超级助理" || s.missing.has(entry.ref.source)) refs.set(entry.key, entry.ref)
    }
    for (const row of db.prepare("SELECT * FROM reviews").all()) {
      const v = this.cipher.open(1, String(row.data)) as Review
      if (v.id !== row.k) throw Error("review")
      s.reviews.set(v.id, v)
      s.persisted.set(v.id, hash(v))
    }
    const read = this.sources.reader()
    if (refs.size > capacity) s.overflow = true
    const unavailable = new Set<string>()
    for (const [key, ref] of [...refs].sort((a, b) => b[1].at - a[1].at).slice(0, capacity)) {
      const member = members.get(ref.uid)
      if (!member || ref.owner !== hash(member.owner)) continue
      const previous = saved.get(key)
      let sample: Sample | undefined
      try {
        if (s.missing.has(ref.source)) throw Error("offline")
        sample = read(ref, member.owner)
      } catch {
        s.missing.add(ref.source)
        if (previous) unavailable.add(key)
        continue
      }
      if (!sample) continue
      if (["处理中", "排队中"].includes(sample.status)) {
        if (previous) unavailable.add(key)
        continue
      }
      const signature = signatureOf(sample)
      const concealed =
        sample.evidence.question === "（敏感内容已隐藏）" && sample.evidence.answer === "（敏感内容已隐藏）"
      if (previous?.signature === signature) {
        if (previous.profile?.format !== profileVersion) previous.profile = profile(sample, ref.source)
        previous.ref.started = ref.started
        if (concealed) {
          previous.concealed = true
          if (!previous.issue && !previous.manual) {
            delete previous.checked
            delete previous.aiModel
            delete previous.ai
            previous.tries = 0
            delete previous.retry
          }
        }
        s.entries.set(key, previous)
        for (const child of previous.extras ?? []) {
          if (child.parent !== key || child.signature !== signature || keyOf(child.ref) !== key)
            throw Error("invalid secondary finding")
          s.entries.set(child.key, child)
        }
        continue
      }
      const r: Entry = {
        key,
        ref,
        profile: profile(sample, ref.source),
        status: sample.status,
        concealed: concealed || undefined,
        signal: sample.signal,
        elapsed: sample.elapsed,
        environment: sample.version,
        signature,
        unit: sample.task ? hash([ref.source, ref.owner, sample.task]) : key,
        tries: 0,
        finding: rule(ref.source, sample),
      }
      s.entries.set(key, r)
      if (previous?.issue && previous.positive) {
        const issue = s.reviews.get(previous.issue)!
        issue.revision++
        if (issue.state === "已验证") issue.state = "待验证"
      }
      if (previous?.issue && !previous.positive) {
        r.ref.at = previous.ref.at
        const issue = s.reviews.get(previous.issue)!
        r.issue = issue.id
        issue.revision++
        if (issue.state === "已验证" || issue.state === "误报") issue.state = "待复核"
        issue.events.push({ at: now, action: "来源更新", note: "原记录有变化，请重新核对" })
      } else if (r.finding) attach(s, r, now)
    }
    // A review cannot outlive its supporting evidence. Keep unreadable records for retry,
    // but never return summaries or allow edits of partially unavailable groups.
    const hidden = new Set(
      [...unavailable]
        .flatMap((k) => {
          const r = saved.get(k)
          return [r?.issue, ...(r?.extras ?? []).map((x) => x.issue)]
        })
        .filter(Boolean),
    )
    // A hidden primary and its secondary findings share one encrypted source record.
    let expanded = true
    while (expanded) {
      expanded = false
      for (const r of s.entries.values()) {
        if (!r.extras?.length) continue
        const group = [r, ...r.extras]
        if (!group.some((e) => e.issue && hidden.has(e.issue))) continue
        for (const e of group)
          if (e.issue && !hidden.has(e.issue)) {
            hidden.add(e.issue)
            expanded = true
          }
      }
    }
    const alive = new Set<string>()
    for (const entry of s.entries.values()) if (entry.issue && !entry.positive) alive.add(entry.issue)
    for (const [k, parent] of saved)
      for (const item of [parent, ...(parent.extras ?? [])])
        if (item.issue && !s.entries.has(item.key) && !unavailable.has(k)) {
          const v = s.reviews.get(item.issue)
          if (v) {
            v.revision++
            v.events = []
            delete v.feedback
            if (v.state === "已验证") v.state = "待验证"
          }
        }
    for (const id of s.reviews.keys()) if (!alive.has(id) && !hidden.has(id)) s.reviews.delete(id)
    for (const r of s.entries.values())
      if (r.issue && !s.reviews.has(r.issue)) {
        delete r.issue
        delete r.positive
        delete r.ai
        delete r.checked
      }
    this.save(
      s,
      [...unavailable].map((k) => saved.get(k)!),
    )
    for (const k of unavailable) s.protected.add(k)
    for (const id of hidden)
      if (id) {
        s.reviews.delete(id)
        s.protected.add(id)
      }
    for (const r of s.entries.values())
      if ((r.issue && hidden.has(r.issue)) || r.extras?.some((e) => e.issue && hidden.has(e.issue))) {
        for (const child of r.extras ?? []) s.entries.delete(child.key)
        s.entries.delete(r.key)
        s.protected.add(r.key)
      }
    partition(s.entries)
    return s
  }

  save(s: Snapshot, offline: Entry[] = []) {
    if (s.archive) throw new Conflict()
    const db = this.db
    db.exec("BEGIN IMMEDIATE")
    try {
      const entries = [...s.entries.values(), ...offline].filter((e) => !e.parent)
      db.prepare("DELETE FROM records WHERE k NOT IN (SELECT value FROM json_each(?))").run(
        JSON.stringify([...entries.map((e) => e.key), ...s.protected]),
      )
      db.prepare("DELETE FROM reviews WHERE k NOT IN (SELECT value FROM json_each(?))").run(
        JSON.stringify([...s.reviews.keys(), ...s.protected]),
      )
      const upsert = db.prepare("INSERT OR REPLACE INTO records VALUES(?,?,?)")
      const review = db.prepare("INSERT OR REPLACE INTO reviews VALUES(?,?)")
      for (const r of entries) {
        const value = hash(r)
        if (s.persisted.get(r.key) !== value) upsert.run(r.key, r.ref.at, this.cipher.seal(1, r, true))
        s.persisted.set(r.key, value)
      }
      for (const v of s.reviews.values()) {
        const value = hash(v)
        if (s.persisted.get(v.id) !== value) review.run(v.id, this.cipher.seal(1, v, true))
        s.persisted.set(v.id, value)
      }
      db.exec("COMMIT")
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  }
}
