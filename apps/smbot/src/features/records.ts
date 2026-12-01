/**
 * 消息/问答落盘与业务文件完整性（对拍 logsink.log_msg / log_qa / biz_check_integrity）。
 * 开发期写到 data/smbot-dev/records/，不与现网 records/ 混用。
 */
import { appendFileSync, existsSync, mkdirSync, statSync } from "node:fs"
import path from "node:path"
import { log, nowText } from "../logger.js"

export interface RecordPaths {
  dir: string
  chat: string
  questions: string
  /** 会话执行轨迹（一回合一行；记录器为唯一写入方）。 */
  trajectory: string
}

/**
 * 严格轨授权标记（入站治理）：写入记录时随带的授权指纹与生效时刻。
 * prompt 注入侧（dm-history）按「当前 convKey + 当前指纹」精确过滤——
 * 缺标记（legacy/旧版本）或异指纹（政策改版/换角色）的旧记录不可注入，仅供后台查看。
 */
export interface RecordGrant {
  fingerprint: string
  /** 当前授权生效时刻（epoch 秒），供比对与审计。 */
  epoch: number
}

export function recordPaths(dir: string): RecordPaths {
  mkdirSync(dir, { recursive: true })
  return {
    dir,
    chat: path.join(dir, "chat.jsonl"),
    questions: path.join(dir, "questions.jsonl"),
    trajectory: path.join(dir, "trajectory.jsonl"),
  }
}

function append(file: string, rec: Record<string, unknown>): void {
  mkdirSync(path.dirname(file), { recursive: true })
  appendFileSync(file, JSON.stringify(rec, null, 0) + "\n", "utf8")
}

export function logMsg(files: RecordPaths, sender: string, content: string, msgId = "", chatKey = "", quoted = "", now = nowText(), grant?: RecordGrant): void {
  const rec: Record<string, unknown> = { ts: now, msgId, sender, content, answered: false, chatKey }
  if (quoted) rec.quoted = quoted
  if (grant) rec.grant = { fingerprint: grant.fingerprint, epoch: grant.epoch }
  append(files.chat, rec)
}

export function logQa(files: RecordPaths, sender: string, question: string, answer: string, fromKb = false, chatKey = "", now = nowText(), grant?: RecordGrant): void {
  const rec: Record<string, unknown> = { ts: now, sender, question, answer, from_kb: fromKb, chatKey }
  if (grant) rec.grant = { fingerprint: grant.fingerprint, epoch: grant.epoch }
  append(files.questions, rec)
}

export class BizIntegrity {
  private baseline = new Map<string, number>()
  constructor(private readonly files: string[]) {}

  /** bot 自己改完文件后刷新基线。 */
  refresh(): void {
    for (const f of this.files) {
      try { this.baseline.set(f, existsSync(f) ? statSync(f).mtimeMs : 0) } catch { this.baseline.set(f, 0) }
    }
  }

  /** 比对基线，返回被外部改动的文件名（basename），并刷新基线。只告警不阻断。 */
  check(): string[] {
    const changed: string[] = []
    for (const f of this.files) {
      let cur = 0
      try { cur = existsSync(f) ? statSync(f).mtimeMs : 0 } catch { continue }
      const prev = this.baseline.get(f)
      if (prev !== undefined && cur !== prev) changed.push(path.basename(f))
      this.baseline.set(f, cur)
    }
    if (changed.length) log("完整性", `⚠️ 业务文件被外部改动: ${changed.join(", ")}`)
    return changed
  }
}
