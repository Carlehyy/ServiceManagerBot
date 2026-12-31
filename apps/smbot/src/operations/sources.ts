import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { sensitiveText, employeeSteps } from "../agent/acp/employee-steps.js"
import type { AuthService } from "../admin/auth.js"
import { ModelStorage } from "../model-config/storage.js"
import { History } from "../personal-assistant/history.js"
import { storedSpace, type space } from "../personal-assistant/workspace.js"
import type { AssistantAccess } from "../personal-assistant/routing.js"
import type { z } from "zod"

export const sources = ["超级助理", "数字员工", "事件中枢"] as const
export type Source = (typeof sources)[number]
export type Ref = {
  source: Source
  uid: number
  owner: string
  id: string
  at: number
  started?: number
  room?: string
}
export type Evidence = {
  question: string
  answer: string
  receipt: string
  steps?: string
}
export type Sample = {
  evidence: Evidence
  status: string
  signal?: string
  family?: string
  thread?: string
  version: string
  task?: string
  elapsed?: number
}
export const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
// Keep the original ledger signature when enriching the local index on upgrade.
export const signatureOf = ({ family, thread, ...sample }: Sample) => hash(sample)
export const keyOf = (r: Ref) => hash([r.source, r.owner, r.uid, r.room, r.id])
export const mask = (s: string) =>
  sensitiveText.test(s) ||
  /(?:cookie|access[_-]?key|pass(?:word|wd)|authorization|token|api[_-]?key|secret|密码|口令|令牌|密钥)\s*(?:为|是|[:=：]|\s)\s*\S|https?:\/\/[^/\s]+:[^/\s]+@|(?:^|\s)[a-zA-Z]:\\|\/(?:Users|home|root|var|etc)\//i.test(
    s,
  )
    ? "（敏感内容已隐藏）"
    : s
const evidence = (question: string, answer: string, receipt: string, steps?: string): Evidence => ({
  question: mask(question),
  answer: mask(answer),
  receipt: mask(receipt),
  steps: steps ? mask(steps) : undefined,
})

type Room = z.infer<typeof space>["rooms"][number]
export class Sources {
  constructor(
    readonly auth: AuthService,
    readonly digital: DatabaseSync,
    readonly routing: DatabaseSync | undefined,
    readonly dir: string,
    readonly access?: AssistantAccess,
    readonly visible?: (uid: number) => string[],
    readonly failedDeliveries?: ReadonlySet<string>,
    readonly versionAt?: (uid: number, item: string, at: number) => number | undefined,
  ) {}
  members() {
    return new Map(
      this.auth
        .listUsers()
        .filter((u) => u.role === "user" && u.enabled && !u.mustChangePassword)
        .map((u) => [
          u.id,
          { owner: JSON.stringify([u.username, u.createdAt]), created: Date.parse(u.createdAt) },
        ]),
    )
  }
  // Only index original turns. A copied branch has no client_message_id.
  discover(source: Source, since: number, limit: number) {
    if (source === "数字员工")
      return this.digital
        .prepare(
          `SELECT c.owner_id uid,a.id,a.created_at*1000 at
      FROM digital_employee_messages a JOIN digital_employee_conversations c ON c.id=a.conversation_id
      JOIN digital_employee_messages u ON u.rowid=a.rowid-1 AND u.conversation_id=c.id AND u.created_at=a.created_at
      WHERE a.role='assistant' AND a.status IN ('complete','failed','interrupted')
      AND u.role='user' AND u.client_message_id IS NOT NULL AND a.created_at>=?
      ORDER BY a.created_at DESC,a.id LIMIT ?`,
        )
        .all(since / 1000, limit)
    if (source === "事件中枢" && this.routing)
      return this.routing
        .prepare(
          `SELECT owner_id uid,id,updated_at at,(SELECT min(at) FROM sr_history WHERE item_id=sr_items_alias.id) started
      FROM sr_active_items AS sr_items_alias WHERE updated_at>=?
      AND (SELECT min(at) FROM sr_history WHERE item_id=sr_items_alias.id)>=?
      ORDER BY updated_at DESC,id LIMIT ?`,
        )
        .all(since, since, limit)
    return []
  }

  // One reader per reconciliation pass. No decrypted chat is retained between requests.
  reader() {
    const agents = new Map<number, Set<string>>()
    const rooms = new Map<number, z.infer<typeof space> | undefined>()
    const archived = new Map<string, Room>()
    const pages = new Map<string, Room["messages"]>()
    return (ref: Ref, owner: string): Sample | undefined => {
      const { uid, id, source } = ref
      if (ref.owner !== hash(owner)) return
      if (source === "超级助理") {
        if (!this.access?.allows(uid) || !ref.room) return
        if (!rooms.has(uid)) {
          const d = storedSpace.optional().parse(new ModelStorage(this.dir).read(uid))
          rooms.set(uid, d?.version === 2 && d.owner === owner ? d : undefined)
        }
        const doc = rooms.get(uid)
        if (!doc) return
        const history = new History(this.dir, uid)
        const k = uid + "/" + ref.room
        if (doc.archive?.includes(ref.room) && !archived.has(k)) archived.set(k, history.archived(ref.room))
        const room = doc.rooms.find((r) => r.id === ref.room) ?? archived.get(k)
        if (!room) return
        let list = room.messages
        let i = list.findIndex((m) => m.requestId === id)
        for (let p = room.pages ?? 0; i < 0 && p > 0; p--) {
          const key = k + "/" + p
          if (!pages.has(key)) pages.set(key, history.page(room, p))
          list = pages.get(key)!
          i = list.findIndex((m) => m.requestId === id)
        }
        const a = list[i],
          q = list[i - 1],
          o = a?.outcome
        if (
          !a ||
          a.role !== "assistant" ||
          q?.role !== "user" ||
          q.preference ||
          a.preference ||
          a.drill?.simulated ||
          o?.practiceTrial
        )
          return
        const signal =
          o?.goal === "cancelled" || o?.goal === "superseded"
            ? undefined
            : o?.corrected
              ? "成员纠正"
              : o?.feedback === "rejected"
                ? "稿件未采纳"
                : o?.effect === "uncertain"
                  ? "操作结果不确定"
                  : o?.goal === "interrupted"
                    ? "执行中断"
                    : o?.effect === "accepted"
                      ? "仅有受理回执"
                      : o?.goal === "blocked" && o.effect !== "rejected"
                        ? "目标受阻"
                        : undefined
        const status =
          o?.goal === "fulfilled" && o.effect === "applied" && o.evidence === "transaction"
            ? "事务已写入"
            : o?.feedback === "adopted"
              ? o.natural
                ? "推断采纳"
                : "明确采纳"
              : o?.goal === "waiting"
                ? "等待补充"
                : o?.goal === "cancelled"
                  ? "已取消"
                  : o?.goal === "superseded"
                    ? "已替代"
                    : (signal ?? "结果待核实")
        const receipt = o
          ? [
              "目标 " + o.goal,
              "效果 " + o.effect,
              "证据 " + o.evidence,
              o.total && "完成 " + (o.completed ?? 0) + "/" + o.total,
              o.feedback && (o.natural ? "自然语言推断 " : "成员反馈 ") + o.feedback,
              o.corrected && "有纠正",
              o.skillVersion && "技能版本 " + o.skillVersion,
              a.executor && "已委派",
              a.usage && "输入量 " + a.usage.input,
            ]
              .filter(Boolean)
              .join(" · ")
          : "未采集回执"
        return {
          status,
          signal,
          family: hash([o?.skillId, a.executor?.name]),
          thread: ref.room,
          version: hash([o?.skillId, o?.skillVersion, a.executor?.name]),
          task: o?.taskId ?? o?.planId,
          evidence: evidence(q.text, a.text, receipt, a.calls?.join(" → ")),
        }
      }
      if (source === "数字员工") {
        const row = this.digital
          .prepare(
            `SELECT a.status,a.steps,a.elapsed_ms,a.content answer,u.content question,c.agent_id,c.id thread
          FROM digital_employee_messages a JOIN digital_employee_conversations c ON c.id=a.conversation_id
          JOIN digital_employee_messages u ON u.rowid=a.rowid-1 AND u.conversation_id=c.id AND u.created_at=a.created_at
          WHERE a.id=? AND c.owner_id=? AND a.role='assistant' AND u.role='user' AND u.client_message_id IS NOT NULL
          AND a.status IN ('complete','failed','interrupted')`,
          )
          .get(id, uid)
        if (!row) return
        if (this.visible) {
          if (!agents.has(uid)) agents.set(uid, new Set(this.visible(uid)))
          if (!agents.get(uid)?.has(String(row.agent_id))) return
        }
        const steps = row.steps
          ? employeeSteps.safeParse(JSON.parse(String(row.steps))).data?.filter((s) => s.kind !== "think")
          : undefined
        const elapsed = typeof row.elapsed_ms === "number" ? row.elapsed_ms : undefined
        const signal =
          row.status === "failed"
            ? "执行失败"
            : row.status === "interrupted"
              ? "执行中断"
              : steps?.some((s) => s.status === "failed")
                ? "步骤失败"
                : undefined
        return {
          status: signal ?? "回复完成，结果待核实",
          signal,
          elapsed,
          thread: String(row.thread),
          version: hash(row.agent_id),
          evidence: evidence(
            String(row.question),
            String(row.answer),
            "执行 " + row.status + (elapsed != null ? " · " + elapsed + " ms" : "") + " · 业务回执未采集",
            steps?.map((s) => s.kind + " " + (s.status ?? "未知")).join(" → "),
          ),
        }
      }
      const row = this.routing
        ?.prepare("SELECT * FROM sr_active_items WHERE id=? AND owner_id=?")
        .get(id, uid)
      if (!row || !this.routing) return
      const trail = this.routing
        .prepare(`SELECT kind,text,at FROM sr_history WHERE item_id=? ORDER BY seq DESC LIMIT 100`)
        .all(id)
        .reverse()
      const status = String(row.status)
      const writeback = this.routing
        .prepare(
          "SELECT state,outcome,evidence FROM sr_task_ops WHERE item=? AND owner=? ORDER BY rowid DESC LIMIT 1",
        )
        .get(id, uid)
      const task = writeback
        ? " · 任务回写 " + writeback.state + " · 结果 " + (writeback.outcome ?? "待定")
        : " · 未采集任务回写"
      const attempts = this.routing
        .prepare("SELECT count(*) n FROM smart_routing_runs WHERE item_id=? AND owner_id=?")
        .get(id, uid)?.n
      return {
        status:
          (
            {
              running: "处理中",
              queued: "排队中",
              completed: "处理结束",
              blocked: "目标受阻",
              decision: "等待决策",
              closed: "已关闭",
              waiting: "等待处理",
            } as Record<string, string>
          )[status] ?? status,
        signal: ["failed", "blocked"].includes(status) ? "目标受阻" : undefined,
        family: hash(row.rule_id),
        version: hash([row.rule_id, row.revision]),
        evidence: evidence(
          String(row.title),
          String(row.summary ?? ""),
          `状态 ${status} · ${row.event_count} 次投递 · ${attempts} 次运行 · 规则版本 ${row.revision}${task}`,
          trail
            .map((t) => new Date(Number(t.at)).toISOString() + " " + t.kind + " " + mask(String(t.text)))
            .join("\n"),
        ),
      }
    }
  }
}
