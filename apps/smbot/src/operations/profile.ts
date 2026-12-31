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
    format: 3,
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
