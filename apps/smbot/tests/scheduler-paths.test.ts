/** 调度文件布局：共享模式加载/监听系统+用户任务表，隔离模式只碰 data/smbot-dev/。 */
import path from "node:path"
import { describe, expect, it } from "vitest"
import { schedulerPaths } from "../src/features/scheduler-paths.js"
import { dataMode, runtimeDataPath } from "../src/paths.js"

const base = path.resolve("D:/tmp/smbot-base")
const system = path.join(base, "data", "tasks.json")

describe("schedulerPaths", () => {
  it("隔离模式：用户表/状态/执行记录都在 data/smbot-dev，只加载用户表（从不读系统 tasks.json）", () => {
    const p = schedulerPaths(base, "isolated", system)
    expect(p.userTasksFile).toBe(path.join(base, "data", "smbot-dev", "tasks_user.json"))
    expect(p.stateFile).toBe(path.join(base, "data", "smbot-dev", "smbot_scheduler_state.json"))
    expect(p.runsFile).toBe(path.join(base, "data", "smbot-dev", "scheduler_runs.jsonl"))
    expect(p.systemTasksFile).toBe(system)
    expect(p.loadFiles).toEqual([p.userTasksFile])
    expect(p.watchFiles).toEqual([p.userTasksFile])
  })

  it("共享模式：系统表在前、用户表在后（同 id 用户表覆盖），两个文件都热重载", () => {
    const p = schedulerPaths(base, "shared", system)
    expect(p.userTasksFile).toBe(path.join(base, "data", "tasks_user.json"))
    expect(p.stateFile).toBe(path.join(base, "data", "smbot_scheduler_state.json"))
    expect(p.runsFile).toBe(path.join(base, "data", "scheduler_runs.jsonl"))
    expect(p.loadFiles).toEqual([system, p.userTasksFile])
    expect(p.watchFiles).toEqual([system, p.userTasksFile])
  })

  it("dataMode 仅 SMBOT_DATA_MODE=shared 视为共享，其余（含未设置）一律隔离", () => {
    expect(dataMode({} as NodeJS.ProcessEnv)).toBe("isolated")
    expect(dataMode({ SMBOT_DATA_MODE: "isolated" } as NodeJS.ProcessEnv)).toBe("isolated")
    expect(dataMode({ SMBOT_DATA_MODE: "shared" } as NodeJS.ProcessEnv)).toBe("shared")
    expect(runtimeDataPath(base, "tasks_user", "isolated")).toBe(path.join(base, "data", "smbot-dev", "tasks_user.json"))
  })
})
