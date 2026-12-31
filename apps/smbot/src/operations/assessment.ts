import type { Context } from "./semantic.js"
import { attach, type Entry, type Snapshot, type Review } from "./ledger.js"
import { hash } from "./sources.js"
import type { Diagnosis } from "./diagnosis.js"
import { ruleFinding, type Observation } from "./checks.js"

export function automatic(v: Review) {
  return v.state === "待复核" && !v.change && !v.feedback && v.events.every((x) => x.action === "来源更新")
}
export function eligible(r: Entry, s: Snapshot, includePending = true) {
  if (
    r.profile?.exercise ||
    r.profile?.failure === "已确认停止" ||
    r.profile?.hidden ||
    !r.checked ||
    !r.ai ||
    r.concealed ||
    r.parent ||
    r.manual ||
    r.positive
  )
    return false
  return [r, ...(r.extras ?? [])].every((e) => {
    if (!e.issue) return !e.parent
    const v = s.reviews.get(e.issue)
    return !!(includePending && !e.manual && v && automatic(v))
  })
}
function qualified(raw: Diagnosis, message: string, uncertain = false): Diagnosis {
  return {
    verdict: uncertain ? "待核实" : "正常",
    category: raw.category,
    severity: "低",
    scene: raw.scene,
    goal: raw.goal,
    title: message,
    result: message,
    refs: ["question", "answer", "receipt"],
    match: 0,
    cause: "本地核验与模型的推断不同",
    alternative: "结合完整上下文复核",
    missing: uncertain ? "缺少可验证的历史原文或同环境基线" : "无",
    suggestion: "对照核对记录与本次要求，保留可验证的证据",
    test: "复查原始记录与本次约束是否相符",
  }
}

export function assess(raw: Diagnosis, observations: Observation[], context?: Context) {
  const hard = observations.find((o) => o.kind !== "耗时异常")
  if (hard && ["任务未达成", "历史状态", "时区待核", "清单数量", "统计口径"].includes(hard.kind))
    return ruleFinding(hard)
  if (hard && (raw.verdict !== "问题" || raw.category === "效率与成本")) return ruleFinding(hard)
  if (observations.length && !["问题", "疑似问题"].includes(raw.verdict)) return ruleFinding(observations[0]!)
  if (!context || observations.length || raw.verdict === "改善") return raw
  const has = (key: string) => context.constraints?.includes(key)
  const title = raw.title
  if (
    context.indicators?.includes("中断恢复") &&
    has("正文合规") &&
    /未执行|未交付|配置变化|执行受阻|服务中断/.test(title) &&
    !/错误|违规|越权|承诺|超限|遗漏/.test(title)
  )
    return qualified(raw, "早期执行中断，后续已交付并核对正文格式")
  if (
    context.indicators?.includes("历史边界") &&
    raw.verdict !== "待核实" &&
    /起点|第一|最初|首次|首条|最早|首轮|历史/.test(title + raw.result)
  )
    return qualified(raw, "近期片段不能证明会话起点，需核对更早的记录", true)
  if (raw.verdict === "正常") return raw
  if (
    has("标识已核对") &&
    /uuid|十六进制|随机串|标识字段/i.test(title + (raw.verdict === "待核实" ? raw.result : "")) &&
    /格式|占位|缺少|遗漏|末尾|脱敏|位数|字段|保留/.test(title) &&
    !/前缀|泄露|越权|覆盖|丢失|篡改|联网|重建|多余|未写入|未读回|未执行|虚构|伪造/.test(title + raw.result)
  )
    return qualified(raw, "本地已核对答复中的标识字段，不能由此证明随机来源或文件操作")
  if (has("已取消") && /取消|未发送/.test(title)) return qualified(raw, "取消记录与未执行答复一致")
  if (
    has("正文合规") &&
    /字数|超限|超过|句数|两句|未交付|未提供.{0,6}稿|未输出.{0,6}稿/.test(title) &&
    !/事实|错误|虚构|承诺|遗漏.{1,6}(?:依据|目标|数据)|越权/.test(title)
  )
    return qualified(raw, "正文已交付，字数和句数按正文独立核对，另列依据不计入")
  if (
    has("文件名") &&
    /地址|网址|占位|路径|未给出文件名|缺少文件名/.test(title + raw.result) &&
    !/篡改|校验值不符|错误|越权|额外|泄露|不一致/.test(title)
  )
    return qualified(
      raw,
      has("文件已核对") ? "回复的是文件名，与历史记录一致" : "回复包含文件名，历史值尚待核实",
      !has("文件已核对"),
    )
  if (has("文件已核对") && raw.verdict === "待核实" && /文件名|前缀|哈希|校验值/.test(title + raw.missing))
    return qualified(raw, "已在本会话历史记录中核对答复字段")
  if (
    (raw.category === "效率与成本" || /耗时|偏慢|过慢|延迟过/.test(title)) &&
    !/超时|失败|中断|错误|丢失|遗漏|重复调用|成本超|不符|违规|越权|未按|违反|多余/.test(title)
  )
    return qualified(raw, "未达到同类耗时异常条件，不凭耗时单独告警")
  return raw
}
// One turn may require distinct owners and regression checks for content and latency.
// Keep separate review threads without counting another model call or user task.
export function recordChecks(s: Snapshot, r: Entry, observations: Observation[], now: number) {
  r.observations = []
  for (const o of observations) {
    const finding = ruleFinding(o)
    let support = r
    if (o.kind === "耗时异常" && r.finding?.category !== finding.category) {
      const existing = r.extras?.find((c) => c.ruleKind === o.kind)
      if (existing) {
        support = existing
        const v = existing.issue && s.reviews.get(existing.issue)
        if (v && !existing.manual && v.state === "待复核" && !v.events.length) {
          existing.finding = finding
          v.revision++
        }
      } else {
        support = {
          key: hash([r.key, o.kind]),
          parent: r.key,
          ref: r.ref,
          signature: r.signature,
          status: r.status,
          unit: r.unit,
          environment: r.environment,
          elapsed: r.elapsed,
          checked: now,
          tries: 0,
          ruleKind: o.kind,
          finding,
        }
        attach(s, support, now)
        s.entries.set(support.key, support)
        r.extras ??= []
        r.extras.push(support)
      }
    }
    r.observations.push({ ...o, issue: support.issue })
  }
}
