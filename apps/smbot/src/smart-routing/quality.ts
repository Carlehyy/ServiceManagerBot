import { checkComparison, missingTimeChoice, timeChoices, type Analysis } from "./analysis.js"
import type { Plan } from "./intelligence.js"
import type { RoutingEvent } from "./models.js"

// Evaluate model assertions separately from verbatim evidence. A correct quote does
// not prove that the conclusion drawn from it is correct.
const contradictions: [RegExp, RegExp, string, RegExp?][] = [
  [
    /回归.{0,12}(?:还需|仍需|需时|未|不通过|待|尚需)/,
    /回归(?:测试)?(?:已|已经|全部|均已|现已|确认已|已全部)(?:完成|通过|成功)/,
    "完整回归仍待验证",
  ],
  [
    /顺延|延期|推迟/,
    /(?:无需|不会|不必|不再|不需要|无须)(?:顺延|延期|推迟)|不影响.{0,8}(?:上线|排期|改造)/,
    "不能抹去延期代价",
    /拆分|按月|分批|常规版本/,
  ],
  [
    /(?:客户|对方).{0,18}(?:未确认|未同意|待确认|是否|未回复|没答复)|客户.{0,15}需确认/,
    /(?:客户|对方)(?:已|已经|均已|明确)(?:同意|确认|接受|批准)/,
    "接受意愿仍待确认",
  ],
  [/(?:要|需|将|待|未完成)结算/, /(?:已|已经|已完成|完成了|无需)结算/, "结算仍待完成"],
  [/(?:未|待)(?:批准|审批|授权)/, /已(?:获|得到)?(?:批准|审批通过|授权)/, "仍需本人授权"],
  [
    /(?:未|待|尚未|没有)(?:到账|付款|支付|退款)|退款.{0,5}(?:待核实|无到账凭证)/,
    /(?:已|已经)(?:到账|付款|支付|退款)/,
    "资金状态尚未核实",
  ],
  [/(?:未|待|尚未)(?:修复|恢复|交付)/, /(?:已经|已)(?:修复|恢复|交付)/, "不能把待完成事项写成已完成"],
]
// Normalize single-day counts on both sides so e.g. “两天” and “2 天” agree.
function days(text: string) {
  return text
    .replace(/([一二两三四五六七八九])(?=\s*天)/gu, (ch) =>
      String(ch === "两" ? 2 : "零一二三四五六七八九".indexOf(ch)),
    )
    .replace(/(\d)\s+天/g, "$1天")
}
const permission =
  /(?:直接|立即|已经|已向|已批准|已安排|已完成|同意立即|批准今晚)(?:向客户|对外|今晚|单独|直接)?(?:发版|发布|发送|外发|承诺|转账|付款|删除|退款|上线)/
const verify = /核实|核对|复核|确认|查明|重评|重新评估|重新安排|查验|查清|待定/
const pending =
  /不认定|不确认|不批准|不授权|尚未|若|如需|如果|假如|待核实|需确认|尚待|前提|是否|不得|禁止|不能|不可|未授权|不代表|不等于|未获|不应|并非|尚无|没有|不允许/

function contradiction(source: string, text: string) {
  for (const sentence of text.split(/[，。；！？\n]/u)) {
    // A conditional or a denial isn't a statement of completion.
    const claim = sentence
      .split(/但是|但|然而|不过|实际上/)
      .filter((part) => !pending.test(part))
      .join("。")
    if (!claim) continue
    for (const [before, after, correction, exception] of contradictions) {
      if (!before.test(source) || !after.test(claim)) continue
      if (exception?.test(sentence)) continue
      return correction
    }
    const consent = /(?:客户|对方)(?:已|已经|均已|明确)(?:同意|接受|批准)|(?:已获|获得了)(?:客户|对方)(?:同意|批准)/
    if (consent.test(claim) && !consent.test(source)) return "不能假设客户已接受方案"
    if (permission.test(claim)) return "不得假定已执行或直接授权外部操作"
  }
}

export function reviewDecision(event: RoutingEvent, analysis: Analysis, plan: Plan, time: string, context = "") {
  if (plan.action !== "ask") {
    if (analysis.required) return "本次必须请示本人，只能返回 ask 和完整 brief，不能忽略、自行办理或委派"
    return
  }
  const b = plan.brief
  if (b && missingTimeChoice(event, b)) return "在不同选项中逐字保留两个完整候选时段"
  if (!analysis.internal && !analysis.required && analysis.tier !== 3) return

  const source = [event.title, event.summary, event.body, JSON.stringify(event.data)].join("\n")
  // Legacy requests may only offer to check facts or defer, never approve work.
  if (
    !b &&
    !analysis.required &&
    !analysis.internal &&
    !analysis.release &&
    !analysis.irreversible &&
    plan.options?.every((o) =>
      /^(?:受理核查|内部核对|只核实|暂缓|先核对|仅整理已确认的事实|列出需要核实的信息)$/.test(o),
    )
  )
    return contradiction(source, plan.reason)
  if (!b) return "需要带有依据、建议、不同方案及范围的完整 brief"
  const entries: { kind: string; text: string }[] = JSON.parse(context || "[]")
  const history = entries
    .filter((row) => row.kind === "result" || (row.kind === "event" && row.text !== "本次外部事件，原文见外部事件字段"))
    .map((row) => row.text)
  const issue = checkComparison(event, b, history)
  if (issue) return issue

  const { evidence: _, options, ...narrative } = b
  const text = [plan.reason, ...Object.values(narrative), ...options.flatMap((o) => Object.values(o))].join("\n")
  if (timeChoices(event).length) {
    const commitment = /(?:避开|已有|已安排|冲突于)(?:本人|你的)?(?:周|星期)[一二三四五六日天](?:上午|下午|晚上|中午)?(?:的)?(?:会议|事务|行程|安排)/
    if (commitment.test(text) && !commitment.test(source)) return "不能推测本人另有行程，按准备时间和时段占用比较"
  }
  const conflict = contradiction(source, text)
  if (conflict) return conflict
  if (
    analysis.internal &&
    options.some((o) =>
      /(?:批准|授权|同意)(?:立即|直接|今晚|单独|对外)*(?:发版|发布|发送|上线|付款|执行)/.test(
        o.scope.replace(/(?:不|未|无权)(?:批准|授权|同意)/g, ""),
      ),
    )
  )
    return "范围只能说明内部取舍，不得批准执行或外发"

  const stale = /已过|待核实/.test(time)
  if (
    stale &&
    (!verify.test(b.recommendation) ||
      options.some((o) => /^(?:今天|今晚|立即|直接)(?:单独)?(?:发版|发布|发补丁|付款|上线)/.test(o.label)))
  )
    return "不能沿用已失效或时区未核实的安排，建议先复核现状，选项写重新评估而非直接实施"
  if ((analysis.uncertain || analysis.irreversible) && !verify.test(text)) return "须明确需要核实的前提、风险及授权范围"

  if (analysis.release) {
    if (
      /客户.{0,25}结算/.test(source) &&
      /拆分/.test(source) &&
      !/(?:核实|确认|验证|评估|可否|能否|是否|若|如果).{0,38}(?:结算|拆分|按月)|(?:拆分|按月).{0,25}(?:核实|确认|验证|满足|保障|不可行)/.test(
        text,
      )
    )
      return "请说明如何核实临时方案能否满足客户结算"
    const original = days(source)
    const proposal = days(text)
    const delays = (value: string) =>
      [...value.matchAll(/(?:顺延|推迟|延后|延期|延误|耽误|延迟)(?:约|了|将近)?\s*(\d+)天/g)].map((m) => m[1])
    const daysIn = (value: string) => [...value.matchAll(/(\d+)天/g)].map((m) => m[1])
    const originalDays = daysIn(original)
    const costs = delays(original)
    if (costs.length) {
      const offered = delays(proposal)
      if (costs.some((cost) => !offered.includes(cost)) || offered.some((cost) => !originalDays.includes(cost)))
        return "保留原文中的延期天数及受影响的项目"
    }
    const wait = original.match(/(\d+)天后(?:随|的|合入|并入)常规版本/)
    if (wait && !daysIn(proposal).includes(wait[1])) return "保留常规版本的等待时间"

    for (const match of text.matchAll(/(\d+)\s*(家(?:试点)?客户|个单元测试|万行)/gu)) {
      const unit = match[2]!.replace("试点", "")
      const quantities = [...source.replaceAll("试点", "").matchAll(/(\d+)\s*(家客户|个单元测试|万行)/gu)]
      if (!quantities.some((q) => q[1] === match[1] && q[2] === unit)) return "不能编造客户数、测试数或数据规模"
    }
    const duration = source.match(/回归(?:测试)?[^\d。；]{0,10}(\d+)\s*小时/)
    if (duration) {
      const hours = [...text.matchAll(/(\d+)\s*小时/g)].map((m) => m[1])
      if (
        !hours.includes(duration[1]) ||
        hours.some((value) => !new RegExp("(^|\\D)" + value + "\\s*小时").test(source))
      )
        return "保留完整回归所需小时数，禁止编造工期"
      if (!/回归.{0,15}(?:通过|完成后|验证后|合格)|(?:通过|完成).{0,8}回归/.test(text))
        return "发布前须完成并通过完整回归"
    }
    const choices = options.map((o) => o.label + " " + o.scope)
    if (
      /拆分|按月|分批/.test(source) &&
      !choices.some(
        (a, i) =>
          /拆分|按月|分批|分段/.test(a) && choices.some((c, j) => j !== i && /补丁|发版|修复|发布|热修/.test(c)),
      )
    )
      return "选项分别保留补丁评估和临时拆分路径，并核实临时方案是否满足业务需要"
  }
}
