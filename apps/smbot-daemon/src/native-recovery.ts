import { harnessView } from "./live/harness-view.js"
import { closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs"
import { join, relative } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import * as zlib from "node:zlib"
import { z } from "zod"
import { ACP_MAX_REPLY_CHARS } from "../../smbot/src/agent/acp/stdio.js"
import { following, changed, digestText, nextHead, type SessionHead, type DesktopDelta } from "./session-control.js"

// Native logs are local evidence, not a source of instructions. Only inspect
// a verified owner binding or the isolated worker's anchored session.
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const anchor = z.object({
  preset: z.enum(["deepseek", "zcode", "codex"]),
  cwd: hash,
  input: hash,
  native: hash,
  offset: z.int().nonnegative(),
  prefix: hash.optional(),
  at: z.int().positive(),
})
type Anchor = z.infer<typeof anchor>
const limit = 16 * 1024 * 1024
const usable = (text: unknown): text is string =>
  typeof text === "string" && !!text.trim() && text.length <= ACP_MAX_REPLY_CHARS
function file(root: string, path: string) {
  const st = lstatSync(path)
  if (
    !lstatSync(root).isDirectory() ||
    !st.isFile() ||
    st.nlink !== 1 ||
    relative(realpathSync(root), realpathSync(path)) !== relative(root, path)
  )
    throw Error("unsafe source")
  return path
}

function bounded(root: string, path: string) {
  const fd = openSync(file(root, path), "r")
  try {
    const st = fstatSync(fd)
    if (st.size > limit || !st.isFile()) throw Error("oversize source")
    const data = Buffer.alloc(st.size)
    let n = 0
    while (n < data.length) {
      const read = readSync(fd, data, n, data.length - n, n)
      if (read === 0) throw Error("truncated source")
      n += read
    }
    const after = fstatSync(fd)
    if (data.length !== st.size || st.mtimeMs !== after.mtimeMs || after.size !== st.size) throw Error("moving source")
    return data
  } finally {
    closeSync(fd)
  }
}

function zcode<T>(
  root: string,
  session: string,
  cwd: string,
  read: (db: DatabaseSync) => T,
  fresh = false,
  desktop = false,
) {
  const path = file(root, join(root, desktop ? "." : ".zcode", "cli", "db", "db.sqlite"))
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })) file(root, path + suffix)
  }
  const db = new (process.getBuiltinModule("node:sqlite")!.DatabaseSync)(path, { readOnly: true })
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN")
    if (
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type IN ('view','trigger') AND name IN ('session','part','message','turn_usage','session_runtime_presence','session_input')",
        )
        .get()
    )
      return undefined
    const s = db
      .prepare(
        "SELECT directory FROM session WHERE id=? AND parent_id IS NULL AND time_deleted IS NULL AND time_archived IS NULL",
      )
      .get(session)
    if (
      s
        ? digestText(String(s.directory)) !== cwd
        : !fresh || db.prepare("SELECT 1 FROM session WHERE id=?").get(session)
    )
      throw Error("session changed")
    return read(db)
  } finally {
    db.close()
  }
}

function readZcode(root: string, id: string, a: Anchor) {
  return zcode(root, id, a.cwd, (db) => {
    const turns = db
      .prepare(
        "SELECT status,started_at,completed_at,error_type,cancelled_by_user,user_message_id FROM turn_usage WHERE session_id=? ORDER BY started_at,turn_id LIMIT 2 OFFSET ?",
      )
      .all(id, a.offset)
    const t = turns[0]
    if (
      turns.length !== 1 ||
      t?.status !== "completed" ||
      !t.completed_at ||
      Number(t.started_at) < a.at ||
      t.error_type ||
      t.cancelled_by_user ||
      db.prepare("SELECT 1 FROM session_runtime_presence WHERE session_id=?").get(id)
    )
      return
    const user = db
      .prepare("SELECT id,sequence FROM message WHERE session_id=? AND id=? AND json_extract(data,'$.role')='user'")
      .get(id, t.user_message_id!)
    if (!user) return
    const inputs = db
      .prepare("SELECT data FROM part WHERE session_id=? AND message_id=? AND length(data)<=131072 LIMIT 2")
      .all(id, user.id!)
    if (inputs.length !== 1) return
    const part = JSON.parse(String(inputs[0]!.data))
    if (part.type !== "text" || part.synthetic || part.ignored || digestText(part.text) !== a.input) return
    if (
      db
        .prepare(
          "SELECT 1 FROM message WHERE session_id=? AND sequence>? AND json_extract(data,'$.role')='user' AND NOT coalesce(json_extract(data,'$.synthetic'),0)",
        )
        .get(id, user.sequence!)
    )
      return
    const last = db.prepare("SELECT id,data FROM message WHERE session_id=? ORDER BY sequence DESC LIMIT 1").get(id)
    if (!last || typeof last.data !== "string" || last.data.length > limit) return
    const reply = JSON.parse(last.data)
    if (
      reply.parentID !== user.id ||
      reply.role !== "assistant" ||
      reply.mode !== "yolo" ||
      reply.finish !== "stop" ||
      reply.error
    )
      return
    const parts = db
      .prepare(
        "SELECT CASE WHEN length(data)<=1048576 THEN data END data FROM part WHERE session_id=? AND message_id=? AND json_extract(data,'$.type')='text' ORDER BY sequence LIMIT 2",
      )
      .all(id, last.id!)
    if (parts.length !== 1) return
    const answer = JSON.parse(String(parts[0]!.data))
    if (!answer.synthetic && !answer.ignored && usable(answer.text)) return answer.text
  })
}

function harnessLines(root: string, id: string, cwd: string) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return
  const dir = join(root, "sessions")
  const dirs = readdirSync(dir, { withFileTypes: true })
  if (dirs.length > 128) return
  const matches = dirs.filter(
    (d) => d.isDirectory() && lstatSync(join(dir, d.name, id), { throwIfNoEntry: false })?.isDirectory(),
  )
  if (matches.length !== 1) return
  const data = bounded(root, join(dir, matches[0]!.name, id, "session.v4.jsonl.zstd"))
  if (typeof zlib.zstdDecompressSync !== "function") return
  // Harness appends independently compressed frames. Node 22 returns only
  // the first frame per call. Bound both aggregate output and parser work.
  const chunks: Buffer[] = []
  let offset = 0,
    remaining = limit
  while (offset < data.length) {
    if (!remaining || chunks.length >= 65536) return
    const result = zlib.zstdDecompressSync(data.subarray(offset), {
      maxOutputLength: remaining,
      info: true,
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } }
    const consumed = result.engine.bytesWritten
    if (!Number.isSafeInteger(consumed) || consumed <= 0 || consumed > data.length - offset) return
    remaining -= result.buffer.length
    chunks.push(result.buffer)
    offset += consumed
  }
  const lines = Buffer.concat(chunks).toString().trimEnd().split("\n")
  if (lines.length > 65536) return
  const h = JSON.parse(lines.shift()!)
  if (h.type !== "session" || h.version !== 4 || h.id !== id || digestText(h.cwd) !== cwd || h.delegationDepth !== 0)
    return
  return lines
}

function readHarness(root: string, id: string, a: Anchor) {
  const lines = harnessLines(root, id, a.cwd)
  if (!lines) return
  let turn: number | undefined,
    matched = false,
    final: string | undefined,
    step: number | undefined
  for (let i = 0; i < lines.length; i++) {
    const e = JSON.parse(lines[i]!)
    if (e.seq !== i) return
    if (i < a.offset) continue
    const d = e.data
    if (e.type === "turn/start") {
      if (turn !== undefined || !Number.isSafeInteger(d.turn) || !(e.time >= a.at)) return
      turn = d.turn
    } else if (
      e.type === "user/message" &&
      !["runtime-context", "skill-catalog", "time-context"].includes(d.source?.kind)
    ) {
      if (
        matched ||
        turn === undefined ||
        d.source?.kind !== "user" ||
        d.content?.length !== 1 ||
        d.content[0]?.type !== "text" ||
        digestText(d.content[0].text) !== a.input
      )
        return
      matched = true
    } else if (e.type === "assistant/message") {
      if (!matched || d.turn !== turn || d.message?.role !== "assistant") return
      const blocks = d.message.content.filter((b: { type: string }) => b.type !== "reasoning")
      final = blocks.length === 1 && blocks[0]?.type === "text" ? blocks[0].text : undefined
      step = d.step
    } else if (e.type === "step/start") final = undefined
    else if (e.type === "turn/end") {
      if (
        turn !== undefined &&
        d.turn === turn &&
        d.reason?.kind === "completed" &&
        Number.isSafeInteger(step) &&
        i === lines.length - 1 &&
        usable(final)
      )
        return final
      return
    }
  }
}

function codexLines(root: string, id: string, cwd: string) {
  // Only the isolated CODEX_HOME is enumerable. Reject duplicate rollouts.
  const paths: string[] = []
  let budget = 256
  function walk(dir: string, depth: number) {
    if (depth > 3 || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (--budget < 0) throw Error("too many rollouts")
      if (item.isDirectory() && /^\d{2,4}$/.test(item.name)) walk(join(dir, item.name), depth + 1)
      if (item.isFile() && item.name.startsWith("rollout-") && item.name.endsWith("-" + id + ".jsonl"))
        paths.push(join(dir, item.name))
    }
  }
  walk(join(root, ".codex", "sessions"), 0)
  if (!paths.length) return []
  if (paths.length !== 1) throw Error("ambiguous rollout")
  const lines = bounded(root, paths[0]!).toString().trimEnd().split("\n")
  const h = JSON.parse(lines[0]!)
  if (h.type !== "session_meta" || h.payload.id !== id || digestText(h.payload.cwd) !== cwd)
    throw Error("wrong rollout")
  return lines
}

function readCodex(root: string, id: string, a: Anchor) {
  const lines = codexLines(root, id, a.cwd)
  if (digestText(lines.slice(0, a.offset).join("\n")) !== a.prefix) return
  let turn: string | undefined,
    matched = false,
    final: string | undefined,
    done = false
  for (const line of lines.slice(a.offset)) {
    const row = JSON.parse(line)
    if (
      row.type === "compacted" ||
      (row.type === "turn_context" && (row.payload.turn_id !== turn || digestText(row.payload.cwd) !== a.cwd))
    )
      return
    if (row.type !== "event_msg") continue
    let e = row.payload
    // Current Codex uses item_completed. Earlier rollouts use flat event
    // messages. Never merge duplicate representations or two turns.
    if (e.type === "item_completed") {
      if (!turn || e.turn_id !== turn || !e.item) return
      const item = e.item
      if (item.type === "UserMessage" || item.type === "AgentMessage") {
        const user = item.type === "UserMessage"
        if (item.content?.length !== 1 || item.content[0].type !== (user ? "text" : "Text")) return
        e = { type: user ? "user_message" : "agent_message", phase: item.phase, message: item.content[0].text }
      }
    }
    if (e.type === "token_count") continue
    if (done || e.type === "turn_aborted" || e.type === "error" || e.type === "thread_rolled_back") return
    if (e.type === "task_started") {
      if (turn || !e.turn_id || typeof e.turn_id !== "string" || !(Date.parse(row.timestamp) >= a.at)) return
      turn = e.turn_id
    } else if (e.type === "user_message") {
      if (matched || !turn || digestText(e.message) !== a.input) return
      matched = true
    } else if (e.type === "agent_message" && e.phase === "final_answer") {
      if (!matched || final !== undefined || !usable(e.message)) return
      final = e.message
    } else if (e.type === "task_complete") {
      if (!turn || e.turn_id !== turn || !final || e.last_agent_message !== final) return
      done = true
    }
  }
  return done ? final : undefined
}

export function captureNative(
  root: string,
  preset: string,
  native: string,
  cwd: string,
  prompt: string,
  sequence?: number,
  fresh = false,
) {
  try {
    if (!/^[\w-]{1,200}$/.test(native)) return
    const base = {
      preset,
      native: digestText(native),
      cwd: digestText(cwd),
      input: digestText(preset === "zcode" ? prompt.trim() : prompt),
      at: Date.now(),
    }
    let offset = sequence,
      prefix: string | undefined
    if (preset === "zcode")
      offset = zcode(
        root,
        native,
        base.cwd,
        (db) => Number(db.prepare("SELECT count(*) n FROM turn_usage WHERE session_id=?").get(native)?.n),
        fresh,
      )
    if (preset === "codex") {
      const lines = codexLines(root, native, base.cwd)
      offset = lines.length
      prefix = digestText(lines.join("\n"))
    }
    return JSON.stringify(anchor.parse({ ...base, offset, prefix }))
  } catch {
    return
  }
}

export const nativeReaders = { codex: readCodex, deepseek: readHarness, zcode: readZcode }
export function readNative(root: string, preset: string, native: string, proof: string) {
  if (!/^[\w-]{1,200}$/.test(native)) return
  const a = anchor.parse(JSON.parse(proof))
  if (a.preset !== preset || a.native !== digestText(native)) return
  return nativeReaders[a.preset](root, native, a)
}

// Read one SQLite snapshot. Validate the user sequence as ACP would replay
// it. Internal parts (reasoning, files, tool calls) are never serialized.
export function zcodeDelta(home: string, id: string, cwd: string, head: SessionHead) {
  const snapshot = zcode(
    home,
    id,
    digestText(cwd),
    (db) => {
      const rows = db
        .prepare(
          `SELECT id,sequence,CASE WHEN length(data)<=131072 THEN data END data
      FROM message WHERE session_id=? ORDER BY sequence LIMIT 4097`,
        )
        .iterate(id)
      const turns: Parameters<typeof following>[1] = []
      let count = 0,
        bytes = 0,
        parent: string | undefined,
        sequence = -1
      const text = (key: string, user: boolean) => {
        const parts = db
          .prepare(
            `SELECT CASE WHEN length(data)<=524288 THEN data END data FROM part
        WHERE session_id=? AND message_id=? AND (? OR json_extract(data,'$.type')='text') LIMIT 2`,
          )
          .all(id, key, +user)
        if (parts.length !== 1 || typeof parts[0]?.data !== "string") throw changed()
        bytes += parts[0].data.length
        const p = JSON.parse(parts[0].data)
        if (bytes > limit || p.type !== "text" || p.synthetic || p.ignored || !usable(p.text)) throw changed()
        return p.text as string
      }
      for (const row of rows) {
        if (
          ++count > 4096 ||
          typeof row.id !== "string" ||
          typeof row.data !== "string" ||
          Number(row.sequence) <= sequence ||
          (bytes += row.data.length) > limit
        )
          throw changed()
        sequence = Number(row.sequence)
        const m = JSON.parse(row.data)
        // Desktop injects hidden context as separate synthetic user rows.
        if (m.role === "user" && m.synthetic === true) continue
        if (m.role === "user" && !m.synthetic) {
          parent = row.id
          turns.push({ question: text(parent, true) })
        } else if (m.role === "assistant" && parent && m.parentID === parent) {
          const last = turns.at(-1)!
          last.answer = undefined
          if (m.finish !== "stop" || m.error || m.synthetic) continue
          const usage = db
            .prepare(
              `SELECT status,error_type,cancelled_by_user,completed_at FROM turn_usage
          WHERE session_id=? AND user_message_id=? LIMIT 2`,
            )
            .all(id, parent)
          const t = usage[0]
          if (
            usage.length === 1 &&
            t?.status === "completed" &&
            !t.error_type &&
            !t.cancelled_by_user &&
            t.completed_at
          )
            last.answer = text(row.id, false)
        } else throw changed()
      }
      return { delta: following(head, turns) }
    },
    false,
    true,
  )
  if (!snapshot) throw changed()
  return snapshot.delta
}

// Harness has a native sequence cursor instead of ACP history replay.
export function harnessSnapshot(home: string, id: string, cwd: string, head: SessionHead) {
  try {
    const lines = harnessLines(home, id, digestText(cwd))
    if (lines && head.event) {
      const events = lines.map((line) => JSON.parse(line))
      const view = harnessView(id, events, head)
      if (!view.live && !view.delta) {
        // Closing a paused session preserves its inbox in the journal. Never
        // auto-enable or hand it off until the original client resolves it.
        const inbox = new Map<string, unknown[]>()
        for (const { type, data } of events) {
          if (type !== "agent/inbox/spliced") continue
          const { target, start, removedCount = 0, inserted } = data
          const items = inbox.get(target) ?? []
          if (
            !["next-turn", "next-step"].includes(target) ||
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(removedCount) ||
            start < 0 ||
            removedCount < 0 ||
            start + removedCount > items.length ||
            !Array.isArray(inserted) ||
            inserted.length > 1024 ||
            items.length + inserted.length > 2048
          )
            throw changed()
          items.splice(start, removedCount, ...inserted)
          inbox.set(target, items)
        }
        if ([...inbox.values()].some((items) => items.length)) throw changed()
      }
      return view
    }
  } catch {
    /* An incomplete snapshot never advances the cursor. */
  }
  throw changed()
}

export function harnessDelta(home: string, id: string, cwd: string, head: SessionHead): DesktopDelta | undefined {
  const view = harnessSnapshot(home, id, cwd, head)
  if (view.live) throw changed()
  return view.delta
}
// Native ZCode admits a guide in session_input before promoting it to a
// distinct user row. The turn_usage receipt stays with the first question.
export function zcodeSnapshot(home: string, id: string, cwd: string, head?: SessionHead) {
  const read = zcode(
    home,
    id,
    digestText(cwd),
    (db) => {
      if (head && (!head.chain || head.event)) throw changed()
      const owners = db.prepare("SELECT process_id FROM session_runtime_presence WHERE session_id=? LIMIT 2").all(id)
      if (owners.length > 1) throw changed()
      const busy = owners.length > 0
      const receipts = db
        .prepare(
          `SELECT id,delivery,status,promoted_message_id,
      CASE WHEN length(payload)<=524288 THEN json_extract(payload,'$.text') END text
      FROM session_input WHERE session_id=? AND status IN ('admitted','promoted') ORDER BY admitted_sequence LIMIT 4097`,
        )
        .iterate(id)
      const guides = new Map<string, { key: string; text: string }>()
      const admitted: { key: string; text: string }[] = []
      let pending = false,
        bytes = 0,
        receiptsRead = 0
      for (const r of receipts) {
        if (++receiptsRead > 4096 || typeof r.id !== "string" || !usable(r.text) || (bytes += r.text.length) > limit)
          throw changed()
        const message = { key: digestText(JSON.stringify([id, r.id])), text: r.text }
        if (r.status === "admitted") {
          pending = true
          if (r.delivery === "guide") admitted.push(message)
        } else if (r.delivery === "guide") {
          if (typeof r.promoted_message_id !== "string" || guides.has(r.promoted_message_id)) throw changed()
          guides.set(r.promoted_message_id, message)
        }
      }
      type Row = {
        id: string
        inputId?: string
        question: string
        answer?: string
        next: SessionHead
        additions: typeof admitted
      }
      const turns: Row[] = []
      const messages = db
        .prepare(
          `SELECT id,sequence,CASE WHEN length(data)<=131072 THEN data END data
      FROM message WHERE session_id=? ORDER BY sequence LIMIT 4097`,
        )
        .iterate(id)
      const parts = db.prepare(`SELECT CASE WHEN length(data)<=524288 THEN data END data FROM part
      WHERE session_id=? AND message_id=? AND (? OR json_extract(data,'$.type')='text') LIMIT 2`)
      const body = (key: string, user: boolean) => {
        const rows = parts.all(id, key, +user)
        if (rows.length !== 1 || typeof rows[0]?.data !== "string" || (bytes += rows[0].data.length) > limit)
          throw changed()
        const part = JSON.parse(rows[0].data)
        if (part.type !== "text" || part.synthetic || part.ignored || !usable(part.text)) throw changed()
        return part.text as string
      }
      let parent = "",
        chain = "",
        sequence = -1,
        count = 0,
        previewId: string | undefined
      for (const row of messages) {
        if (
          ++count > 4096 ||
          typeof row.id !== "string" ||
          typeof row.data !== "string" ||
          !Number.isSafeInteger(row.sequence) ||
          Number(row.sequence) <= sequence ||
          (bytes += row.data.length) > limit
        )
          throw changed()
        sequence = Number(row.sequence)
        const m = JSON.parse(row.data)
        if (m.role === "user" && m.synthetic === true) continue
        const last = turns.at(-1)
        if (m.role === "user" && !m.synthetic) {
          parent = row.id
          previewId = undefined
          const question = body(parent, true)
          const next = nextHead(question, chain)
          chain = next.chain!
          const guide = guides.get(parent)
          if (guide) {
            if (!last || question !== guide.text || last.additions.length >= 127) throw changed()
            last.additions.push(guide)
            last.next = next
            last.answer = undefined
            guides.delete(parent)
          } else {
            const source = m.metadata?.inputIntent?.sourceCommandId
            turns.push({
              id: parent,
              inputId: typeof source === "string" && /^[\w-]{1,200}$/.test(source) ? source : undefined,
              question,
              next,
              additions: [],
            })
          }
        } else if (m.role === "assistant" && last && m.parentID === parent) {
          previewId = !m.finish && !m.error && !m.synthetic ? row.id : undefined
          last.answer = m.finish === "stop" && !m.error && !m.synthetic ? body(row.id, false) : undefined
        } else throw changed()
      }
      if (guides.size) throw changed()
      const at = head ? turns.findIndex((t) => t.next.chain === head.chain && t.next.digest === head.digest) : -1
      if (head && at < 0) throw changed()
      const prior = turns[at],
        turn = turns[at + 1]
      const view: import("./live/harness-view.js").NativeView & {
        busy: boolean
        pending: boolean
        pid?: number
        inputId?: string
      } = { busy, pending }
      if (typeof owners[0]?.process_id === "number") view.pid = owners[0].process_id
      if (turn?.inputId) view.inputId = turn.inputId
      if (head?.client && prior?.additions.length) view.settled = prior.additions
      if (!turn) return view
      const rows = db
        .prepare(
          "SELECT turn_id,status,error_type,cancelled_by_user,completed_at FROM turn_usage WHERE session_id=? AND user_message_id=? LIMIT 2",
        )
        .all(id, turn.id)
      const r = rows[0]
      if (rows.length > 1 || (r && typeof r.turn_id !== "string")) throw changed()
      const { question, answer, next, additions } = turn
      if (!r?.completed_at) {
        if (!busy || turn !== turns.at(-1) || r?.error_type || r?.cancelled_by_user) throw changed()
        view.live = {
          id: digestText(JSON.stringify([id, turn.id])),
          inputs: [{ key: digestText(JSON.stringify([id, turn.id])), text: question }, ...additions, ...admitted],
        }
        if (previewId) {
          // Partial text can be absent or split during a tool step. Never fall
          // back to reasoning blocks or arbitrary part payloads.
          try {
            view.live.preview = body(previewId, false)
          } catch {
            /* wait for a visible text part */
          }
        }
      } else if (r.status === "completed" && !r.error_type && !r.cancelled_by_user && answer)
        view.delta = { question, answer, next, ...(additions.length ? { additions } : {}) }
      else if (r.cancelled_by_user || r.status === "failed")
        view.delta = {
          question,
          answer: r.cancelled_by_user ? "已中断" : "本次回复未完成",
          outcome: r.cancelled_by_user ? "interrupted" : "failed",
          next,
          ...(additions.length ? { additions } : {}),
        }
      else throw changed()
      return view
    },
    !head,
    true,
  )
  if (!read) throw changed()
  return read
}
