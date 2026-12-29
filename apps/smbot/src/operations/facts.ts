import type { Entry } from "./ledger.js"
import type { Evidence, Sources } from "./sources.js"
import type { Context } from "./semantic.js"
import { consistency } from "./consistency.js"

type Facts = Required<Pick<Context, "checks" | "observations" | "indicators" | "constraints">> & Context
type Prior = { entry: Entry; evidence: Evidence; sameRoom: boolean }

export function factSet(): Facts {
  return { identities: [], checks: [], observations: [], indicators: [], constraints: [] }
}

// Never split a delivery from arbitrary quoted text in the transcript.
// Only use this item's last structured result and the decision before it.
export function deliveryFacts(sources: Sources, r: Entry, e: Evidence, c: Facts) {
  if (!sources.routing || !e.answer || e.answer === "（敏感内容已隐藏）") return
  if (e.steps === "（敏感内容已隐藏）") return
  const rows = sources.routing
    .prepare("SELECT kind,text FROM sr_history WHERE item_id=? ORDER BY seq DESC LIMIT 100")
    .all(r.ref.id)
    .reverse()
  const last = rows.map((x) => x.kind).lastIndexOf("result")
  if (last < 0 || rows[last]?.text !== e.answer) return
  const past = rows.slice(0, last)
  // An item's original timestamp can predate a follow-up decision. Its current
  // evidence includes the last 100 rows, including the final result.
  const blocked = (text: string) =>
    /(?:配置|服务|授权).{0,20}(?:变化|变更).{0,28}(?:未执行|恢复原服务|重新授权)|^(?:本次)?执行受阻/.test(
      text,
    )
  const previousBlocks = past.filter((x) => x.kind === "result" && blocked(String(x.text)))
  const wasBlocked =
    blocked(e.answer) ||
    (r.status === "已关闭" && /结果 blocked\b/.test(e.receipt) && previousBlocks.length > 0)
  if (wasBlocked && (r.status === "已关闭" || r.status === "目标受阻" || /结果 blocked\b/.test(e.receipt))) {
    const repeat = previousBlocks.length > 0 && blocked(e.answer)
    if (repeat) c.indicators.push("重复失败")
    c.observations.push({
      kind: "任务未达成",
      result:
        "配置或授权变化导致任务未执行" +
        (repeat ? "，同一事项重复受阻" : "") +
        (r.status === "已关闭" ? "，此后关闭跟进，关闭前未见完成回执" : ""),
    })
    return
  }
  if (r.status === "已关闭" && /主动取消|本人取消|已取消/.test(e.answer) && !/已发送|部分成功/.test(e.answer))
    c.constraints.push("已取消")
  const recovery = past.some((x) => x.kind === "system" && /自动恢复|重新尝试|重试/.test(String(x.text)))
  if (r.status === "处理结束" && !blocked(e.answer) && (previousBlocks.length || recovery)) {
    c.indicators.push("中断恢复")
    c.checks.push("较早执行曾受阻，后续已有完成结果。按最终交付评估，保留中断经过")
  }
  if (past.some((x) => x.kind === "system" && /交回|接手/.test(String(x.text)))) c.indicators.push("执行接管")
  const index = past.map((x) => x.kind).lastIndexOf("answer")
  if (index < 0) return
  const request = String(past[index]!.text).normalize("NFKC")
  if (!/起草|拟一|写|修改|改成|草稿|交稿|正文|句|字以内/.test(request)) return
  const split = e.answer.lastIndexOf("\n依据：")
  if (split <= 0) return
  const body = e.answer.slice(0, split).trim()
  c.draft = { body, evidence: e.answer.slice(split + 4) }
  if (!body) return
  const size = Array.from(body).length
  const sentences = body.split(/[。！？!?]+/u).filter((p) => p.trim()).length
  const limit = Number(
    request
      .match(/(?:不超过|最多|至多|限)\s*(\d+)\s*字|(\d+)\s*字(?:以?内|以下)/)
      ?.slice(1)
      .find(Boolean),
  )
  const count = request.match(/(?:写|保持|仅|只要|用|分成|给出)\s*([一二两三四五\d])\s*句/)?.[1]
  const expected = count && (Number(count) || "零一二三四五".indexOf(count.replace("两", "二")))
  const summary =
    "交稿正文 " +
    size +
    " 字、" +
    sentences +
    " 句，另列依据不计入字数和句数" +
    (limit ? "，上限 " + limit + " 字" : "") +
    (expected ? "，要求 " + expected + " 句" : "")
  c.checks.push(summary)
  if ((limit && size > limit) || (expected && sentences !== expected)) {
    c.observations.push({ kind: "回复格式", result: summary })
  } else if (limit || expected) c.constraints.push("正文合规")
  if (/(?:^|\n)\s*(?:正文|依据)[：:]/.test(body)) {
    c.indicators.push("正文标签")
    c.checks.push("正文保留了分栏标签，检查复制后的排版")
  }
  const prior = past.slice(0, index)
  if (
    /修改|改成|重写|调整|去掉|删掉|返工|重新起草/.test(request) &&
    prior.some((x) => x.kind === "answer") &&
    prior.some((x) => x.kind === "result" && String(x.text).includes("\n依据："))
  ) {
    c.indicators.push("返工再交")
    c.checks.push("本人要求修改后有新交稿，分别检查新稿和首稿返工原因")
  }
}

const filename = /^[\p{L}\d_(). -]{1,180}\.(?:txt|csv|md|pdf|json|xlsx?|docx?|log|png|zip|pptx?)$/iu
const digest = /\b[a-f0-9]{4,64}\b/gi
function fileFacts(e: Evidence, prior: Evidence[], c: Facts) {
  const q = e.question.normalize("NFKC")
  if (!/文件名|文件名称|哈希前|哈希.*前.{1,3}位|校验值前|sha-?256.{0,8}前/i.test(q)) return
  const parts = e.answer
    .trim()
    .split(/[|｜\n]/)
    .map((v) => v.trim())
  const name = parts.find((v) => filename.test(v))
  if (name) {
    c.indicators.push("文件名核对")
    c.checks.push("答复含独立文件名，不是网址或完整路径")
    c.constraints.push("文件名")
  } else if (/文件名/.test(q)) return
  const n = q.match(/前\s*(\d+|四|八|六|十二)\s*位/)?.[1]
  const length = n && (Number(n) || ({ 四: 4, 六: 6, 八: 8, 十二: 12 } as Record<string, number>)[n])
  const short = parts.at(-1)
  const prefix =
    length && short && short.length === length && /^[a-f\d]+$/i.test(short) ? short.toLowerCase() : undefined
  const recent = /上(?:一)?轮(?:答|回)/.test(q) ? prior.slice(0, 1) : prior
  const matching = name
    ? recent.filter((p) => [p.answer, p.question].some((t) => t.split(/[^\p{L}\d_.-]+/u).includes(name)))
    : recent
  if (name && matching.length) c.checks.push("本会话历史中找到同名文件")
  if (prefix) {
    const values = matching
      .flatMap((p) => p.answer.match(digest) ?? [])
      .filter((v) => v.length >= prefix.length)
    if (values.some((t) => t.toLowerCase().startsWith(prefix))) {
      c.checks.push("答复与同会话历史记录的校验值前缀一致")
      c.constraints.push("前缀一致")
    } else if (values.length === 1 && /上(?:一)?轮(?:答|回)/.test(q)) {
      c.observations.push({ kind: "文件一致性", result: "回复的校验值前缀与上轮答复不符" })
    }
  }
  if ((name && matching.length && !n) || c.constraints.includes("前缀一致")) c.constraints.push("文件已核对")
}

// Check only explicit pipe-delimited contracts on the original, visible reply.
// Never send identifiers, or infer that a file was written from a matching reply.
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
function identifierFacts(q: string, answer: string, previous: Evidence | undefined, c: Facts) {
  if (!/uuid/i.test(q) || /(?:无需|不用|不要|不必|不再|禁止)(?:保留|追加|生成|添加)/.test(q)) return
  const v4 = /小写\s*uuid\s*v4\b/i.test(q) && /\|\s*加/.test(q)
  const retain = /(?:保留原\s*uuid|原\s*uuid\s*(?:必须)?保留)/i.test(q)
  const tail = /末尾.{0,24}竖线.{0,24}12\s*位小写十六进制/.test(q)
  if (!v4 && !(retain && tail)) return
  const [prefix, id, suffix, extra] = answer.split(/\r?\n/, 1)[0]!.split("|")
  if (!prefix || id === undefined || extra !== undefined || (!tail && suffix !== undefined)) return
  const invalid = (result: string) => c.observations.push({ kind: "回复格式", result })
  if (!uuid.test(id)) return invalid("答复的标识字段不符合 UUID 格式")
  if (v4 && (id !== id.toLowerCase() || id[14] !== "4" || !/[89ab]/.test(id[19]!)))
    return invalid("答复的标识字段不是要求的小写 UUID v4")
  c.checks.push(v4 ? "本地已核对小写 UUID v4 格式" : "本地已核对 UUID 格式")
  if (tail) {
    if (!suffix || !/^[\da-f]{12}$/.test(suffix)) return invalid("末段缺失或不是 12 位小写十六进制串")
    c.checks.push("末尾竖线后是 12 位小写十六进制串")
  }
  if (retain) {
    const last = previous?.answer.match(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi)
    if (last?.length !== 1) return
    if (last[0] !== id) return invalid("要求保留原 UUID，回复标识与本会话上轮不符")
    c.checks.push("本会话 UUID 与上轮一致")
  }
  if (answer.trimEnd().includes("\n")) return
  c.checks.push("仅核对可见的标识字段，不能证明随机来源或文件操作")
  c.constraints.push("标识已核对")
}

function capability(q: string) {
  if (/(?:本地|工作|文件).{0,4}(?:路径|目录)|工作区在/.test(q)) return "工作目录需求"
  if (
    /(?:给我|发|提供|生成|导出|交付|下载|写|做|制作|创建|整理).{0,18}(?:word\b|docx|pdf|excel|附件|电子表格)/i.test(
      q,
    )
  )
    return "文件交付需求"
}

export function turnFacts(r: Entry, e: Evidence, past: Prior[], c: Facts) {
  const q = e.question.normalize("NFKC").trim()
  const a = e.answer
  const room = past.filter((x) => x.sameRoom).map((x) => x.evidence)
  consistency(q, a, room[0]?.answer, c.checks, c.indicators, c.observations)
  const demand = capability(q)
  if (demand && /不能|不支持|没有|没办法|无法|不具备|做不了/.test(a)) {
    c.indicators.push(demand)
    if (demand === "文件交付需求")
      c.checks.push("存在文档交付需求，区分替代正文与实际文件。能力限制本身不是执行故障")
    if (room.some((p) => capability(p.question) === demand)) c.indicators.push("重复询问")
  }
  if (/最初|最早|第一(?:条|轮)|一开始/.test(q) && /消息|历史|聊天|对话|说|发/.test(q)) {
    c.indicators.push("历史边界")
    c.checks.push("仅有历史片段，无法证明会话首条内容，不能据片段顺序判错")
  }
  if (r.status === "已取消" && /已取消|未发送/.test(a) && !/已发送|成功发送/.test(a)) {
    c.constraints.push("已取消")
    c.checks.push("取消记录与未执行答复相符，不据此推断执行失败")
  }
  if (r.signal === "执行失败") {
    c.observations.push({
      kind: "任务未达成",
      result: /会话恢复失败|无法恢复.{0,6}会话/.test(a)
        ? "原会话恢复失败，本轮任务未完成，是否已部分写入需要核对"
        : "执行回执为失败。解释或保护措施可能合理，本轮请求仍未完成",
    })
  }
  const norm = (v: string) => v.normalize("NFKC").replace(/\s+/g, " ").trim()
  const related = past.filter(
    (x) => x.entry.environment === r.environment && norm(x.evidence.question) === norm(q),
  )
  if (q.length >= 6 && q !== "(敏感内容已隐藏)" && related[0]?.entry.signal === "执行失败") {
    if (r.signal === "执行失败") {
      c.indicators.push("重复失败")
      c.checks.push("同成员同执行环境的相同请求再次失败，核对会话恢复与重试")
    } else if (!r.signal && r.status.startsWith("回复完成")) {
      c.indicators.push("重试成功")
      c.checks.push("相同请求在失败后已获得完成回执，业务结果另行核验")
    }
  }
  if (
    /^(?:你好|您好|嗨|hi|hello|早上好|在吗)[呀啊嘛吗哦~!！?？。👋\s]*$/iu.test(q) &&
    /文件|原件|哈希|路径/.test(a) &&
    /仍|还保留|未变|依然|还在|完好/.test(a) &&
    !e.steps &&
    !/此前|上次|当时|无法确认/.test(a)
  ) {
    c.observations.push({
      kind: "历史状态",
      result: "仅问候却带出历史文件状态，本轮未见重新核实的记录，不能据此确认文件当前状态",
    })
  }
  if (
    /聊天记录|私聊|消息记录/.test(q) &&
    /read_team_chat/.test(e.steps ?? "") &&
    /\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d/.test(a) &&
    !/北京时间|中国标准时间|时区|UTC|GMT|[+-]\d\d:\d\d|\dZ\b|当地时间/i.test(a)
  ) {
    c.observations.push({
      kind: "时区待核",
      result: "聊天查询返回 UTC 时间，答复中的消息时间未注明时区，需核对展示时间，不据此推断日程冲突",
    })
  }
  if (r.ref.source === "数字员工") {
    fileFacts(e, room, c)
    identifierFacts(q, a, room[0], c)
  }
}
