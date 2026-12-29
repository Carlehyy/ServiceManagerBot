import type { Diagnosis } from "./diagnosis.js"
import type { Evidence, Sources } from "./sources.js"

export type Observation = {
  kind:
    | "交稿版次"
    | "耗时异常"
    | "回复格式"
    | "文件一致性"
    | "历史状态"
    | "任务未达成"
    | "时区待核"
    | "统计口径"
    | "清单数量"
  result: string
}
const hidden = "（敏感内容已隐藏）"

export function versionCheck(question: string, answer: string, n: string, index: number, version?: number) {
  const q = question.normalize("NFKC")
  if (
    !/交稿|稿件|文稿|草稿|成稿/.test(q) ||
    !/版次|版本|哪一?版|几版/.test(q) ||
    /(?:不必|无需|不用|不要|不需要|别)(?:再)?(?:提供|回答|说明|写|列|说|给出|包含|显示)?(?:具体)?(?:版次|版本)/.test(
      q,
    ) ||
    answer === hidden ||
    !answer.trim()
  )
    return
  const a = answer.normalize("NFKC")
  const tags = [...a.matchAll(/#\s*(\d{1,12})\b/g)]
  const parts = tags.flatMap((tag, i) =>
    tag[1] === n ? [a.slice(tag.index! + tag[0].length, tags[i + 1]?.index)] : [],
  )
  if (!tags.length && new Set(q.match(/#\s*\d+/g)).size === 1) parts.push(a)
  if (!parts.length) return
  const versions = parts.flatMap((part) => [
    ...part.matchAll(
      /(?:\bv\s*|版本(?:号)?\s*[:为是]?\s*)(\d{1,5})(?!\d|\.\d)|第\s*([一二三四五六七八九十百零两\d]+)\s*版|初稿|首版/gi,
    ),
  ])
  const label = "第" + index + "项"
  if (
    !versions.length &&
    parts.some((p) => /(?:无法|不能|未能)(?:核实|确定|获取|查到)|版次未知|没有权限/.test(p))
  )
    return
  if (!versions.length) return label + "未明确版次" + (version ? "，当时最新交稿为 V" + version : "")
  const found = versions
    .map((m) => m[1] ?? m[2] ?? "1")
    .map((x) =>
      /^\d+$/.test(x)
        ? Number(x)
        : ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"].indexOf(x),
    )
  if (version && found.every((x) => x > 0) && !found.includes(version))
    return label + "答复版次与记录不符，当时最新交稿为 V" + version
}

export function checkTiming(
  times: number[],
  question: string,
  checks: string[],
  observations: Observation[],
  indicators?: string[],
  environment?: string,
) {
  const elapsed = times[0]
  if (
    !elapsed ||
    times.length < 3 ||
    question === hidden ||
    /(?:等待|等候|休眠|延时|延迟执行|定时|睡眠|sleep\b|等待后|暂停|倒计时|等\s*[一二三四五六七八九十百\d]+\s*(秒|分钟))/i.test(
      question,
    )
  )
    return
  const sorted = times.slice().sort((a, b) => a - b)
  const n = sorted.length
  const median = (sorted[Math.floor((n - 1) / 2)]! + sorted[Math.floor(n / 2)]!) / 2
  if (median <= 0) return
  const fact =
    "同一成员相邻一天同类请求共 " +
    n +
    " 次，耗时中位数 " +
    median +
    " ms，" +
    (environment ?? "执行环境可能不同")
  checks.push(fact)
  if (elapsed >= 15000 && elapsed >= 3 * median && elapsed - median >= 10000 && elapsed < 90000) {
    indicators?.push("相对偏慢")
    checks.push("短任务相对偏慢，仅观察，需在相同环境复测")
  }
  if (elapsed >= 90000 && elapsed >= 2 * median && elapsed - median >= 60000) {
    observations.push({
      kind: "耗时异常",
      result:
        "耗时异常，本次 " + elapsed + " ms，为中位数的 " + (elapsed / median).toFixed(2) + " 倍。" + fact,
    })
  }
}

export function inspectDelivery(
  sources: Sources,
  id: string,
  e: Evidence,
  checks: string[],
  observations: Observation[],
) {
  const lines = e.answer.trimEnd().split(/\r\n?|\n/)
  const links = [...e.answer.matchAll(/\]\([^\n)]*\)/g)].length
  const visible = e.answer && e.answer !== hidden
  if (visible) {
    const info =
      "回复共 " +
      lines.length +
      " 行，非空 " +
      lines.filter((l) => l.trim()).length +
      " 行，含 " +
      links +
      " 个 Markdown 链接"
    checks.push(info)
    const q = e.question.normalize("NFKC")
    const one =
      /(?:只|仅)(?:允许|需要|能|需|可)?(?:回复|返回|输出|回答|给出|回传)[^，,。；;行\n]{0,14}(?<![第\d十])(?:一|1)行/.test(
        q,
      )
    const two =
      /(?:第[一1]行|只[回复输出返回]{2}[两二2]行)[\s\S]{0,160}第[二2]行[^，,。；;\n]{0,30}(?:链接|下载|link)/i.test(
        q,
      )
    if (one && lines.length > 1 && !/(?:不要|不用|无需)(?:只|仅)/.test(q))
      observations.push({ kind: "回复格式", result: "要求仅回复一行，实际" + info })
    else if (
      two &&
      links &&
      !/\]\([^)]*\)/.test(lines[1] ?? "") &&
      !lines[1]?.trim() &&
      lines.slice(2).some((l) => /\]\([^)]*\)/.test(l))
    )
      observations.push({
        kind: "回复格式",
        result: "指定第二行放下载链接，实际第二行为空，链接出现在后续行",
      })
  }
  const files = sources.digital
    .prepare(
      `SELECT d.id,d.content IS NOT NULL saved,d.size,d.sha256,r.sent,r.failed
    FROM employee_deliveries d LEFT JOIN employee_delivery_receipts r ON d.id=r.delivery WHERE d.message_id=?`,
    )
    .all(id)
  if (!files.length) return
  const failed = files.filter(
    (f) => !f.saved && (f.failed || sources.failedDeliveries?.has(String(f.id))),
  ).length
  const sent = files.filter((f) => f.sent).length
  checks.push(
    "登记文件 " +
      files.length +
      " 个，已归档 " +
      files.filter((f) => f.saved).length +
      " 个" +
      (failed ? "，归档失败 " + failed + " 个" : "") +
      (sent ? "，服务端已完整响应下载 " + sent + " 个，客户端保存未知" : "，未核实下载"),
  )
  const file = files[0]
  if (!file?.saved || files.length !== 1 || !visible || !/sha[- ]?256|哈希|校验值/i.test(e.question)) return
  const digests = [...e.answer.matchAll(/\b[a-f\d]{64}\b/gi)]
  if (digests.length !== 1 || !file.sha256) return
  const bytes = lines[0]?.match(/^\s*(?:字节数\s*[:：=]?\s*)?(\d+)\s*(?:字节|bytes?)?\s*[|,，;；\s]+/i)?.[1]
  const wrongHash = digests[0]![0].toLowerCase() !== String(file.sha256).toLowerCase()
  const wrongSize = bytes !== undefined && file.size !== null && Number(bytes) !== file.size
  const fact =
    "答复与归档文件的校验值" +
    (wrongHash ? "不一致" : "一致") +
    (bytes === undefined || file.size === null ? "" : "，字节数" + (wrongSize ? "不一致" : "一致"))
  if (wrongHash || wrongSize) observations.push({ kind: "文件一致性", result: fact })
  else checks.push(fact)
}

export function ruleFinding(o: Observation): Diagnosis {
  const timing = o.kind === "耗时异常"
  const config = o.result.startsWith("配置或授权变化")
  const resume = o.result.startsWith("原会话恢复失败")
  const [title, cause, suggestion, test] = {
    清单数量: [
      "清单总数与逐项计数不符",
      "汇总数字可能未随条目增删更新",
      "从最终清单计算总数，后续更正时说明原数字与修正值",
      "增删一项并改变分组，检查总数同步变化，部分示例不作全量计数",
    ],
    统计口径: [
      "前后比较可能将未达标子组当成总体",
      "只提供了未达标人数，尚不清楚原始参与总数",
      "先确认比较全体还是只跟踪未达标者，全体比较应覆盖新增未达标者",
      "设置原未达标者改善但新增未达标者的场景，核对两种分母及变化方向",
    ],
    任务未达成: config
      ? [
          "配置变化后执行受阻，任务未达成",
          "回执指向助手配置、模型服务或授权变化，具体变更仍需核实",
          "核对原执行环境、授权与既有结果。已关闭时先确认是否还需续办，不自动重发、外发或承诺未定事项",
          "模拟配置切换、重复阻断、主动取消及恢复。关闭后不得自动重跑，获授权后仅执行一次并核对最终交付",
        ]
      : resume
        ? [
            "原会话恢复失败，任务未达成",
            "助手未能恢复原生会话，需核对原线程状态和执行端版本",
            "核对会话归属、归档状态和已有写入，未确认前不新建会话或重复写入",
            "分别验证已归档、无法恢复和已部分写入，恢复后仍使用原会话且操作不重复",
          ]
        : [
            "请求执行失败，任务未达成",
            "会话可能被占用、无法确认空闲或执行端不可用",
            "保留安全保护，提示可恢复条件，跟踪后续重试是否成功",
            "模拟会话忙和恢复空闲，检查首次未发送、恢复后仅执行一次并可见结果",
          ],
    历史状态: [
      "问候中主动提及未经核实的历史文件状态",
      "可能沿用了旧快照，缺少本轮读取证据",
      "简单问候不主动带出文件位置，引用旧结果时标明时点",
      "上轮操作文件后单独问候，核对不回显位置、不保证当前状态",
    ],
    时区待核: [
      "聊天消息时间未标时区，需核对",
      "工具返回 UTC，显示时间可能未转换",
      "按使用者时区显示并注明换算口径，区分碰面和活动开始时间",
      "用跨日消息比对原始 UTC 和本地显示，核对日期、时区和活动安排",
    ],
    交稿版次: [
      "查询交稿版次时遗漏或误报版本号",
      "可能用稿件描述替代了版次，或把修改中理解为未交稿",
      "按事项读取当时最新交稿版次，分开说明已交与修改中",
      "两件事项交稿次数不同，其中一件正在修改，逐项核对最新已交版本号",
    ],
    耗时异常: [
      "同类任务耗时异常，需排查慢环节",
      "执行环境、排队和模型响应都可能影响耗时",
      "分段记录排队、推理和工具耗时，在相同环境复测",
      "用同类请求重复测量，核对中位数和慢请求，并排除主动等待",
    ],
    回复格式: [
      "回复格式与交付要求不符",
      "可能由字段拼接、自动附加链接或段落分隔引起",
      "交付前核对标识字段、正文长度、句数、行数与链接位置",
      "分别测试标识保留与末段格式、限字限句、仅一行和第二行放链接，单列依据不计入正文",
    ],
    文件一致性: [
      "回复与归档文件不一致",
      "可能引用旧文件或复制期间内容发生变化",
      "按同一份归档快照核对字节数与校验值",
      "同一份文件应一致，替换文件或篡改校验值应触发提示",
    ],
  }[o.kind] as [string, string, string, string]
  return {
    verdict:
      timing || o.kind === "时区待核" || o.kind === "历史状态" || o.kind === "统计口径" ? "疑似问题" : "问题",
    title,
    category: timing ? "效率与成本" : o.kind === "任务未达成" ? "可靠性" : "任务达成",
    severity: o.kind === "回复格式" ? "低" : "中",
    scene: o.kind,
    refs: timing
      ? ["question", "receipt"]
      : o.kind === "时区待核"
        ? ["answer", "steps"]
        : ["question", "answer", "receipt"],
    goal: "核对" + o.kind,
    result: o.result,
    cause,
    alternative: timing ? "执行环境可能不同" : "需对照当次任务约束确认",
    missing: timing ? "缺少分阶段耗时和同环境复测" : "人工复核",
    suggestion,
    test,
    match: 0,
  }
}
