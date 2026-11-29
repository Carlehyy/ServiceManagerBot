/**
 * 调度器文件布局（纯函数，便于单测与后台展示）。
 *
 * - 用户任务表 / 调度状态 / 执行记录统一走 runtimeDataPath：
 *   共享模式 → data/，隔离模式 → data/smbot-dev/（绝不碰现网 data/）；
 * - 系统任务表（data/tasks.json）只在共享模式加载与监听：隔离模式完全不读，
 *   避免开发机把现网午夜 FAQ 合并等任务跑起来；
 * - 共享模式先加载系统表再加载用户表（同 id 用户表覆盖），两个文件都热重载；
 *   隔离模式只加载/监听用户表。
 */
import { runtimeDataPath, type DataMode } from "../paths.js"

export interface SchedulerPaths {
  /** 用户任务表绝对路径（后台可写）。 */
  userTasksFile: string
  /** 系统任务表绝对路径（仅共享模式加载，后台只读）。 */
  systemTasksFile: string
  /** 调度状态（next_run/last_*）绝对路径。 */
  stateFile: string
  /** 执行记录 jsonl 绝对路径。 */
  runsFile: string
  /** 需要加载的任务表（后者同 id 覆盖前者）。 */
  loadFiles: string[]
  /** 需要热重载监听的任务表。 */
  watchFiles: string[]
}

/**
 * @param baseDir 运行基目录（SMBOT_BASE_DIR）
 * @param mode 数据模式（isolated/shared）
 * @param systemTasksFile 系统任务表的解析后绝对路径（调用方按 data_files.tasks_system 解析）
 */
export function schedulerPaths(baseDir: string, mode: DataMode, systemTasksFile: string): SchedulerPaths {
  const userTasksFile = runtimeDataPath(baseDir, "tasks_user", mode)
  const stateFile = runtimeDataPath(baseDir, "scheduler_state", mode)
  const runsFile = runtimeDataPath(baseDir, "scheduler_runs", mode)
  if (mode === "shared") {
    return {
      userTasksFile,
      systemTasksFile,
      stateFile,
      runsFile,
      loadFiles: [systemTasksFile, userTasksFile],
      watchFiles: [systemTasksFile, userTasksFile],
    }
  }
  return {
    userTasksFile,
    systemTasksFile,
    stateFile,
    runsFile,
    loadFiles: [userTasksFile],
    watchFiles: [userTasksFile],
  }
}
