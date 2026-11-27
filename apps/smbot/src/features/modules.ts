/** WeITSM 多模块清单扫描（对拍 eabot/modules.py）：扫描 SOURCE_REPO 各模块下含 .git 的一级子仓。 */
import { existsSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { log } from "../logger.js"

export const WEITSM_MODULES: Record<string, string> = {
  change_control_backend: "WeITSM-变更管理-后端代码仓",
  change_control_frontend: "WeITSM-变更管理-前端代码仓",
  engage_backend: "WeITSM-运维管理服务-后端代码仓",
  "opsGRC-qualification_backend": "WeITSM-运维人员资质管理-后端代码仓",
  opsGRC_orc_backend: "WeITSM-操作风控-后端代码仓",
  "opsGRC-rom_backend": "WeITSM-例行工作库-后端代码仓",
  "opsGRC-task_backend": "WeITSM-作业管理-后端代码仓",
  releaseManagement_backend: "WeITSM-IT准入管理-后端代码仓",
  weDeploy_backend: "WeITSM-部署桌面-后端代码仓",
}

export function buildModulesDesc(reposMap: Record<string, string[]>): string {
  return Object.entries(WEITSM_MODULES).map(([name, desc]) => {
    const repos = reposMap[name] ?? []
    return repos.length
      ? `- ${name}/ （${desc}）：下辖 ${repos.length} 个代码仓 ${repos.join("、")}`
      : `- ${name}/ （${desc}）：下辖代码仓待扫描确认`
  }).join("\n")
}

export class ModuleScanner {
  repos: Record<string, string[]> = {}
  desc = ""
  private timer: NodeJS.Timeout | null = null
  private started = false

  constructor(private sourceRepo: string, private intervalSec = 300) {}

  /** 扫描一次；返回是否变化。源目录不存在则 false（安全空操作）。 */
  scan(): boolean {
    if (!this.sourceRepo || !existsSync(this.sourceRepo) || !statSync(this.sourceRepo).isDirectory()) return false
    const neu: Record<string, string[]> = {}
    for (const mod of Object.keys(WEITSM_MODULES)) {
      const dir = path.join(this.sourceRepo, mod)
      const repos: string[] = []
      if (existsSync(dir) && statSync(dir).isDirectory()) {
        for (const child of readdirSync(dir).sort()) {
          const p = path.join(dir, child)
          try {
            if (statSync(p).isDirectory() && existsSync(path.join(p, ".git"))) repos.push(child)
          } catch { /* 忽略单目录失败 */ }
        }
      }
      neu[mod] = repos
    }
    const changed = JSON.stringify(neu) !== JSON.stringify(this.repos)
    if (changed) {
      const old = this.repos
      this.repos = neu
      this.desc = buildModulesDesc(neu)
      for (const mod of Object.keys(WEITSM_MODULES)) {
        const a = old[mod] ?? [], b = neu[mod] ?? []
        if (JSON.stringify(a) !== JSON.stringify(b) && (Object.keys(old).length || a.length)) {
          const added = b.filter((r) => !a.includes(r))
          const removed = a.filter((r) => !b.includes(r))
          const detail = [...(added.length ? [`新增 ${JSON.stringify(added)}`] : []), ...(removed.length ? [`移除 ${JSON.stringify(removed)}`] : [])]
          log("模块扫描", `${mod}: ${detail.join("；")}`)
        }
      }
      const total = Object.values(neu).reduce((n, v) => n + v.length, 0)
      log("模块扫描", `清单已刷新：9 模块共 ${total} 个代码仓`)
    }
    return changed
  }

  start(): void {
    if (this.started) return
    this.started = true
    try { this.scan() } catch (e) { log("模块扫描", `首扫失败: ${String(e)}`) }
    const sec = Math.max(30, this.intervalSec)
    this.timer = setInterval(() => { try { this.scan() } catch (e) { log("模块扫描", `失败（下个周期重试）: ${String(e)}`) } }, sec * 1000)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.started = false
  }
}
