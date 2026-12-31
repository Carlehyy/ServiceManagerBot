import { groupBudget, type Overview } from "./contract.js"
import { day, type Ledger } from "./ledger.js"
import { hash } from "./sources.js"

export const today = (now: number) => Math.floor((now + 8 * 3600000) / day)

// calls remains the authoritative total across upgrades, retries and model switches.
// Only scheduled, separately authorized calls have a row in operations_syntheses.
export class Automation {
  constructor(private ledger: Ledger) {}
  budget(now: number, enabled: boolean) {
    const date = today(now)
    const limit = Number(this.ledger.settings().quota)
    const groupLimit = enabled ? groupBudget(limit) : 0
    const used = Number(this.ledger.db.prepare("SELECT n FROM calls WHERE date=?").get(date)?.n ?? 0)
    const groupUsed = Number(
      this.ledger.db.prepare("SELECT count(*) n FROM operations_syntheses WHERE date=?").get(date)!.n,
    )
    return {
      used,
      limit,
      singleUsed: used - groupUsed,
      singleLimit: limit - groupLimit,
      groupLimit,
      groupUsed,
    }
  }
  charge(now: number, model?: string) {
    const db = this.ledger.db
    db.exec("BEGIN IMMEDIATE")
    try {
      db.prepare("INSERT INTO calls VALUES(?,1) ON CONFLICT(date) DO UPDATE SET n=n+1").run(today(now))
      const id = model
        ? db
            .prepare("INSERT INTO operations_syntheses(date,model,at,status) VALUES(?,?,?,'进行中')")
            .run(today(now), hash(model), now).lastInsertRowid
        : undefined
      db.exec("COMMIT")
      return id
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  }
  finish(
    id: number | bigint,
    now: number,
    status: "已形成建议" | "未发现共性" | "证据变化" | "调用失败" | `结果校验失败（${string}）`,
  ) {
    this.ledger.db.prepare("UPDATE operations_syntheses SET status=?,at=? WHERE id=?").run(status, now, id)
  }
  acknowledge(alert: string) {
    this.ledger.db.prepare("INSERT OR REPLACE INTO operations_health VALUES(1,?)").run(alert)
  }
  report(
    now: number,
    key: string | undefined,
    pending: number,
    unavailable: boolean,
    semantic: boolean,
    stalled: boolean,
    recovering: boolean,
    waiting?: string,
  ): Overview["analysis"]["automation"] {
    const { db } = this.ledger
    const config = this.ledger.settings()
    const { singleLimit, singleUsed, groupLimit, groupUsed, used, limit } = this.budget(now, !!key)
    const model = hash(key ?? "")
    const count = db
      .prepare(
        "SELECT count(*) completed, sum(status='已形成建议') confirmed FROM operations_syntheses WHERE date=? AND model=? AND status IN ('已形成建议','未发现共性')",
      )
      .get(today(now), model)!
    const last = db
      .prepare("SELECT at,status FROM operations_syntheses WHERE model=? ORDER BY id DESC LIMIT 1")
      .get(model)
    const lastGroup = Number(
      db
        .prepare(
          "SELECT at FROM operations_syntheses WHERE model=? AND status IN ('已形成建议','未发现共性') ORDER BY id DESC LIMIT 1",
        )
        .get(model)?.at ?? 0,
    )
    const status = !key
      ? "未启用跨案例 AI"
      : !last
        ? "等待同类案例"
        : last.status === "进行中" && now - Number(last.at) > 180000
          ? "上轮中断"
          : String(last.status)
    let warning: string | undefined
    if (unavailable) warning = "分析模型不可用，请在分析设置中检查模型。"
    else if (config.paused) warning = "自动分析已暂停，可在分析设置中恢复。"
    else if (stalled) warning = "后台扫描已停滞，请检查平台运行服务。"
    else if (key && /失败|中断/.test(status) && now - Number(last?.at) < day)
      warning = "跨案例 AI " + status + "，保留本地建议。平台会自动重试，并继续检查其他主题。"
    else if (key && !groupLimit) warning = "每日上限过低，请至少设为 2 次以预留综合分析额度。"
    else if (pending && (singleUsed >= singleLimit || used >= limit))
      warning =
        "单案额度已用完，排队任务将在北京时间零点后继续。" +
        (key && groupUsed < groupLimit && used < limit ? "跨案例额度仍可用。" : "")
    else if (key && groupUsed >= groupLimit) warning = "今日跨案例额度已用完，明天自动继续。"
    else if (recovering) warning = "有单案连续失败，平台会在冷却后自动重试。"
    else if (semantic && !key) warning = "跨案例 AI 未开启，目前仅对单案进行 AI 分析。"
    const event = warning
      ? hash(["analysis", warning, config.revision, warning.includes("额度") ? today(now) : null])
      : undefined
    const seen = db.prepare("SELECT seen FROM operations_health WHERE id=1").get()?.seen
    return {
      singleLimit,
      singleUsed,
      groupLimit,
      groupUsed,
      completed: Number(count.completed),
      confirmed: Number(count.confirmed),
      lastGroup,
      status: waiting && !warning && !config.paused ? waiting : status.split("（")[0]!,
      warning,
      alert: event !== seen ? event : undefined,
    }
  }
}
