/**
 * CodeHub 端口：MR 读权限预检、未关闭意见、检视产出（Note/Discussion/通知）。
 * 默认实现只做只读预检（codehub-cli 在 PATH 时），产出写入为空操作——
 * 开发期绝不往真实 MR 写评论；切换时再接入 protection.py / _execute_mr_output 的完整实现。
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
}

export interface CodeHubPort {
  checkAccess(repo: string, mrId: string): Promise<"ok" | "403" | "unknown">
  fetchOpenIssues(repo: string, mrId: string): Promise<OpenIssue[]>
  executeOutput(repo: string, mrId: string, coordPath: string, recheckSeq: number): Promise<MrOutputResult>
}

export class ReadOnlyCodeHub implements CodeHubPort {
  constructor(private readonly cli = "codehub-cli") {}

  checkAccess(repo: string, mrId: string): Promise<"ok" | "403" | "unknown"> {
    return new Promise((resolve) => {
      let blob = ""
      const timer = setTimeout(() => { child.kill(); resolve("unknown") }, 15_000)
      const child = spawn(this.cli, ["mr", "view", mrId, "-p", repo, "--host", "green", "--json", "state"], { windowsHide: true })
      child.stdout?.on("data", (d) => (blob += String(d)))
      child.stderr?.on("data", (d) => (blob += String(d)))
      child.on("error", () => { clearTimeout(timer); resolve("unknown") })
      child.on("close", (code) => {
        clearTimeout(timer)
        if (code === 0) return resolve("ok")
        const low = blob.toLowerCase()
        resolve(low.includes("403") || low.includes("unauthorized") || low.includes("ch.00401008") ? "403" : "unknown")
      })
    })
  }

  async fetchOpenIssues(): Promise<OpenIssue[]> {
    return []
  }

  async executeOutput(): Promise<MrOutputResult> {
    return { note: false, discussion: false, notify: false }
  }
}
