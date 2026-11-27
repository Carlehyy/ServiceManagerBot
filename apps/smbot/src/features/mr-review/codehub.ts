/**
 * CodeHub 端口：读预检 / 远程查询 / 未关闭意见 / 产出写入。
 * 写操作（评论、resolve、删 note）默认关闭：只有 SMBOT_CODEHUB_WRITE=1 才执行。
 * 开发期绝不往真实 MR 写。
 */
import { spawn } from "node:child_process"
import type { OpenIssue } from "./behavior.js"

export interface MrOutputResult {
  note: boolean
  discussion: boolean
  notify: boolean
  partial?: string[]
  merged_skip?: boolean
  dup_closed?: number
  resolved?: number
  archived?: number
}

export interface MrRemote {
  state?: string
  unresolved_discussions_count?: number
  title?: string
  author?: { username?: string }
  forbidden?: boolean
}

export interface MrDiscussion {
  id: string
  individual_note?: boolean
  resolved?: boolean
  notes?: Array<{ id?: string; body?: string; author?: string; resolved?: boolean }>
}

export interface CodeHubPort {
  readonly writesEnabled: boolean
  checkAccess(repo: string, mrId: string): Promise<"ok" | "403" | "unknown">
  fetchOpenIssues(repo: string, mrId: string): Promise<OpenIssue[]>
  queryMr(repo: string, mrId: string): Promise<MrRemote>
  countIssues(repo: string, mrId: string): Promise<{ total: number; open: number }>
  fetchDiscussions(repo: string, mrId: string): Promise<MrDiscussion[]>
  executeOutput(repo: string, mrId: string, coordPath: string, recheckSeq: number): Promise<MrOutputResult>
  resolveIssue(repo: string, mrId: string, discussionId: string): Promise<boolean>
  postNote?(repo: string, mrId: string, body: string): Promise<boolean>
  deleteNotes?(repo: string, mrId: string, noteIds: string[]): Promise<number>
}

export type CliRunner = (args: string[], timeoutSec?: number) => Promise<{ code: number; out: string; err: string }>

export function spawnCli(cli: string, args: string[], timeoutSec = 15): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    let out = "", err = ""
    const child = spawn(cli, args, { windowsHide: true })
    const timer = setTimeout(() => { child.kill(); resolve({ code: -1, out, err: err + "timeout" }) }, timeoutSec * 1000)
    child.stdout?.on("data", (d) => (out += String(d)))
    child.stderr?.on("data", (d) => (err += String(d)))
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out, err: String(e) }) })
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, out, err }) })
  })
}

export function writesEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SMBOT_CODEHUB_WRITE === "1" || env.SMBOT_CODEHUB_WRITE === "true"
}

export class ReadOnlyCodeHub implements CodeHubPort {
  readonly writesEnabled: boolean
  constructor(private readonly cli = "codehub-cli", opts: { writes?: boolean; runner?: CliRunner } = {}) {
    this.writesEnabled = Boolean(opts.writes)
    this.runner = opts.runner ?? ((args, t) => spawnCli(this.cli, args, t))
  }
  private readonly runner: CliRunner

  private async runJson(args: string[], timeoutSec = 15): Promise<{ data: unknown; blob: string; code: number }> {
    const r = await this.runner(args, timeoutSec)
    const blob = `${r.out}\n${r.err}`
    if (r.code !== 0 || !r.out.trim()) return { data: null, blob, code: r.code }
    try { return { data: JSON.parse(r.out), blob, code: r.code } } catch { return { data: null, blob, code: r.code } }
  }

  async checkAccess(repo: string, mrId: string): Promise<"ok" | "403" | "unknown"> {
    const { data, blob, code } = await this.runJson(["mr", "view", mrId, "-p", repo, "--host", "green", "--json", "state"])
    if (code === 0 && data) return "ok"
    const low = blob.toLowerCase()
    return low.includes("403") || low.includes("unauthorized") || low.includes("ch.00401008") ? "403" : "unknown"
  }

  async queryMr(repo: string, mrId: string): Promise<MrRemote> {
    const { data, blob, code } = await this.runJson(["mr", "view", String(mrId), "-p", repo, "--host", "green", "--format", "json", "--json", "state,unresolved_discussions_count,title,author"])
    if (code === 0 && data && typeof data === "object") return data as MrRemote
    const low = blob.toLowerCase()
    if (low.includes("403") || low.includes("unauthorized") || low.includes("ch.00401008")) return { forbidden: true }
    return {}
  }

  async countIssues(repo: string, mrId: string): Promise<{ total: number; open: number }> {
    const { data, code } = await this.runJson(["mr", "review", "list", String(mrId), "-p", repo, "--host", "green", "--format", "json"], 20)
    if (code !== 0 || !data) return { total: 0, open: 0 }
    const items = Array.isArray(data) ? data : (data as { reviews?: unknown[]; discussions?: unknown[] }).reviews ?? (data as { discussions?: unknown[] }).discussions ?? []
    let total = 0, open = 0
    for (const r of items) {
      if (!r || typeof r !== "object") continue
      const rec = r as { individual_note?: boolean; resolved?: boolean }
      if (rec.individual_note === false) { total += 1; if (!rec.resolved) open += 1 }
    }
    return { total, open }
  }

  async fetchDiscussions(repo: string, mrId: string): Promise<MrDiscussion[]> {
    const { data, code } = await this.runJson(["mr", "review", "list", String(mrId), "-p", repo, "--host", "green", "--format", "json"], 20)
    if (code !== 0 || !data) return []
    const items = Array.isArray(data) ? data : (data as { discussions?: unknown[] }).discussions ?? (data as { reviews?: unknown[] }).reviews ?? []
    return items.filter((x): x is MrDiscussion => Boolean(x && typeof x === "object"))
  }

  async fetchOpenIssues(repo: string, mrId: string): Promise<OpenIssue[]> {
    const discussions = await this.fetchDiscussions(repo, mrId)
    const out: OpenIssue[] = []
    for (const d of discussions) {
      if (d.individual_note === false && !d.resolved && d.id) {
        out.push({ id: d.id, body: d.notes?.[0]?.body ?? "", author: d.notes?.[0]?.author ?? "", replies: (d.notes ?? []).slice(1).map((n) => ({ author: n.author ?? "", body: n.body ?? "" })) })
      }
    }
    return out
  }

  async executeOutput(): Promise<MrOutputResult> {
    return { note: false, discussion: false, notify: false }
  }

  async resolveIssue(): Promise<boolean> {
    return false
  }
}

/** 测试替身：记录写操作，远程查询可注入。 */
export class FakeCodeHub implements CodeHubPort {
  readonly writesEnabled: boolean
  resolved: string[] = []
  notes: string[] = []
  deleted: string[] = []
  access: Record<string, "ok" | "403" | "unknown"> = {}
  remotes: Record<string, MrRemote> = {}
  issues: Record<string, OpenIssue[]> = {}
  discussions: Record<string, MrDiscussion[]> = {}
  counts: Record<string, { total: number; open: number }> = {}

  constructor(opts: { writes?: boolean } = {}) {
    this.writesEnabled = Boolean(opts.writes)
  }

  private k(repo: string, mrId: string): string {
    return `${repo}#${mrId}`
  }

  async checkAccess(repo: string, mrId: string) { return this.access[this.k(repo, mrId)] ?? "ok" }
  async queryMr(repo: string, mrId: string) { return this.remotes[this.k(repo, mrId)] ?? {} }
  async countIssues(repo: string, mrId: string) { return this.counts[this.k(repo, mrId)] ?? { total: 0, open: 0 } }
  async fetchOpenIssues(repo: string, mrId: string) { return this.issues[this.k(repo, mrId)] ?? [] }
  async fetchDiscussions(repo: string, mrId: string) { return this.discussions[this.k(repo, mrId)] ?? [] }
  async executeOutput(): Promise<MrOutputResult> { return { note: false, discussion: false, notify: false } }
  async resolveIssue(repo: string, mrId: string, discussionId: string): Promise<boolean> {
    if (!this.writesEnabled) return false
    this.resolved.push(`${repo}#${mrId}:${discussionId}`)
    return true
  }
  async postNote(repo: string, mrId: string, body: string): Promise<boolean> {
    if (!this.writesEnabled) return false
    this.notes.push(`${repo}#${mrId}:${body}`)
    return true
  }
  async deleteNotes(repo: string, mrId: string, noteIds: string[]): Promise<number> {
    if (!this.writesEnabled) return 0
    this.deleted.push(...noteIds.map((id) => `${repo}#${mrId}:${id}`))
    return noteIds.length
  }
}

