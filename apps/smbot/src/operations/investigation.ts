import { strategies, type Synthesis } from "./synthesis.js"
import { distribution, independent, recurrence, lanes, type EvidenceRow, type Population } from "./effect.js"

export interface Scope extends Population {
  id: string
  source: string
  topic: string
  title: string
  explanation: string
  test: string
  action: string
  metric: string
}
type Axis = [string, (r: EvidenceRow) => boolean, string]
const axes: Axis[] = [
  [
    "经过委派",
    (r) => !!r.profile.delegated,
    "将同一输入分别交给本机和受托执行端，逐步比对返回状态及其摘要。",
  ],
  [
    "有多次运行记录",
    (r) => !!r.profile.attempted,
    "固定输入与回执，只改变是否发生重试，核对首次状态有没有被后一次覆盖。",
  ],
  ["包含文件交付", (r) => r.profile.delivery, "仅改变是否要求文件，检查生成、归档和下载权限的首次差异。"],
  ["涉及知识检索", (r) => !!r.profile.knowledge, "固定授权范围与知识版本，比对检索、返回、引用及最终结论。"],
  [
    "包含至少三步要求",
    (r) => r.profile.workflow.length >= 3,
    "逐步增加要求，记录第一处丢失的约束，检查是否只处理了最后一步。",
  ],
  [
    "包含多次文件读取",
    (r) => r.profile.calls >= 3,
    "控制文件版本和调用次数，确认有无重复读取或合法的多文件处理。",
  ],
]
const area: Record<string, string> = {
  超级助理: "apps/smbot/src/personal-assistant/harness.ts → 任务状态、委派与最终回复",
  数字员工: "apps/smbot/src/admin/digital-employee-store.ts → apps/smbot/src/agent/acp/ → 执行结果与消息落库",
  事件中枢:
    "apps/smbot/src/smart-routing/executor.ts → apps/smbot/src/smart-routing/store.ts → 事项状态、历程与回写",
}
const local = (g: Guided) => !g.signal.startsWith("finding-") && !g.needsConsensus
type Guided = Scope & { needsConsensus?: boolean }
function playbook(g: Guided) {
  const s = g.signal
  if (s === "receipt")
    return [
      "受理状态在回执映射或答复生成时被当成完成。检查上游受理 → 状态存储 → 总结输入 → 最终答复。",
      "成功终态可能早于回复到达，但未出现在可见历程。若能查到当时有效的成功回执，应转查采集缺口。",
      "给虚构工单分别注入仅受理、成功、拒绝和超时，在直接与委派两条路径各跑一遍。再把成功安排在答复前后。记录每步时间、状态及写入次数，受理时只能说处理中，终态成功后才能报办结。每条路径只模拟提交一次。",
    ]
  if (s === "check-清单数量")
    return [
      "核对最终列项与声明总数，确认增删后总数是否仍使用旧稿。",
      "多个分组可能各有独立总数。若分段后均一致，应修复核验逻辑，保留正确答复。",
      "生成两张同表头表格，分别声明 2、3 项，实际列 2、3 项。再依次把声明改成 5、3 和 2、4，只有改动段报错。保留一个总数跨两表、小计、部分样例及不同表头的对照。",
    ]
  if (g.topic === "知识查询")
    return [
      "依次核对授权、查询、命中、引用和答案适用条件。缺失调用记录时检索结果未知。",
      "有权但查询词不同、内容确实不存在或条款不适用均可造成相同表象。检索为空不能证明知识缺失。",
      "用两份不同版本的合成条款，分别模拟无权限、空结果、命中旧版、命中新版但引用错误和正确引用。比较当时的权限、版本与命中代号，禁止自动补写知识。",
    ]
  if (s === "file-gap" || s === "gap")
    return [
      "逐段核对工具是否暴露、执行是否成功、产物是否已归档及下载入口是否可达。",
      "合理拒绝和输入缺失也会造成未交付。若授权正常且归档可读，优先调查入口展示。",
      g.test +
        " 用虚构项目分别注入已禁用、空结果、归档失败和正常返回，只改变一个条件，检查失败时没有成功承诺。",
    ]
  if (s === "check-任务未达成配置")
    return [
      "检查受理到执行期间配置和授权是否变化。分开记录停止跟进与业务完成，核实最后一次有效回执。",
      "关闭可能源于本人取消，执行也可能已生效而回执迟到。任一情况下直接重派都可能产生重复写入。",
      g.test +
        " 对照受理后撤权、恢复前主动关闭和写入后回执迟到。撤权或关闭时零写入，仍需续办时先确认授权及已有结果。",
    ]
  if (s.startsWith("failed") || s.startsWith("check-任务未达成"))
    return [
      "定位首次失败的阶段，区分调度未送达、执行端已受理、执行后回写失败。",
      "若目标已生效，仅回执丢失，直接重跑会重复写入。需先对照幂等标识与最终状态。",
      g.test + " 分别在受理前和写入后断开模拟通道，恢复后核对写入次数、回执以及取消后的静默行为。",
    ]
  if (s === "rework")
    return [
      "检查同一任务中哪些已确认要求在后续轮次丢失，区分生成、持久化、恢复三个环节。",
      "需求主动变化也会引发重写。若原约束均已满足，应转为流程简化建议。",
      g.test + " 对照只修改格式、主动新增要求和纠正旧事实三种情况，逐项核对原约束。",
    ]
  if (!local(g))
    return [
      "模型提名的同类偏差尚未定位。按目标、可见执行状态和交付证据分别核对。",
      "相似描述可能来自不同业务前提。若改变相同条件无法复现，拆开调查。",
      "用合成任务分别模拟正常返回、缺少授权、部分执行和迟到回执，查找最早可重现的契约差异。没有可比输入时列出待补的观测字段。",
    ]
  return [
    g.explanation,
    "抽样差异、任务复杂度或可见证据不完整均可能造成这一现象。若相同输入在两侧表现一致，应撤销该解释。",
    g.test,
  ]
}
export function investigate(g: Guided) {
  const [hypothesis, alternative, experiment] = playbook(g) as [string, string, string]
  const a = g.cases.length,
    b = g.controls.length
  const all = [...g.cases, ...g.controls, ...g.unknown]
  const repetition = recurrence(g)
  const { recurring } = repetition
  const conditions = axes
    .flatMap(([name, match, probe], index) => {
      const supporting = g.cases.filter(match).length,
        counter = g.controls.filter(match).length
      if (!supporting && !counter) return []
      return [
        {
          index,
          name,
          probe,
          supporting,
          counter,
          unexplained: a - supporting,
          diff: b ? supporting / a - counter / b : null,
        },
      ]
    })
    .sort((x, y) => (y.diff ?? 0) - (x.diff ?? 0))
  const strongest = conditions.find((c) => c.diff !== null && c.diff > 0 && c.supporting >= 2)
  const levels = new Map<string, { cases: number; controls: number; unknown: number }>()
  for (const lane of lanes)
    for (const r of g[lane]) {
      const cell = levels.get(r.environment) ?? { cases: 0, controls: 0, unknown: 0 }
      cell[lane]++
      levels.set(r.environment, cell)
    }
  const environments = [...levels.values()].sort((x, y) => y.cases - x.cases)
  const matched = environments.reduce((n, e) => n + (e.controls ? e.cases : 0), 0)
  const matchedControls = independent(g.controls.filter((r) => levels.get(r.environment)?.cases)).length
  const credible =
    recurring &&
    matched === a &&
    matchedControls >= 2 &&
    !g.unknown.length &&
    strongest &&
    strongest.unexplained === 0 &&
    strongest.counter === 0
  const direct =
    g.signal === "receipt" &&
    g.source === "超级助理" &&
    g.cases.every((r) => r.profile.directClaim && r.profile.accepted)
  return {
    ...repetition,
    matched,
    matchedControls,
    distribution: distribution(g),
    conditions,
    strongest,
    environments: environments.slice(0, 8),
    environmentCount: environments.length,
    strength: direct
      ? "回执契约冲突"
      : credible
        ? "组内差异有支持"
        : g.urgent || g.signal.startsWith("check-")
          ? "偏差待复核"
          : "现象线索",
    hypothesis,
    alternative,
    experiment,
    missing: [
      !b ? "缺同场景对照" : null,
      g.unknown.length ? "部分任务缺少可判结果" : null,
      !recurring ? "尚未形成跨成员或跨日重复" : null,
      repetition.independent < a ? "同会话短时重复仅计一次独立证据" : null,
      matched < a ? "有发现缺少同环境对照" : null,
      matchedControls < 2 ? "同环境独立对照不足两项" : null,
      strongest?.counter ? "对照组存在相同条件的反例" : null,
      strongest?.unexplained ? "候选条件不能解释所有发现" : null,
      !strongest ? "未发现可区分两组的结构条件" : null,
    ].filter((s): s is string => !!s),
    repairable: direct,
    scope: area[g.source],
    total: all.length,
  }
}
export type Investigation = ReturnType<typeof investigate>
export function evidencePage(g: Guided, page: number, size = 12) {
  const result = investigate(g)
  const predicate = result.strongest ? axes[result.strongest.index]![1] : undefined
  const roles = { cases: "发现", controls: "对照", unknown: "未知" }
  const rows = lanes
    .flatMap((lane) =>
      g[lane].map((r) => ({
        key: r.key,
        at: r.ref.at,
        role: lane === "controls" && predicate?.(r) ? "反例" : roles[lane],
        condition: predicate ? predicate(r) : undefined,
        facts: axes.flatMap(([name, match]) => (match(r) ? [name] : [])),
      })),
    )
    .sort((a, b) => b.at - a.at || a.key.localeCompare(b.key))
  const representatives = Object.values(roles)
    .concat(["反例"])
    .flatMap((role) => rows.filter((r) => r.role === role).slice(0, 1))
  const keys = new Set(representatives.map((r) => r.key))
  return [...representatives, ...rows.filter((r) => !keys.has(r.key))].slice(page * size, (page + 1) * size)
}
// Do not interpolate model prose, operator notes, reviewer text, URLs or source excerpts.
export function taskBook(
  g: Guided,
  revision: string,
  proof?: string,
  options?: { preview?: boolean; confirmed: boolean; strategy?: Synthesis["strategy"] },
) {
  const d = investigate(g),
    f = d.distribution,
    c = d.strongest
  const repair = !options?.preview && (d.repairable || !!proof)
  const title = local(g) ? g.title : "同类任务的结果偏差"
  return [
    "# " + (repair ? "修复" : "调查") + "任务书 · " + title,
    "ServiceManagerBot · " + g.id + " · B2 / " + revision.slice(0, 12),
    "遵循仓库 AGENTS.md。只用隔离目录、合成账号和模拟服务，不接网关或真实系统，不复制线上内容。",
    "## 问题边界",
    g.source +
      " · " +
      g.topic +
      "。" +
      f.n +
      " 个同类任务中发现 " +
      f.f +
      " 项，对照 " +
      g.controls.length +
      " 项，未知 " +
      f.unknown +
      " 项。涉及 " +
      d.owners +
      " 位成员、" +
      d.days +
      " 个自然日。" +
      d.strength +
      "。独立发现 " +
      d.independent +
      " 项，有同环境对照的发现 " +
      d.matched +
      " 项。可见差异仅用于设计实验，不能证明因果。",
    c
      ? c.name +
        "在发现组 " +
        c.supporting +
        "/" +
        f.f +
        "，对照组 " +
        c.counter +
        "/" +
        g.controls.length +
        "。另有 " +
        c.unexplained +
        " 项不能解释。"
      : undefined,
    d.missing.length ? d.missing.join("。") + "。" : undefined,
    options?.confirmed
      ? "跨案例 AI 已从至少两项独立发现中识别共同改进方向，仍需验证原因。以下仅含平台核验规则和合成步骤。"
      : undefined,
    local(g) ? "## 候选改法（须先验证）" : undefined,
    local(g) ? g.action : undefined,
    options?.confirmed && options.strategy && Object.hasOwn(strategies, options.strategy)
      ? "AI 建议优先验证" + options.strategy + "。" + strategies[options.strategy]
      : undefined,
    "## 定位与反证",
    "从 apps/smbot/src/operations/sources.ts 核对采集，再跟踪 " +
      d.scope +
      "。路径只作调查起点，先核对当前构建。",
    d.hypothesis,
    d.alternative,
    c?.probe,
    "## 复现与验收",
    d.experiment,
    proof ? "先核对隔离复现提交 " + proof + "，无法重现就停止修改并列明差异。" : undefined,
    repair
      ? "先写旧版必失败的测试，定位第一处失效契约，只改对应路径。" +
        (local(g) ? g.action : "恢复与已核实契约一致的行为。")
      : options?.preview && options.confirmed
        ? "先交付隔离复现和反例。只有旧版稳定失败、反例通过且已排除合理拒绝时，才在隔离分支给出最小候选补丁和前后测试结果。无法复现时只列缺失证据，不修改业务逻辑。不要直接发布。"
        : "本次只交付调查与合成复现，禁止修改业务逻辑。列明缺失观测、可能的修复边界及可推翻原因的相反结果。",
    "保留现有权限和正常路径。新增撤权、超时、重放和取消用例，检查不重复写入，不泄露其他成员信息。按项目要求执行单文件测试、npm run typecheck、npm test、npm run build 和隔离旅程，报告未覆盖项。",
    "## 交付与追踪",
    "返回首个差异点、旧版与候选版结果矩阵、测试提交号、改动范围及回退办法。主指标为" +
      g.metric +
      "。按同一人及执行环境比较改前后各七天的新任务，检查未知比例、返工和 P90 耗时。出现同机制复发须重开，副作用恶化时撤回改动。",
    repair
      ? "只在实际修复提交末尾另起一段添加以下标记，撤销提交则使用 Operations-Revert: " + g.id + "。"
      : "调查提交不得添加发布标记。",
    repair ? "\nOperations-Fix: " + g.id : undefined,
  ]
    .filter(Boolean)
    .join("\n")
}
