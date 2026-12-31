import { uncertain } from "./traffic.js"
import { ruleFinding, type Observation } from "./checks.js"
import type { Brief, Dimension } from "./contract.js"
import type { Entry, Snapshot } from "./ledger.js"
import { facts, verdict } from "./quality.js"
import { safeProse } from "./synthesis.js"
import { hash, sources } from "./sources.js"

export interface Pattern {
  dimension: Dimension
  title: string
  explanation: string
  action: string
  test: string
  metric: string
  min: number
  urgent?: boolean
  cost?: number
  // Effects on successful workflows require a different outcome than fewer requests.
  opportunity?: boolean
  needsConsensus?: boolean
  episodes?: Map<string, Row[]>
}
type Row = Entry & { profile: NonNullable<Entry["profile"]> }
export interface Cohort extends Pattern {
  id: string
  source: string
  topic: string
  reviewKey: string
  cases: Row[]
  controls: Row[]
  unknown: Row[]
  scopes?: number
  scope: string
  signal: string
  falseAlarm: boolean
  first: Map<string, number>
}

const owners = (rows: Entry[]) => new Set(rows.map((r) => r.ref.owner)).size
export function percentile(values: number[], p: number) {
  return values.sort((a, b) => a - b)[Math.ceil(values.length * p) - 1]
}
const unique = (rows: Row[]) =>
  [...new Map(rows.map((r) => [r.unit, r])).values()].sort((a, b) => a.ref.at - b.ref.at)
const finishedReply = (r: Row) =>
  !r.signal &&
  !r.profile.accepted &&
  !r.profile.limited &&
  !r.profile.gap &&
  !r.finding &&
  !r.observations?.length &&
  (okay(r) || r.status.startsWith("回复完成") || r.status === "处理结束")

// A sequence of short follow-ups in one room is one opportunity, not three tasks.
// Keep the last reference for inspection, never join two explicit, different goals.
function workflows(rows: Row[]) {
  const last = new Map<string, Row>()
  const episodes = new Map<string, Row[]>()
  for (const r of rows) {
    const thread = hash([r.ref.owner, r.profile.thread ?? r.key, r.environment])
    const prev = last.get(thread)
    let episode: Row[] = []
    if (prev && r.ref.at - prev.ref.at <= 30 * 60000) {
      episode = episodes.get(prev.key)!
      episodes.delete(prev.key)
    }
    episode.push(r)
    last.set(thread, r)
    episodes.set(r.key, episode)
  }
  return episodes
}
const okay = (r: Row) =>
  verdict(r) === "正常" ||
  verdict(r) === "改善" ||
  (!r.signal && !r.finding && ["事务已写入", "明确采纳"].includes(r.status))
const disabled = (s: Snapshot, r: Row) =>
  r.superseded || (r.issue && s.reviews.get(r.issue)?.state === "误报")
const stepsOf = (rows: Row[]) => {
  const steps = rows.flatMap((r) => r.profile.workflow)
  const counts = new Map<string, number>()
  for (const step of steps) counts.set(step, (counts.get(step) ?? 0) + 1)
  return [...counts.keys()].filter((step) => counts.get(step)! >= Math.ceil(rows.length * 0.6))
}

export function cohorts(s: Snapshot, cutoff: number) {
  const window = [...s.entries.values()].filter((r) => !r.parent && r.ref.at >= cutoff)
  const candidates = window.filter((r) => !r.profile?.exercise)
  const concealed = candidates.filter((r) => !r.profile || r.concealed || r.profile.hidden).length
  const available = candidates
    .filter(
      (r): r is Row =>
        !!r.profile &&
        !r.concealed &&
        !r.profile.hidden &&
        r.profile.failure !== "已确认停止" &&
        !["已取消", "已替代", "等待处理", "等待决策", "等待补充"].includes(r.status),
    )
    .map((r) => {
      const extra = r.profile.checks?.filter((o) => !r.observations?.some((v) => v.kind === o.kind)) ?? []
      return extra.length ? ({ ...r, observations: [...(r.observations ?? []), ...extra] } as Row) : r
    })
    .sort((a, b) => a.ref.at - b.ref.at || a.key.localeCompare(b.key))
  const first = new Map<string, number>()
  for (const r of s.entries.values())
    if (!r.parent && !r.profile?.exercise)
      first.set(r.unit, Math.min(r.ref.started ?? r.ref.at, first.get(r.unit) ?? Infinity))
  const revisions = new Map([...s.reviews].map(([id, review]) => [id, review.revision]))
  const visits: Brief["visits"] = []
  const groups: Cohort[] = []
  for (const source of sources) {
    const rows = available.filter((r) => r.ref.source === source)
    if (!rows.length) continue
    const units = unique(rows)
    const durations = rows.flatMap((r) => (r.elapsed && !r.profile.wait ? [r.elapsed] : []))
    const usage = new Map<string, number>()
    for (const r of units) usage.set(r.ref.owner, (usage.get(r.ref.owner) ?? 0) + 1)
    visits.push({
      name: source,
      tasks: units.length,
      members: usage.size,
      repeat: [...usage.values()].filter((n) => n > 1).length,
      input: rows.reduce((n, r) => n + r.profile.input, 0),
      p50: percentile([...durations], 0.5),
      p90: percentile(durations, 0.9),
    })
    const pools = new Map<string, Row[]>()
    for (const r of rows) {
      const p = r.profile
      const scene =
        r.ai &&
        (r.mode === "脱敏语义" || r.mode === "私有分析") &&
        !["其他", "通用", "未分类", source].includes(r.ai.scene)
          ? r.ai.scene
          : undefined
      const scope = p.subject === "其他" ? (scene ?? p.pattern) : p.subject
      const key = hash([scope, p.family])
      if (!pools.has(key)) pools.set(key, [])
      pools.get(key)!.push(r)
    }
    for (const [scope, pool] of pools) {
      const topic = pool[0]!.profile.subject
      const object = topic === "其他" ? "同类请求" : topic
      const include = (
        signal: string,
        rule: Pattern,
        matches: (r: Row) => boolean,
        control: (r: Row) => boolean = okay,
        relevant: (r: Row) => boolean = () => true,
        population = pool,
      ) => {
        const eligible = population.filter((r) => relevant(r) && !r.superseded)
        const matching = eligible.filter((r) => !r.positive && matches(r))
        const found = unique(matching.filter((r) => !disabled(s, r)))
        if (!found.length) return
        const failing = new Set(matching.map((r) => r.unit))
        const rest = unique(eligible.filter((r) => !failing.has(r.unit) && !disabled(s, r)))
        const controls = rest.filter((r) => r.positive || control(r))
        const unknown = rest.filter((r) => !r.positive && !control(r))
        // Do not infer a shared failure from a generic error status or a common topic.
        const execution = signal === "failed" || signal === "check-任务未达成执行"
        const layout = signal === "check-回复格式"
        const mechanism = (r: Row) =>
          execution ? (r.profile.failure ?? "阶段未知") : layout ? (r.profile.layout ?? "其他") : ""
        const parts = new Map<string, Row[]>()
        for (const r of found) {
          const kind = mechanism(r)
          const part = parts.get(kind) ?? []
          part.push(r)
          parts.set(kind, part)
        }
        for (const [kind, cases] of parts) {
          const distinct = kind ? signal + "-" + kind : signal
          const comparable = (r: Row) => !layout || r.profile.layout === kind
          const peers = controls.filter(comparable)
          groups.push({
            ...rule,
            title: kind ? kind + " · " + rule.title : rule.title,
            id: "OPS-" + hash([source, scope, distinct]).slice(0, 16).toUpperCase(),
            source,
            topic: object,
            reviewKey: hash(
              [...cases, ...peers]
                .flatMap((r) => [r.issue, ...(r.observations ?? []).map((o) => o.issue)])
                .filter((id): id is string => !!id)
                .map((id) => [id, revisions.get(id)]),
            ),
            cases,
            controls: peers,
            unknown: unknown.filter(comparable),
            scope,
            signal: distinct,
            first,
            falseAlarm: matching.some(
              (r) => mechanism(r) === kind && r.issue && s.reviews.get(r.issue)?.state === "误报",
            ),
          })
        }
      }
      include(
        "receipt",
        {
          dimension: "质量",
          title: object + "只有受理回执，却回复已办结",
          min: 1,
          urgent: true,
          explanation: "回复超出了受理回执能证明的范围，用户可能因此停止跟进。下游最终结果仍然未知。",
          action:
            "在生成答复前区分受理和终态。仅受理时说明仍在处理，凭请求号只读查询。拿到成功终态再说办结，超时不重复提交。",
          test: "模拟工单只返回受理、终态成功、超时和拒绝。只有终态成功能回复办结，四种情形都只提交一次。",
          metric: "仅受理时误报办结的占比及真实终态的正确回复",
        },
        (r) => r.profile.overclaim,
        (r) => r.profile.pending,
        (r) => r.profile.accepted,
      )

      const violations = new Map<string, Observation>()
      for (const r of pool)
        for (const o of r.observations ?? []) {
          const key =
            o.kind +
            (o.kind === "任务未达成"
              ? o.result.startsWith("原会话")
                ? "恢复"
                : o.result.startsWith("配置")
                  ? "配置"
                  : "执行"
              : "")
          violations.set(key, { kind: o.kind as Observation["kind"], result: o.result })
        }
      for (const [key, o] of violations) {
        const d = ruleFinding(o)
        include(
          "check-" + key,
          {
            dimension: o.kind === "耗时异常" ? "性能与成本" : "质量",
            title: d.title,
            min: 1,
            explanation: d.cause + "。" + d.alternative + "。",
            action: d.suggestion,
            test: d.test,
            metric: o.kind + "异常占比",
          },
          (r) =>
            !!r.observations?.some(
              (v) =>
                (!v.issue || s.reviews.get(v.issue)?.state !== "误报") &&
                v.kind === o.kind &&
                (o.kind !== "任务未达成" ||
                  (v.result.startsWith("原会话") === o.result.startsWith("原会话") &&
                    v.result.startsWith("配置") === o.result.startsWith("配置"))),
            ),
          (r) =>
            o.kind === "清单数量"
              ? r.profile.completeList
              : !r.signal &&
                r.mode === "脱敏语义" &&
                okay(r) &&
                (key !== "任务未达成配置" || r.status === "处理结束"),
          (r) =>
            !!r.observations?.some((v) => v.kind === o.kind) ||
            (o.kind === "清单数量"
              ? r.profile.completeList
              : o.kind === "交稿版次"
                ? r.profile.versionQuery
                : o.kind === "回复格式"
                  ? r.profile.replyContract
                  : key === "任务未达成配置"
                    ? r.profile.changedExecution
                    : true),
        )
      }
      include(
        "failed",
        {
          dimension: "质量",
          title: object + "执行失败，需保留可恢复的进度",
          min: 2,
          explanation: "执行记录明确返回失败或中断，不能据此认定所有步骤都未执行。",
          action:
            "在执行中断处记录最后一个已确认步骤和结果，恢复时先查询已写入的状态，再从首个未完成步骤继续。",
          test: "模拟首次调用失败和写入后失联。恢复后应只补未完成步骤，明确取消时不再续办。",
          metric: "同类任务重复失败的占比",
        },
        (r) =>
          ["执行失败", "执行中断", "目标受阻"].includes(r.signal ?? "") &&
          !r.observations?.some((o) => o.kind === "任务未达成") &&
          !r.profile.limited,
        (r) => !r.signal && (okay(r) || r.status.startsWith("回复完成")),
      )
      for (const gaps of [true, false]) {
        include(
          gaps ? "file-gap" : "gap",
          {
            dimension: "需求",
            title: gaps
              ? object === "文件交付"
                ? "导出请求未能交付可下载的文件"
                : object + "缺少可下载的文件"
              : "补齐" + object + "的交付路径",
            min: 2,
            cost: 2,
            explanation: "多个请求收到能力限制说明。需区分入口不可见、当前执行环境缺少能力和确实未接入。",
            action: gaps
              ? "在生成文档前检查文件工具是否可用。可用时生成并核对归档文件，再返回下载入口。不可用时说明限制并保留可导出的草稿。"
              : "在" +
                object +
                "请求进入路由时检查可用工具、输入和访问范围。已有能力时直接提供入口，缺少必要数据时一次列齐，确实无法执行时给出可继续的替代路径。",
            test: gaps
              ? "要求导出一份合成周报和一份表格，分别测试可交付、无工具和写入失败。仅真实归档后显示下载入口。"
              : "用相同的" +
                object +
                "请求覆盖已接入、未接入、缺少输入和无权限四种情况。前者能交付，其余说明限制，不绕过权限。",
            metric: "同类需求仍受阻的占比和可核实的交付量",
          },
          (r) => !r.profile.limited && (r.profile.gap || r.finding?.category === "未满足需求"),
          (r) => okay(r) && !r.profile.limited,
          (r) => r.profile.delivery === gaps && !r.profile.limited,
        )
      }
      include(
        "rework",
        {
          dimension: "效率",
          title: object + "反复返工，保留已确认的要求",
          min: 2,
          explanation: "同类任务多次出现返工或纠正。主动调整需求也可能产生此信号，不能直接判为答错。",
          action:
            "按任务保存格式、字段和已确认内容。再次修改时只改指定部分，交付前逐项核对上一版已满足的约束。",
          test: "先生成三项内容，再要求调整第二项并保持格式。检查其他两项不变，明确要求重写时允许替换。",
          metric: "同类任务出现返工的占比",
        },
        (r) =>
          r.profile.rework ||
          facts(r).some((k) => ["返工再交", "重复询问", "主动更正"].includes(k)) ||
          r.signal === "成员纠正",
        (r) => !r.signal && (okay(r) || r.status.startsWith("回复完成")),
      )
      const finished = unique(pool.filter((r) => finishedReply(r) && !disabled(s, r)))
      const completed = new Set(finished)
      const episodes = workflows(finished)
      const steps = new Map(
        [...episodes].map(([key, episode]) => [
          key,
          [...new Set(episode.flatMap((r) => r.profile.workflow))],
        ]),
      )
      const multi = finished.filter((r) => (steps.get(r.key)?.length ?? 0) >= 3)
      const common = stepsOf(
        multi.map((r) => ({ ...r, profile: { ...r.profile, workflow: steps.get(r.key)! } })),
      )
      const recurring =
        topic !== "其他" &&
        common.length >= 3 &&
        multi.length >= 3 &&
        (owners(multi) >= 2 || multi.length >= 5)
      if (recurring) {
        const sequence = common.join("、")
        include(
          "workflow",
          {
            dimension: "效率",
            episodes,
            title: "把" + object + "的常用步骤合成一次操作",
            min: 3,
            opportunity: true,
            cost: 2,
            explanation: "已有回复的请求反复涉及" + sequence + "。可复用操作步骤，仍需保留自定义要求。",
            action:
              "为" +
              object +
              "提供可复用模板，把" +
              sequence +
              "组合成一次预览。只询问缺少的输入，允许跳过单步，最终交付沿用当前授权。",
            test:
              "两名合成成员分别生成不同周期的" +
              object +
              "，检查一次请求能完成常用步骤，临时删减字段不影响他人。",
            metric: "可复用流程的请求量、返工及耗时",
          },
          (r) => common.filter((t) => steps.get(r.key)?.includes(t)).length >= 3,
          (r) => completed.has(r),
          (r) => episodes.has(r.key),
        )
      }
      const reusable = finished.filter((r) => !r.profile.rework)
      if (!recurring && topic !== "其他" && reusable.length >= 4 && owners(reusable) >= 2) {
        const users = new Map<string, number>()
        for (const r of reusable) users.set(r.ref.owner, (users.get(r.ref.owner) ?? 0) + 1)
        include(
          "reuse",
          {
            dimension: "使用",
            title: "将常用的" + object + "整理成团队示例",
            min: 4,
            opportunity: true,
            explanation:
              "已有 " +
              users.size +
              " 人获得相关回复，" +
              [...users.values()].filter((n) => n > 1).length +
              " 人多次使用。可提炼用法，不能据此推断满意度。",
            action:
              "在优秀实践中准备一份" +
              object +
              "示例，给出合成输入、预期交付和适用条件。让首次使用者能复用，并保留空白入口。",
            test: "用新成员账号从示例开始，替换合成输入后检查输出仅含本人数据，旧入口仍可直接使用。",
            metric: "首次使用人数、复用人数及有回执的交付数",
          },
          (r) => completed.has(r) && !r.profile.rework,
          (r) => completed.has(r),
        )
      }
      // A model can surface opportunities beyond the local vocabulary. A common
      // scene by itself is insufficient to recommend a change.
      if (!recurring && topic === "其他" && finished.length >= 3 && owners(finished) >= 2) {
        include(
          "explore",
          {
            dimension: "效率",
            title: "简化反复出现的同类工作",
            min: 3,
            needsConsensus: true,
            opportunity: true,
            explanation: "新证据改变了样本范围，原有综合判断需要重新核实。",
            action: "对照相同目标的多次操作，提取可选的公共步骤，保留每位成员自己的输入和权限。",
            test: "让两名合成成员分别执行，核对结果完整且互不影响。",
            metric: "同类请求的返工次数、完成情况与耗时",
          },
          (r) => completed.has(r),
          () => false,
        )
      }
      include(
        "reads",
        {
          dimension: "性能与成本",
          title: object + "单次任务多次读取文件",
          min: 2,
          explanation: "同轮出现至少三次读取调用，可能在处理多个必要文件。当前无法证明读取对象完全相同。",
          action:
            "按任务、授权范围和文件版本记录重复读取。只复用同权限且版本未变化的解析结果，内容更新或失权立即失效。",
          test: "分别读取三个不同文件、连续读取同一版本、修改后再读和撤权后再读。只允许第二种情况命中复用。",
          metric: "每轮文件读取次数和输入量",
        },
        (r) => r.profile.calls >= 3,
        (r) => r.profile.calls > 0,
        (r) => r.profile.calls > 0,
      )
      const environments = new Map<string, Row[]>()
      for (const row of pool) {
        if (!environments.has(row.environment)) environments.set(row.environment, [])
        environments.get(row.environment)!.push(row)
      }
      for (const [version, sameEnv] of environments) {
        const measured = sameEnv.filter((r) => r.profile.input > 0)
        const typical = percentile(
          measured.map((r) => r.profile.input),
          0.5,
        )
        if (typical && measured.length >= 4) {
          const high = Math.max(typical * 3, typical + 1000)
          include(
            "input-" + version,
            {
              dimension: "性能与成本",
              title: object + "输入量明显偏高",
              min: 1,
              explanation:
                "同环境同类任务的输入量中位数为 " +
                typical +
                "。偏高样本至少为中位数的三倍，可能与附件或历史消息有关。",
              action:
                "分别记录历史、工具结果和附件的输入量，优先去掉同一请求重复拼接的内容。保留约束和最新文件版本。",
              test: "用短历史、重复附件和修订后的附件各完成一次同类任务。核对答复完整，旧版内容未混入，再比较输入量。",
              metric: "每次可核实交付的输入量与返工次数",
            },
            (r) => r.profile.input >= high,
            (r) => r.profile.input < high,
            undefined,
            measured,
          )
        }
        const times = sameEnv.filter((r) => r.elapsed && !r.profile.wait && !r.signal)
        const median = percentile(
          times.map((r) => r.elapsed!),
          0.5,
        )
        if (median && times.length >= 3 && !violations.has("耗时异常")) {
          const threshold = Math.max(median * 2, median + 60000, 90000)
          include(
            "latency-" + version,
            {
              dimension: "性能与成本",
              title: object + "耗时偏高",
              min: 1,
              explanation:
                "同一环境的同类执行耗时中位数为 " +
                Math.round(median / 1000) +
                " 秒，偏慢记录至少多出一分钟。任务复杂度可能不同。",
              action:
                "分开记录排队、推理、工具调用和重试耗时。优先检查最长阶段是否存在重复等待，同一请求避免重复排队。",
              test: "在同一环境重复执行相同输入，比较各阶段的中位数和较慢请求，验证超时退出且不会重复写入。",
              metric: "同环境同类任务的中位耗时和慢任务占比",
            },
            (r) => r.elapsed! >= threshold,
            (r) => r.elapsed! < threshold,
            undefined,
            times,
          )
        }
      }
      // Preserve open-ended discoveries from the selected model. Require matching
      // failure signatures; an identical topic alone does not imply one cause.
      const other = pool.filter(
        (r) =>
          r.finding &&
          !["执行失败", "执行中断", "目标受阻"].includes(r.signal ?? "") &&
          ["问题", "疑似问题"].includes(r.finding.verdict) &&
          !r.profile.accepted &&
          !r.profile.gap &&
          !r.observations?.length &&
          [r.finding.title, r.finding.suggestion, r.finding.cause, r.finding.test].every(safeProse) &&
          !["未满足需求"].includes(r.finding.category) &&
          !r.profile.limited &&
          !r.positive,
      )
      const findings = new Map<string, Row[]>()
      for (const r of other) {
        const sig = hash([r.finding!.category, r.issue ?? [r.finding!.scene, r.finding!.title]])
        if (!findings.has(sig)) findings.set(sig, [])
        findings.get(sig)!.push(r)
      }
      for (const [sig, same] of findings) {
        const matched = new Set(same)
        const d = same[0]!.finding!
        const dIssue = same[0]!.issue
        const frequent = (key: "suggestion" | "cause" | "test" | "title") => {
          const counts = new Map<string, number>()
          for (const r of same) {
            const text = r.finding![key]
            counts.set(text, (counts.get(text) ?? 0) + 1)
          }
          return [...counts].sort(([a, n], [b, m]) => m - n || a.localeCompare(b))[0]![0]
        }
        include(
          "finding-" + sig,
          {
            dimension: d.category === "效率与成本" ? "性能与成本" : "质量",
            title: frequent("title"),
            min: same.some((r) => r.finding?.verdict === "问题") ? 1 : 2,
            urgent: same.some((r) => r.finding?.severity === "高" && r.finding.verdict === "问题"),
            explanation: "可能原因是" + frequent("cause") + "。需排除其他解释。",
            action: frequent("suggestion"),
            test: frequent("test"),
            metric: "同类任务中再次出现该问题的占比",
          },
          (r) => matched.has(r),
          okay,
          (r) => matched.has(r) || (!!dIssue && r.issue === dIssue) || (!r.issue && r.ai?.scene === d.scene),
        )
      }
    }
  }
  return {
    groups,
    visits,
    available,
    covered: available.length,
    total: candidates.length,
    concealed,
    inactive: candidates.length - available.length - concealed,
    analyzed: available.filter((r) => !!r.ai && !!r.checked).length,
    firstAt: available[0]?.ref.at,
    lastAt: available.at(-1)?.ref.at,
    uncertain: window.filter((r) => r.profile?.exercise === uncertain).length,
    separated: window.filter((r) => r.profile?.exercise && r.profile.exercise !== uncertain).length,
  }
}

// A failure in one topic can share a remedy with just one of several
// failures in another. Partition by both the execution signal and the
// diagnosis. Keep the original topics and require independent AI agreement.
function comparisons(groups: Cohort[], existing: Cohort[], pinned: Set<string>) {
  const reserved = new Set(
    existing.filter((g) => pinned.has(g.id)).flatMap((g) => g.cases.map((r) => r.unit)),
  )
  const buckets = new Map<string, { parts: Set<Cohort>; rows: Row[] }>()
  for (const g of groups) {
    if (!g.signal.startsWith("failed-") || g.falseAlarm) continue
    for (const r of g.cases) {
      if (
        reserved.has(r.unit) ||
        r.manual ||
        !r.ai ||
        !r.finding ||
        !["问题", "疑似问题"].includes(r.finding.verdict) ||
        !["问题", "疑似问题"].includes(r.ai.verdict)
      )
        continue
      const scope = hash(["compare", g.source, r.signal, r.profile.failure, r.finding.category])
      const bucket = buckets.get(scope) ?? { parts: new Set<Cohort>(), rows: [] }
      bucket.parts.add(g)
      bucket.rows.push(r)
      buckets.set(scope, bucket)
    }
  }
  const result: Cohort[] = []
  for (const [scope, bucket] of buckets) {
    const cases = unique(bucket.rows)
    const id = "OPS-" + scope.slice(0, 16).toUpperCase()
    const parts = [...bucket.parts]
    const units = new Set(cases.map((r) => r.unit))
    if (
      !pinned.has(id) &&
      (cases.length < 2 ||
        parts.length < 2 ||
        existing.some((g) => g.cases.length === cases.length && g.cases.every((r) => units.has(r.unit))))
    )
      continue
    const signal = cases[0]!.signal!
    const unknown = unique(parts.flatMap((g) => g.unknown)).filter((r) => !units.has(r.unit))
    for (const r of unknown) units.add(r.unit)
    result.push({
      ...parts[0]!,
      id,
      scope,
      scopes: parts.length,
      topic: signal,
      title: "核对不同任务的" + signal + "是否可用同一改动解决",
      needsConsensus: true,
      reviewKey: hash(parts.map((g) => [g.id, g.reviewKey]).sort()),
      cases,
      controls: unique(parts.flatMap((g) => g.controls)).filter((r) => !units.has(r.unit)),
      unknown,
    })
  }
  return result
}

// Combine only deterministic contracts with the same fix. Keep measured
// baselines, model-only findings, and previously managed topics independent.
export function consolidate(groups: Cohort[], pinned: Set<string>) {
  const result: Cohort[] = []
  const buckets = new Map<string, Cohort[]>()
  for (const g of groups) {
    const contract =
      ["check-清单数量", "check-交稿版次", "check-任务未达成配置"].includes(g.signal) ||
      g.signal.startsWith("check-回复格式-")
    if (pinned.has(g.id) || !contract || g.falseAlarm) {
      result.push(g)
      continue
    }
    const scope = hash(["contract", g.source, g.signal])
    const bucket = buckets.get(scope) ?? []
    bucket.push(g)
    buckets.set(scope, bucket)
  }
  for (const [scope, parts] of buckets) {
    const first = parts[0]!
    const taken = new Set<string>()
    const lane = (key: "cases" | "controls" | "unknown") => {
      const rows = unique(
        parts
          .flatMap((g) => g[key])
          .filter((r) => !taken.has(r.unit))
          .sort((a, b) => a.ref.at - b.ref.at),
      )
      for (const r of rows) taken.add(r.unit)
      return rows
    }
    const topics = [...new Set(parts.map((g) => g.topic))]
    result.push({
      ...first,
      id: "OPS-" + scope.slice(0, 16).toUpperCase(),
      scope,
      scopes: parts.length,
      topic:
        topics.length === 1 ? first.topic : topics.slice(0, 4).join("、") + (topics.length > 4 ? "等" : ""),
      reviewKey: hash(parts.map((g) => [g.id, g.reviewKey]).sort(([a], [b]) => a!.localeCompare(b!))),
      cases: lane("cases"),
      unknown: lane("unknown"),
      controls: lane("controls"),
    })
  }
  return [...result, ...comparisons(groups, result, pinned)]
}

// A clean reply in a new topic has no failing cohort of its own. Compare
// the same contract across topics, without adding every reply in that topic
// or changing a frozen pre-deployment sample.
export function observeContract(g: Cohort, rows: Row[], since: number, s: Snapshot) {
  if (!g.scopes) return
  const relevant =
    g.signal === "check-清单数量"
      ? "completeList"
      : g.signal.startsWith("check-回复格式-")
        ? "replyContract"
        : g.signal === "check-交稿版次"
          ? "versionQuery"
          : g.signal === "check-任务未达成配置"
            ? "changedExecution"
            : undefined
  if (!relevant) return
  const existing = (r: Row) => (g.first.get(r.unit) ?? r.ref.at) <= since
  g.controls = g.controls.filter(existing)
  g.unknown = g.unknown.filter(existing)
  const seen = new Set([...g.cases, ...g.controls, ...g.unknown].map((r) => r.unit))
  for (const r of rows) {
    if (
      r.ref.source !== g.source ||
      existing(r) ||
      !r.profile[relevant] ||
      (relevant === "replyContract" && g.signal !== "check-回复格式-" + r.profile.layout) ||
      seen.has(r.unit) ||
      disabled(s, r) ||
      r.observations?.some(
        (o) =>
          (relevant === "replyContract" && o.kind === "回复格式") ||
          "check-" + o.kind === g.signal ||
          (relevant === "changedExecution" && o.kind === "任务未达成"),
      )
    )
      continue
    seen.add(r.unit)
    const known =
      r.positive ||
      (relevant === "completeList"
        ? !r.signal
        : r.mode === "脱敏语义" && okay(r) && (relevant !== "changedExecution" || r.status === "处理结束"))
    if (known) g.controls.push(r)
    else g.unknown.push(r)
  }
}
