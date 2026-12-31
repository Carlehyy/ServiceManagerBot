import { setImmediate as yieldTurn } from "node:timers/promises"
import { day, type Entry, type Ledger, type Snapshot } from "./ledger.js"
import { hash, keyOf, signatureOf, sources, type Ref, type Source } from "./sources.js"
import { partition } from "./traffic.js"
import { profile } from "./profile.js"
import { rule } from "./diagnosis.js"

// The single-case ledger remains bounded. The long window stores no extra messages.
// Rebuild projections from authoritative sources in slices. An unavailable generation
// cannot participate in decisions, exports, grouping, or model inference.
const ceiling = 280000
export class HistoryIndex {
  private partitions = new Map<Source, { epoch: string; rows: Map<string, Entry>; complete: boolean }>()
  constructor(private ledger: Ledger) {}
  private epoch(source: Source) {
    const { sources: s, db } = this.ledger
    const origin = source === "数字员工" ? s.digital : s.routing
    const members = s.members()
    const access = [...members].map(([uid, m]) => [
      uid,
      m.owner,
      source === "数字员工" ? s.visible?.(uid) : undefined,
    ])
    return hash([
      origin?.prepare("PRAGMA data_version").get(),
      origin?.prepare("SELECT total_changes() n").get(),
      access,
      db.prepare("SELECT * FROM gaps").all(),
    ])
  }
  private personal(since: number, now: number) {
    const { ledger: l } = this
    const members = l.sources.members()
    const refs: Ref[] = []
    const remove = l.db.prepare("DELETE FROM operations_refs WHERE k=?")
    const records = l.db
      .prepare("SELECT * FROM operations_refs WHERE at>=? AND at<=? ORDER BY at DESC,k LIMIT ?")
      .all(since, now, ceiling + 1)
    for (const row of records) {
      const { ref } = l.cipher.open(1, String(row.data)) as { ref: Ref }
      if (ref.source !== "超级助理" || keyOf(ref) !== row.k || ref.at !== row.at)
        throw Error("invalid reference")
      const m = members.get(ref.uid)
      if (!m || hash(m.owner) !== ref.owner || !l.sources.access?.allows(ref.uid)) {
        remove.run(String(row.k))
        continue
      }
      refs.push(ref)
    }
    return refs
  }
  prune(now: number) {
    this.partitions.clear()
    this.ledger.db.prepare("DELETE FROM operations_refs WHERE at<?").run(now - 28 * day)
  }
  async refresh(s: Snapshot, now: number, signal: AbortSignal) {
    const l = this.ledger
    const since = Math.max(l.since, now - 28 * day)
    l.db.prepare("DELETE FROM operations_refs WHERE at<?").run(since)
    const gaps = l.db.prepare("SELECT * FROM gaps WHERE end>=?").all(since)
    for (const source of sources) {
      if (signal.aborted) return
      if (source === "超级助理") continue // file visibility is checked synchronously in extend
      if (!s.overflow || s.missing.has(source)) {
        this.partitions.delete(source)
        continue
      }
      try {
        const epoch = this.epoch(source)
        const old = this.partitions.get(source)
        if (old?.epoch === epoch) {
          for (const [key, r] of old.rows) if (r.ref.at < since) old.rows.delete(key)
          continue
        }
        const members = l.sources.members()
        const refs = l.sources.discover(source, since, ceiling + 1)
        const rows = new Map<string, Entry>()
        let reader = l.sources.reader()
        for (const [i, row] of refs.entries()) {
          if (i >= ceiling) break
          if (i && i % 64 === 0) {
            await yieldTurn()
            if (signal.aborted) return
            reader = l.sources.reader()
          }
          const uid = Number(row.uid),
            at = Number(row.at),
            member = members.get(uid)
          if (
            !member ||
            !(at >= member.created && at <= now) ||
            gaps.some((g) => at >= Number(g.start) && at <= Number(g.end))
          )
            continue
          const ref = {
            source,
            uid,
            at,
            started: row.started ? Number(row.started) : undefined,
            id: String(row.id),
            owner: hash(member.owner),
          }
          const record = project(ref, reader(ref, member.owner))
          if (record) rows.set(record.key, record)
        }
        if (epoch === this.epoch(source))
          this.partitions.set(source, { epoch, rows, complete: refs.length <= ceiling })
        else this.partitions.delete(source)
      } catch {
        this.partitions.delete(source)
      }
    }
  }
  extend(s: Snapshot, now: number): Snapshot {
    const l = this.ledger
    const since = Math.max(l.since, now - 28 * day)
    const entries = new Map(s.entries)
    const missing = new Set(s.missing)
    const archive = { epochs: [] as string[], first: entries.size, end: entries.size }
    let overflow = false
    const include = (r: Entry) => {
      if (r.ref.at < since || r.ref.at > now || entries.has(r.key) || s.protected.has(r.key)) return
      if (entries.size >= ceiling) {
        overflow = true
        return
      }
      entries.set(r.key, r)
    }
    if (s.overflow)
      for (const source of sources.slice(1)) {
        const part = this.partitions.get(source)
        try {
          if (!part || missing.has(source) || part.epoch !== this.epoch(source)) {
            overflow = true
            continue
          }
          if (!part.complete) overflow = true
          archive.epochs.push(source, part.epoch)
          for (const r of part.rows.values()) include(r)
        } catch {
          missing.add(source)
        }
      }
    archive.end = entries.size
    // Personal spaces have no reliable change counter. Never reuse cached content
    // or infer that a request is still visible from the existence of a reference.
    if (!missing.has("超级助理")) {
      try {
        const refs = this.personal(since, now)
        if (refs.length > ceiling) overflow = true
        const reader = l.sources.reader(),
          members = l.sources.members()
        for (const ref of refs) {
          const key = keyOf(ref)
          if (entries.has(key) || s.protected.has(key)) continue
          const sample = reader(ref, members.get(ref.uid)!.owner)
          if (!sample) l.db.prepare("DELETE FROM operations_refs WHERE k=?").run(key)
          const r = project(ref, sample)
          if (r) include(r)
        }
      } catch {
        missing.add("超级助理")
      }
    }
    for (const [k, r] of entries) if (missing.has(r.ref.source)) entries.delete(k)
    partition(entries)
    return {
      ...s,
      entries,
      missing,
      overflow,
      archive: missing.size || archive.end === archive.first ? undefined : archive,
    }
  }
}
function project(ref: Ref, sample: import("./sources.js").Sample | undefined): Entry | undefined {
  if (!sample || ["处理中", "排队中"].includes(sample.status)) return
  const key = keyOf(ref)
  return {
    key,
    ref,
    profile: profile(sample, ref.source),
    status: sample.status,
    signal: sample.signal,
    elapsed: sample.elapsed,
    environment: sample.version,
    signature: signatureOf(sample),
    unit: sample.task ? hash([ref.source, ref.owner, sample.task]) : key,
    tries: 0,
    finding: rule(ref.source, sample),
  }
}
