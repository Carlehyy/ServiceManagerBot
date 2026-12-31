import { deliveryFacts, turnFacts, factSet } from "./facts.js"
import { versionCheck, checkTiming, inspectDelivery, type Observation } from "./checks.js"
import { day, type Entry, type Snapshot } from "./ledger.js"
import { signatureOf, hash, type Evidence, type Sources } from "./sources.js"
import { type Context, redactor } from "./semantic.js"

// Associate explicit references only. The current summary may have changed after
// this reply, so reconstruct the evidence from timestamped deliveries and actions.
function progress(
  sources: Sources,
  rows: Entry[],
  r: Entry,
  { question, answer }: Evidence,
  observations: Observation[],
) {
  const db = sources.routing
  if (!db) return []
  const refs = new Set([...question.normalize("NFKC").matchAll(/#\s*(\d{1,12})\b/g)].map((m) => m[1]!))
  const facts: string[] = []
  const discrepancies: string[] = []
  let index = 0
  for (const n of [...refs].slice(0, 8)) {
    index++
    const items = db
      .prepare("SELECT id,title FROM sr_active_items WHERE owner_id=? AND title LIKE ? LIMIT 50")
      .all(r.ref.uid, "%" + n + "%")
      .filter((i) => new RegExp("#\\s*" + n + "(?!\\d)").test(String(i.title)))
    const item = items[0]?.id
    if (items.length !== 1 || !item || !rows.some((e) => e.ref.source === "事件中枢" && e.ref.id === item))
      continue
    const delivered = db
      .prepare(
        "SELECT count(*) n,max(created) latest FROM sr_deliveries WHERE owner=? AND item=? AND created<=?",
      )
      .get(r.ref.uid, item, r.ref.at)!
    const version = sources.versionAt?.(r.ref.uid, String(item), r.ref.at)
    if (version) facts.push("#" + n + " 当时最新交稿版次为 V" + version)
    if (delivered.n || version) {
      const violation = versionCheck(question, answer, n, index, version)
      if (violation) discrepancies.push(violation)
    }
    if (!delivered.n) continue
    const revised = db
      .prepare("SELECT 1 FROM sr_steps WHERE owner=? AND item=? AND kind='本人要求修改' AND at>=? AND at<=?")
      .get(r.ref.uid, item, delivered.latest!, r.ref.at)
    facts.push(
      "#" +
        n +
        " 截至回复时已有 " +
        delivered.n +
        " 次交稿记录" +
        (revised ? "，最近交稿后又要求修改，尚无更新交稿记录" : ""),
    )
  }
  if (discrepancies.length) observations.push({ kind: "交稿版次", result: discrepancies.join("；") })
  return facts
}

export function contextFor(sources: Sources, s: Snapshot, r: Entry, e: Evidence): Context {
  const { uid, owner, source, id, at } = r.ref
  const identities = sources.auth
    .listUsers()
    .flatMap((u) => [u.username, u.name, u.displayName, u.email])
    .filter((v): v is string => !!v)
  const rows = [...s.entries.values()].filter(
    (x) =>
      x.ref.uid === uid &&
      x.ref.owner === owner &&
      !x.concealed &&
      !x.parent &&
      x.profile?.exercise === r.profile?.exercise,
  )
  const facts = factSet()
  const { checks, observations } = facts
  const past: Parameters<typeof turnFacts>[2] = []
  const previous: NonNullable<Context["previous"]> = []
  if (sources.routing) {
    for (const row of sources.routing
      .prepare("SELECT DISTINCT agent_name FROM sr_active_items WHERE owner_id=? AND agent_name IS NOT NULL")
      .all(uid))
      identities.push(String(row.agent_name))
  }
  if (source === "超级助理") checks.push(...progress(sources, rows, r, e, observations))
  const redact = redactor(identities)
  if (source === "事件中枢") deliveryFacts(sources, r, e, facts)
  if (source !== "事件中枢") {
    const member = sources.auth.pluginIdentity(uid)
    if (!member || hash(member.owner) !== owner) throw Error("owner changed")
    const read = sources.reader()
    const conversation =
      source === "数字员工"
        ? sources.digital.prepare("SELECT conversation_id FROM digital_employee_messages WHERE id=?")
        : undefined
    const cid = conversation?.get(id)?.conversation_id
    const get = (x: Entry) => {
      const sample = read(x.ref, member.owner)
      if (sample && signatureOf(sample) === x.signature) return sample.evidence
    }
    const similar: Entry[] = [r]
    const template = (t: string) =>
      redact(t)
        .replace(/〔文件名\d+〕/g, "〔文件名〕")
        .replace(/\s+/g, " ")
        .trim()
    const target = template(e.question)
    let compared = 0
    for (const x of rows.sort((a, b) => b.ref.at - a.ref.at)) {
      if (x.key === r.key || x.ref.source !== source) continue
      // Digital timestamps are start times. Concurrent runs may start later and finish earlier.
      const finished = x.ref.at + (x.elapsed ?? 0)
      // Later turns contribute only durations. Never use their answers as
      // earlier history or expose their text to the model.
      if (x.ref.at > at + day) continue
      if (x.ref.at < at - day && previous.length >= 2 && past.length >= 40) break
      const sameRoom = !!(conversation
        ? cid && conversation.get(x.ref.id)?.conversation_id === cid
        : x.ref.room && x.ref.room === r.ref.room)
      const prior =
        finished < at &&
        ((sameRoom && previous.length < 2) ||
          (past.length < 40 && (sameRoom || (x.ref.at >= at - day && x.environment === r.environment))))
      const compare =
        source === "数字员工" &&
        r.elapsed &&
        x.elapsed &&
        !x.signal &&
        !r.signal &&
        x.ref.at >= at - day &&
        compared < 50 &&
        target.length >= 8
      if (!prior && !compare) continue
      const p = get(x)
      if (!p) continue
      if (prior) past.push({ entry: x, evidence: p, sameRoom })
      if (prior && sameRoom && previous.length < 2)
        previous.unshift({ question: p.question, answer: p.answer })
      if (compare) {
        compared++
        if (template(p.question) === target) similar.push(x)
      }
    }
    turnFacts(r, e, past, facts)
    const local = similar.filter((x) => x.environment === r.environment)
    const peers = local.length >= 3 ? local : similar
    const same = peers.every((x) => x.environment === r.environment)
    const later = peers.some((x) => x.ref.at + (x.elapsed ?? 0) > at + (r.elapsed ?? 0))
    checkTiming(
      peers.map((x) => x.elapsed ?? 0),
      e.question,
      checks,
      observations,
      facts.indicators,
      (same ? "同一助手" : "不同助手，仅作对照，需同环境复测") + (later ? "，含事后补齐的耗时" : ""),
    )
    if (similar.length >= 3)
      facts.slowerPeers = similar
        .filter((x) => x !== r && (x.elapsed ?? 0) >= 90000 && x.ref.at < at)
        .map((x) => x.key)
  }
  if (source === "数字员工") inspectDelivery(sources, id, e, checks, observations)
  checks.push(...observations.map((o) => o.kind + "核验：" + o.result))
  return { ...facts, identities, previous }
}
