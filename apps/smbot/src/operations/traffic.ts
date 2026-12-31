import type { Entry } from "./ledger.js"
import type { Evidence } from "./sources.js"

export const uncertain = "来源待核"
export const normalize = (s: string) =>
  s
    .normalize("NFKC")
    .replace(/[\u200B-\u200F\u2060\uFEFF]/g, "")
    .trim()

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
    if (
      /(?:验收|压测|冒烟测试|压力测试|回归测试|测试)(?:结果|报告|计划|方案|清单|文档|流程|标准)/.test(q) &&
      !/这是|仅用于|本次为/.test(q)
    )
      return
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

// A business discussion about tests is not itself a test run. Treat indirect
// markers as uncertainty, never as proof or as a label for the whole account.
export function classify(e: Evidence) {
  const q = normalize(e.question)
  const explicit = exercise(q)
  const marker =
    /(?:冒烟测试|冒烟(?!测试)|联调测试|验收测试|自动化验收|隔离演练|合成验收|\b(?:e2e|smoke)\b)(?!结果|报告|方案|计划|标准|清单|流程|说明|文档|记录|覆盖率)/i
  const strict =
    /(?:只|仅|固定|原样|严格)(?:需|允许|能|可)?(?:回复|输出|返回|回传)|(?:禁止|不[要得])换行|第[二2]行.{0,16}链接/
  const script = /执行.{0,10}(?:命令|脚本)|\b(?:sleep|start-sleep|setTimeout)\b/i
  const timer = /(?:等待|超时|延时|休眠).{0,8}(?:秒|分钟|ms)|\b(?:sleep|start-sleep|setTimeout)\b/i
  const doc =
    /(?:梳理|整理|解释|总结|撰写|编写|审核|分析|统计|评估|汇总).{0,45}(?:报告|方案|计划|结果|清单|流程|标准|文档|作用|记录)/
  const reason = () => {
    if (explicit) return "请求明确标记为演练"
    if (
      script.test(q) &&
      timer.test(q) &&
      (strict.test(q) || /标记文件|标识文件|writeFile/i.test(q)) &&
      !doc.test(q)
    )
      return "定时命令含固定回显或标记"
    if (strict.test(q) && /(?:保留|小写|原样).{0,10}uuid/i.test(q) && /v[24]|[一1]行|换行/i.test(q))
      return "固定格式与标识校验组合"
    if (strict.test(q) && /(?:测试|验收)(?!标准|报告|计划|方案|清单|文档|部门|团队)/.test(q) && !doc.test(q))
      return "测试措辞与固定输出组合"
    if (!doc.test(q)) {
      if (marker.test(q)) return "请求含演练标记"
      if (marker.test(normalize(e.steps ?? ""))) return "执行历程含演练标记"
      if (marker.test(normalize(e.answer))) return "答复含演练标记"
      if (marker.test(normalize(e.receipt))) return "回执含演练标记"
    }
  }
  const exerciseReason = reason()
  return {
    exercise: explicit ?? (exerciseReason ? uncertain : undefined),
    exerciseReason,
  }
}

const nearby = "同成员短时同类演练"
// Rebuild associations on every authorised snapshot. An inferred neighbour
// cannot seed a chain, and deleting the anchor releases its neighbours.
export function partition(entries: Map<string, Entry>) {
  const anchors = new Map<string, number[]>()
  const keyOf = (r: Entry) => {
    const p = r.profile!
    const contract = p.changedExecution
      ? "配置变化"
      : p.versionQuery || r.observations?.some((o) => o.kind === "交稿版次")
        ? "交稿版次"
        : p.replyContract
          ? "回复约束"
          : p.pattern
    return JSON.stringify([r.ref.owner, r.ref.source, p.family, contract])
  }
  for (const [key, row] of entries) {
    const p = row.profile
    if (!p || row.parent || p.hidden || row.concealed) continue
    const r =
      p.exerciseReason === nearby
        ? { ...row, profile: { ...p, exercise: undefined, exerciseReason: undefined } }
        : row
    if (row !== r) entries.set(key, r)
    if (!r.profile!.exercise) continue
    const bucket = keyOf(r)
    const times = anchors.get(bucket) ?? []
    times.push(r.ref.at)
    anchors.set(bucket, times)
  }
  if (!anchors.size) return
  for (const times of anchors.values()) times.sort((a, b) => a - b)
  const window = 10 * 60000
  for (const [key, r] of entries) {
    const p = r.profile
    if (!p || r.parent || p.hidden || r.concealed || p.exercise) continue
    const times = anchors.get(keyOf(r))
    if (!times) continue
    let left = 0,
      right = times.length
    while (left < right) {
      const mid = (left + right) >>> 1
      if (times[mid]! < r.ref.at - window) left = mid + 1
      else right = mid
    }
    if (left < times.length && times[left]! <= r.ref.at + window)
      entries.set(key, { ...r, profile: { ...p, exercise: uncertain, exerciseReason: nearby } })
  }
}
