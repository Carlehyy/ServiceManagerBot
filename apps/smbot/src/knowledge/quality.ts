export type Metadata = Record<string, string | boolean | number | null>
export type QualityCommand =
  | { action: "metadata"; value: Metadata }
  | { action: "summary"; value: string }
  | { action: "regenerate" | "cancel" }

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

export function validMetadata(value: unknown): value is Metadata {
  if (!record(value) || Object.keys(value).length > 20) return false
  return Object.entries(value).every(([key, v]) =>
    !!key && key.trim() === key && Buffer.byteLength(key) <= 64 && !/[\p{Cc}\p{Cs}]/u.test(key)
    && !["__proto__", "constructor", "prototype"].includes(key)
    && (v === null || typeof v === "boolean"
      || (typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER)
      || (typeof v === "string" && Buffer.byteLength(v) <= 1000 && !/[\u0000\p{Cs}]/u.test(v))))
}

const labels = new Map(Object.entries({
  docreader: "文档解析", chunking: "正文分块", embedding: "向量索引", multimodal: "图片处理",
  postprocess: "后处理", summary: "摘要", graph: "知识图谱", wiki: "Wiki", questions: "问题生成", question: "问题生成", auto_tag: "自动标签",
  ocr: "文字识别", caption: "图片描述", image: "图片", batch: "批次", extract: "信息提取",
  classify: "分类", page: "页面", index: "索引", chunk: "分块", parse: "解析",
}))
const metrics = new Map(Object.entries({
  pages: "页数", page_count: "页数", total_chunks: "分块", chunk_count: "分块", chunks: "分块",
  images: "图片", image_count: "图片", tokens: "词元", total_tokens: "词元", total_images: "图片",
  success_count: "成功", failed_count: "失败", skipped_count: "跳过", question_count: "问题",
}))
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const time = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : undefined

function label(name: unknown) {
  if (name === "postprocess.wiki.summary") return "Wiki 摘要"
  if (typeof name === "string" && name.startsWith("postprocess.wiki.page[")) return "Wiki 页面"
  const part = typeof name === "string" ? name.split(".").pop() ?? "" : ""
  const match = /^([a-z]+)(?:\[(\d{1,6})\])?$/.exec(part)
  const text = match && labels.get(match[1]!)
  return text ? text + (match?.[2] ? " " + (Number(match[2]) + 1) : "") : "子任务"
}
function diagnosis(span: Record<string, unknown>) {
  const reason = [span.error_message, span.error_code, span.code, span.message].filter(s => typeof s === "string").join(" ")
  if (/rate.?limit|quota|\b429\b|限流|额度/i.test(reason)) return "模型限流或额度不足，请稍后重试或联系管理员。"
  if (/timeout|timed out|deadline|超时/i.test(reason)) return "处理超时，请稍后重试。"
  if (/encrypted|password|corrupt|加密|损坏/i.test(reason)) return "请检查原文件是否加密或损坏。"
  if (/no parseable|empty|failed to parse/i.test(reason)) return "未能提取正文，请检查原件或上传带文字层的版本。"
  return "任务未成功，请核对原文和服务状态后再重试。"
}
export interface Stage {
  title: string; state: string; start?: string; end?: string; duration?: number
  detail: string[]; problem?: string; children: Stage[]
}

// Trace names, payloads and error strings may include private URLs, document IDs and model prompts.
export function projectTimeline(data: unknown, id: string, attempt?: number) {
  if (!record(data) || data.knowledge_id !== id || !count(data.attempt) || !count(data.latest_attempt)
    || data.attempt > data.latest_attempt || (attempt !== undefined && attempt !== data.attempt)) return
  const current = data.attempt
  const latest = data.latest_attempt
  const now = Date.now()
  let wikiProgress: "pending" | "running" | undefined
  let remaining = 5000
  function stage(raw: unknown, depth: number): Stage {
    if (!record(raw) || --remaining < 0 || depth > 12 || (raw.knowledge_id && raw.knowledge_id !== id)
      || (raw.attempt && raw.attempt !== current) || !Array.isArray(raw.children ?? [])) throw Error("invalid trace")
    const state = typeof raw.status === "string" && ["pending", "running", "done", "skipped", "cancelled", "failed"].includes(raw.status)
      ? raw.status : "unknown"
    // Only the Wiki job itself is authoritative. Its nested summary is separate from the document summary.
    if (current === latest && raw.name === "postprocess.wiki" && (state === "pending" || state === "running")) {
      wikiProgress = state
    }
    const detail: string[] = []
    for (const source of [raw.output, raw.metadata, raw.input]) {
      if (record(source)) for (const [key, name] of metrics) {
        if (count(source[key]) && !detail.some(s => s.startsWith(name + " "))) detail.push(name + " " + source[key])
      }
    }
    const start = time(raw.started_at)
    const end = time(raw.finished_at)
    const duration = count(raw.duration_ms) ? raw.duration_ms
      : start && (end || state === "running") ? Math.max(0, (end ? Date.parse(end) : now) - Date.parse(start)) : undefined
    return { title: depth ? label(raw.name) : "处理总览", state, start, end, duration, detail,
      problem: state === "failed" ? diagnosis(raw) : undefined,
      children: Array.isArray(raw.children) ? raw.children.map(v => stage(v, depth + 1)) : [] }
  }
  try {
    const trace = stage(data.trace, 0)
    return { attempt: current, latest, trace, wikiProgress,
      lastActivity: time(data.last_activity_at),
      stall: data.stall_state === "stalled" || data.stall_state === "queued" ? data.stall_state : undefined,
      issue: record(data.last_error) ? label(data.last_error.stage) + " · " + diagnosis(data.last_error) : undefined }
  } catch { return }
}
export type Timeline = NonNullable<ReturnType<typeof projectTimeline>>
