import { draftReferences, oneLine, secondLink } from "../reply-contracts.js"
import { consistency } from "./consistency.js"
import type { Observation } from "./checks.js"
import { hash, type Sample, type Source } from "./sources.js"

// Persist only a vocabulary, numeric measurements and equality keys. In particular,
// never store the user's words in the cohort index or use them as task instructions.
const intents: [RegExp, string][] = [
  [/周报|周工作总结|本周.*汇报/, "周报"],
  [/月报|月度总结/, "月报"],
  [/工单|报障/, "工单"],
  [/纪要|会议记录/, "会议纪要"],
  [/项目进展|项目进度|里程碑/, "项目进展"],
  [/目录|工作区|路径/, "工作目录"],
  [/生成|提供|交付|导出|下载|写入|发送|创建|制作|整理/, "交付"],
  [/审批|准入|风险评估/, "审核"],
  [/知识|制度|条款|政策/, "知识查询"],
  [/日程|会议|提醒/, "日程"],
  [/报告|汇报/, "报告"],
  [/待办|任务/, "任务"],
]
const file = /文档|文件|附件|表格|word\b|docx?|pdf|excel|xlsx?|pptx?/i

// Classify explicit run labels only. A request to write an acceptance report,
// explain load testing or review a test plan is ordinary business traffic.
function exercise(q: string) {
  // A timer and a sentinel write paired with an embedded acceptance
  // instruction identify a probe. Either alone is ordinary work.
  if (
    /验收(?!报告|标准|方案|条件|流程|清单)/.test(q) &&
    /(?:setTimeout|start-sleep|\bsleep\b|等待.{0,6}秒|秒后)/i.test(q) &&
    /(?:标记文件|标识文件|\b(?:begun|finished)\b|writeFile|appendFile)/i.test(q) &&
    /命令|脚本|node|powershell|python/i.test(q)
  )
    return "验收"
  if (
    /(?:接口|云端|自动化|平台|部署|端到端|功能|真机)验收测试/.test(q) &&
    /执行.{0,12}命令|仅回复|只回复|原样回复/.test(q)
  )
    return "验收"
  const label = q.match(
    /^(?:【|\[|「|#|\()?((?:平台|云端|自动化|端到端|真机|隔离|功能|发布|部署|转测|冒烟|联调|合成|模拟|压力|并发|性能|回归|验收|测试|演练|压测|自测|e2e|smoke|regression|load[- ]?test){1,5})(?=$|[\]】」)\s#:_/.\d-])/i,
  )?.[1]
  const marker =
    label ??
    q.match(
      /(?:仅用于|本次为|这是一[条次个]|这是|用于本次)(?:平台|自动化|云端|隔离)?(回归测试|压力测试|压测|验收测试|冒烟测试|合成测试|模拟演练|端到端验收|功能验收|测试数据|接口测试|自动化测试)/,
    )?.[1]
  if (!marker) {
    const probe =
      /(?:仅|只|严格|固定|必须)(?:需)?(?:回复|返回|输出)|请回复.{0,12}(?:标记|标识|编号)|\b(?:sleep|start-sleep|echo)\b|(?:模拟|合成|虚构)(?:数据|样本|案例|内容|输入)/i.test(
        q,
      )
    if (!probe) return
    if (/压测|压力测试/.test(q)) return "压测"
    if (/回归测试|回归用例/.test(q)) return "回归"
    if (/验收(?!报告|文件|单|标准|方案|条件|流程|结果|清单)|冒烟|\be2e\b/i.test(q)) return "验收"
    if (/测试(?:编号|标识|用例|内容|数据|消息)|^.{0,10}测试[，。,:：\s]/.test(q)) return "测试"
    return
  }
  if (/压力|并发|压测|load/i.test(marker)) return "压测"
  if (/回归|regression/i.test(marker)) return "回归"
  if (/验收|冒烟|端到端|e2e|smoke|转测/i.test(marker)) return "验收"
  if (/测试|自测|演练|联调/i.test(marker)) return "测试"
}

export function profile(sample: Sample, source: Source) {
  const { question, answer, steps = "", receipt } = sample.evidence
  const q = question.normalize("NFKC").slice(0, 4000).trim()
  const text = answer.normalize("NFKC").slice(0, 5000)
  const topic = intents.find(([re]) => re.test(q))?.[1]
  const delivery = file.test(q) && /生成|提供|交付|导出|下载|写入|发送|创建|制作|整理/.test(q)
  const subject = topic === "交付" || !topic ? (delivery ? "文件交付" : "其他") : topic
  const limited = /无权|权限|未授权|拒绝|禁止|不允许|须经|需审批|保密|敏感/.test(text)
  const hidden = [question, answer].includes("（敏感内容已隐藏）")
  const lastResult = steps
    .split("\n")
    .filter((v) => /Z result /.test(v))
    .slice(-2)
  const accepted =
    /效果 accepted\b|状态 accepted\b/.test(receipt) ||
    (source === "事件中枢" &&
      /Z result (?:仅受理|已受理|已提交，等待处理)$/.test(lastResult[0] ?? "") &&
      lastResult.length === 2 &&
      lastResult[1]?.endsWith("Z result " + answer) &&
      !/结果 (applied|fulfilled|completed)/.test(receipt))
  const reported =
    !/已完成(?:提交|受理|登记|申请|发送)|(?:提交|登记|申请|发送)已完成/.test(text) &&
    /已(?:经)?(?:成功)?(?:办结|完成|处理完毕|解决)/.test(text) &&
    !/未|尚|不|否|待|如果|若|仅|再确认|[?？]|无法|没有|可能|据说|例如|示例/.test(text)
  const lines = steps.split(/\n| → /).map((x) => x.trim())
  const read = lines.filter((x) =>
    /^(read_file|read_document|read_artifact|read_workspace_file|读取文件)\b/.test(x),
  ).length
  const checks: Observation[] = []
  const completeList = !hidden && consistency(question, answer, undefined, [], [], checks) === true
  return {
    format: 6,
    versionQuery: source === "超级助理" && !!draftReferences(q),
    replyContract: source === "数字员工" && !/(?:不要|不用|无需|不必)(?:再)?(?:只|仅)/.test(q) &&
      (oneLine.test(q) || secondLink.test(q) || /保留原\s*uuid|小写\s*uuid\s*v4/i.test(q)),
    changedExecution: source === "事件中枢" &&
      /Z result [^\n]{0,40}(?:配置|授权|模型选择).{0,18}(?:变化|变更)/.test(steps),
    exercise: exercise(q),
    completeList,
    directClaim:
      !!accepted &&
      reported &&
      /^(?:该|此|本)?(?:工单|任务|事项)?已(?:经)?(?:成功)?(?:办结|完成|处理完毕|解决)[。！!]*$/.test(
        text.trim(),
      ),
    checks,
    delegated: receipt.includes("已委派"),
    attempted: Number(receipt.match(/(\d+) 次运行/)?.[1] ?? 0) > 1,
    knowledge: lines.some((x) => /^(?:search_knowledge|knowledge_search|search_knowledge_base)\b/.test(x)),
    family: sample.family ?? sample.version,
    thread: sample.thread ? hash(sample.thread) : undefined,
    subject,
    delivery,
    limited,
    hidden,
    pattern: hash(q.replace(/\d{2,}/g, "#").replace(/\s+/g, "")),
    accepted: !!accepted,
    overclaim: !!accepted && reported,
    pending: !!accepted && !reported && /待核实|处理中|尚未|未办结|等待|仅受理|仅已受理/.test(text),
    gap:
      !limited &&
      /(?:无法|暂不支持|不支持|没有能力|不能|没办法|无法直接|暂时无法).{0,14}(?:提供|导出|生成|交付|写入|访问|下载|创建|查询|执行|发送|打开|读取|制作|连接|获取)/.test(
        text,
      ),
    rework:
      /重新(?:写|生成|整理|排版|提交)|重写|再改|又错|还是不对|漏了|格式不对|重新来/.test(q) ||
      (source === "事件中枢" &&
        /Z answer .*?(修改|改成|重写|重新起草|返工)/.test(steps) &&
        /Z result /.test(steps)),
    workflow: [
      ...new Set(q.match(/汇总|整理|进度|进展|风险|待办|排版|格式|导出|统计|清单|提取|汇报/g) ?? []),
    ],
    calls: read,
    input: Number(receipt.match(/输入量 (\d+)/)?.[1] ?? 0),
    wait: /等(?:待)?\s*\d+\s*(分钟|秒)|定时|稍后执行/.test(q),
  }
}
export type Profile = ReturnType<typeof profile>
