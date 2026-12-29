import { z } from "zod"
import type { NewsService } from "../topics/service.js"
import { hash, type Evidence } from "./sources.js"
import type { Candidate, Model } from "./diagnosis.js"
import type { Overview } from "./contract.js"

type Choice = Overview["analysis"]["choices"][number]
export type Selection = Choice & { revision: number; model: Model }
export type PlatformModels = Pick<NewsService, "analysisModels"> & { refresh?: () => Promise<void> }
export function availableModels(local?: Model, platform?: PlatformModels, cloud?: PlatformModels) {
  const options: Selection[] = []
  if (local && "url" in local)
    options.push({
      id: hash(["private", local.url, local.name]),
      label: "私有 · " + local.name,
      scope: "private",
      revision: 0,
      model: local,
    })
  let catalogError = false
  for (const directory of [platform, cloud])
    try {
      for (const m of directory?.analysisModels() ?? [])
        options.push({
          id: m.id,
          label: m.label,
          scope: "signals",
          revision: m.revision,
          model: { name: m.name, infer: m.infer },
        })
    } catch {
      catalogError = true
    }
  return { options, catalogError }
}

// The existing platform provider is hosted externally. Only vocabulary from
// these tables crosses that boundary. No excerpts, case identifiers or notes.
export const categories = [
  "任务达成",
  "执行过程",
  "知识使用",
  "权限与拒绝",
  "可靠性",
  "效率与成本",
  "未满足需求",
] as const
type Tag = [RegExp, string]
const intent: Tag[] = [
  [/复用|共用/, "复用已有能力"],
  [/验证|验收|实测/, "验证效果"],
  [/开发|实现|改造/, "开发"],
  [/只读|仅查询|只查|仅查看/, "只读查询"],
  [/进展|进度|本轮|当前状态/, "进度"],
  [/稿件|交稿|版本|修订稿/, "稿件或版本"],
  [/决策|审批|决定|请示/, "决策"],
  [/工单|报障/, "工单"],
  [/任务|待办/, "任务"],
  [/报告|周报|月报/, "报告"],
  [/邮件|消息|通知/, "消息"],
  [/知识|制度|规范|条款|文档/, "知识"],
  [/模型|配置|设置/, "配置"],
  [/日程|会议|提醒/, "日程"],
  [/写入|创建|新增|提交|生成|新建|发送|推送|登记|发布|保存|执行/, "操作"],
  [/查询|查找|查一下|搜索|检索|查阅|查看|查出/, "查询"],
  [/起草|草稿|草拟|润色|拟一/, "起草"],
  [/分析|复核|评估|复盘|总结|判断|对比/, "分析"],
  [/不(?:要|能)|禁止|只读|不得/, "有限制条件"],
  [/为什么|为啥|不是说|重新|不对|不是这个|有误|没解决|怎么又/, "追问或纠正"],
]
const reply: Tag[] = [
  [/稿件|交稿|版本|修订稿/, "提及版本"],
  [/最新|最近一次/, "提及最新结果"],
  [/进展|进度|本轮|当前状态/, "提及进度"],
  [/决策|审批|决定|请示/, "提及决策"],
  [/我会|计划|接下来|将会/, "提出计划"],
  [/合成案例|模拟模型/, "提及模拟验证"],
  [/尚未|未完成|待验收/, "存在待办"],
  [
    /(?<!是否|并非|并未|确认是否|未经确认|不代表|不等于|不能说|不能称|不表示)已(?:经)?(?:成功)?(?:处理完|完成|办结|创建|发送|提交成功|写入|更新|保存|发布|登记|解决)|创建成功|操作成功/,
    "声称已完成",
  ],
  [/受理|处理中|排队中|等待处理/, "说明已受理"],
  [/尚未|待核实|无法确认|请核对|未完成|不能确认|待确认/, "结果未确认"],
  [/请.{0,10}(?:补充|明确|提供|确认)|信息不足|[?？]/, "询问或澄清"],
  [/抱歉|无法|无权|没有权限|不支持|拒绝/, "限制或拒绝"],
  [/超时|失败|中断|异常/, "报告异常"],
  [/重试|再试/, "建议重试"],
  [/参考|依据|出处|引用/, "提及依据"],
]
const receipt: Tag[] = [
  [/处理中/, "处理中"],
  [/Healthy deployment|部署健康检查通过/i, "部署健康检查通过"],
  [/效果 accepted|状态 accepted|仅受理|仅有受理回执/, "仅受理"],
  [/效果 applied/, "已执行写入"],
  [/证据 transaction/, "事务回执"],
  [/证据 artifact/, "交付物"],
  [/效果 rejected/, "拒绝写入"],
  [/效果 uncertain/, "写入不确定"],
  [/目标 waiting|状态 decision/, "等待补充或决策"],
  [/目标 cancelled|目标 superseded/, "取消或替代"],
  [/目标 blocked|状态 blocked/, "受阻"],
  [/状态 waiting|状态 running|状态 queued/, "处理中"],
  [/状态 failed|状态 interrupted/, "执行异常"],
  [/执行 complete|状态 completed/, "执行结束"],
  [/执行 failed|执行 interrupted|目标 interrupted/, "执行异常"],
  [/成员反馈 adopted/, "明确采纳"],
  [/成员反馈 rejected/, "明确未采纳"],
  [/有纠正/, "发生纠正"],
  [/目标 answered|证据 reply/, "已有答复"],
  [/效果 none/, "无写入动作记录"],
  [/业务回执未采集|未采集任务回写/, "来源未采集业务回执"],
  [/结果 completed/, "任务回写完成"],
  [/证据 none/, "无独立证据"],
  [/自然语言推断 adopted/, "推断采纳"],
  [/自然语言推断 rejected/, "推断未采纳"],
  [/已委派/, "委派"],
  [/任务回写 synced/, "任务已同步"],
]
const steps: Tag[] = [
  [/仅受理|已受理|等待下游/, "仅受理"],
  [/failed|失败|超时/, "步骤提及异常"],
  [/无权|不得|不能代|禁止|授权|本人确认|仅负责人/, "提及权限边界"],
  [/拒绝|驳回/, "提及拒绝或驳回"],
  [/search|检索|查库/, "存在检索步骤"],
  [/execute|执行/, "存在执行步骤"],
]
function tags(text: string | undefined, rules: Tag[], fallback: string) {
  if (!text || text.includes("（敏感内容已隐藏）")) return undefined
  const readOnly = rules === intent && /只读|仅查询|只查|仅查看/.test(text)
  return (
    rules
      .filter(([re, tag]) => !(readOnly && tag === "操作") && re.test(text))
      .map(([, tag]) => tag)
      .join("、") || fallback
  )
}
export function signals(e: Evidence) {
  return {
    question: tags(e.question, intent, "其他请求"),
    answer: tags(e.answer, reply, "其他答复"),
    receipt: tags(e.receipt, receipt, "无可用状态"),
    steps: tags(e.steps, steps, "其他步骤"),
  }
}
export function candidateSignals(candidate: Candidate) {
  return {
    category: categories.find((c) => c === candidate.category),
    scene: tags(candidate.scene, intent, "其他场景"),
    title: tags(candidate.title, [...intent, ...reply, ...steps], "其他问题"),
    change: candidate.change ? "已登记改动" : undefined,
    expected: tags(candidate.expected, [...intent, ...reply], "需人工核验"),
  }
}

// Re-check the vocabulary at the generation boundary. No caller-supplied
// instructions, raw user content or arbitrary provider parameters are allowed.
function labels(rules: Tag[], fallback: string) {
  const allowed = new Set([fallback, ...rules.map(([, tag]) => tag)])
  return z
    .string()
    .min(1)
    .max(320)
    .refine((s) => s.split("、").every((part) => allowed.has(part)))
    .optional()
}
export const signalRequest = z.strictObject({
  source: z.enum(["超级助理", "数字员工", "事件中枢"]),
  material: z
    .strictObject({
      question: labels(intent, "其他请求"),
      answer: labels(reply, "其他答复"),
      receipt: labels(receipt, "无可用状态"),
      steps: labels(steps, "其他步骤"),
    })
    .refine((v) => Object.values(v).some(Boolean)),
  candidates: z
    .array(
      z.strictObject({
        index: z.int().min(1).max(8),
        category: z.enum(categories),
        scene: labels(intent, "其他场景"),
        title: labels([...intent, ...reply, ...steps], "其他问题"),
        change: z.literal("已登记改动").optional(),
        expected: labels([...intent, ...reply], "需人工核验"),
      }),
    )
    .max(8),
})
