import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ConfigError } from "./errors.js"

export const DATA_DIR_NAME = "data"
export const GATEWAY_DIR_NAME = "gateway"
export const LOGS_DIR_NAME = "logs"
export const CONFIG_DIR_NAME = "eabot_config"

export const DATA_FILE_DEFAULTS = {
  faq: "data/FAQ.md",
  faq_pending: "data/FAQ_pending.md",
  faq_review: "data/FAQ_review.json",
  faq_mr_review: "data/FAQ_MR_REVIEW.md",
  watchers: "data/watchers.json",
  tasks_system: "data/tasks.json",
  tasks_user: "data/tasks_user.json",
  scheduler_state: "data/scheduler_state.json",
  state: "data/state.json",
  duty: "data/duty.json",
} as const

/** 仓库根目录：含 eabot_config / earobot.py / 本 TypeScript 工程。 */
export function projectRoot(fromDir?: string): string {
  const start = fromDir ?? path.dirname(fileURLToPath(import.meta.url))
  let cur = path.resolve(start)
  for (let i = 0; i < 8; i++) {
    if (
      existsSync(path.join(cur, "eabot_config")) ||
      existsSync(path.join(cur, "earobot.py")) ||
      existsSync(path.join(cur, "package.json")) && existsSync(path.join(cur, "apps", "smbot"))
    ) {
      return cur
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return path.resolve(start, "..", "..", "..", "..")
}

export function dataFilePath(baseDir: string, configured: string): string {
  return path.isAbsolute(configured) ? configured : path.join(baseDir, configured)
}

export function resolvePath(
  configured: string,
  opts: { kind: string; required?: boolean; baseDir?: string },
): string {
  const required = opts.required !== false
  const configuredTrim = (configured || "").trim()
  if (configuredTrim) {
    const p = path.isAbsolute(configuredTrim) || !opts.baseDir
      ? configuredTrim
      : path.join(opts.baseDir, configuredTrim)
    if (existsSync(p)) return p
    if (required) {
      throw new ConfigError(`必需路径不存在: ${opts.kind}=${configuredTrim}（解析后 ${p}）`)
    }
    return p
  }
  if (required) {
    throw new ConfigError(`必需路径 ${opts.kind} 未配置`)
  }
  return ""
}

export function assertInside(root: string, target: string): void {
  const rootR = path.resolve(root)
  const targetR = path.resolve(target)
  const rel = path.relative(rootR, targetR)
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`路径越界: ${target}`)
  }
}

/** 运行期可写数据（监听/用户定时/调度状态/会话状态）：开发期隔离到 data/smbot-dev/，切换后用 shared 与 Python 同文件。 */
export type DataMode = "isolated" | "shared"

export const RUNTIME_FILES = {
  profileAvatars: "profile-avatars",
  personalPlugins: "personal-plugins",
  operations: "operations",
  userPortrait: "user-portrait",
  personalAssistant: "personal-assistant",
  channels: "channels",
  operations_history: "smbot_operations_history.db",
  modelConfig: "model-config",
  watchers: "watchers.json",
  tasks_user: "tasks_user.json",
  scheduler_state: "smbot_scheduler_state.json",
  /** 定时任务执行记录（jsonl，每次执行追加一行）。 */
  scheduler_runs: "scheduler_runs.jsonl",
  state: "smbot_state.json",
  sessions_db: "smbot_sessions.db",
  digital_employee: "smbot_digital_employee.db",
  smart_routing: "smbot_smart_routing.db",
  projects: "smbot_projects.db",
  teamChat: "smbot_team_chat.db",
  notes: "smbot_notes.db",
  shared_apps: "smbot_shared_apps.db",
  outbox: "smbot-outbox.jsonl",
  group_buffers: "group_buffers.json",
  faq: "FAQ.md",
  faq_pending: "FAQ_pending.md",
  faq_review: "FAQ_review.json",
  records_dir: "records",
  /** 意见反馈记录；图片不落在这个文件里，而在 feedbackImagesDir 下按反馈 ID 分目录存放。 */
  feedback: "smbot_feedback.json",
  team: "smbot_team.json",
  /** 优秀实践帖子与媒体元数据（SQLite）；媒体文件另存在 communityMediaDir 下。 */
  community: "smbot_community.db",
  topics: "smbot_topics.db",
  knowledge: "smbot_knowledge.json",
} as const

export function dataMode(env: NodeJS.ProcessEnv = process.env): DataMode {
  return env.SMBOT_DATA_MODE === "shared" ? "shared" : "isolated"
}

/** 运行期数据的根目录：shared 用 data/，isolated 用 data/smbot-dev/。 */
function runtimeDataDir(baseDir: string, mode: DataMode): string {
  return path.join(baseDir, mode === "shared" ? DATA_DIR_NAME : path.join(DATA_DIR_NAME, "smbot-dev"))
}

export function runtimeDataPath(baseDir: string, key: keyof typeof RUNTIME_FILES, mode: DataMode): string {
  return path.join(runtimeDataDir(baseDir, mode), RUNTIME_FILES[key])
}

/** 意见反馈图片目录：data/feedback-images/（shared）或 data/smbot-dev/feedback-images/（isolated）；每条反馈一个子目录。 */
export function feedbackImagesDir(baseDir: string, mode: DataMode): string {
  return path.join(runtimeDataDir(baseDir, mode), "feedback-images")
}

/** 优秀实践媒体目录：data/community-media/（shared）或 data/smbot-dev/community-media/（isolated）；文件按媒体 ID 前两位分子目录。 */
export function communityMediaDir(baseDir: string, mode: DataMode): string {
  return path.join(runtimeDataDir(baseDir, mode), "community-media")
}

/** 问答/消息流水：开发期隔离到 data/smbot-dev/records/，切换后用配置的 records_dir（默认 records/）。 */
export function recordsDir(baseDir: string, mode: DataMode, configured = "records"): string {
  return mode === "shared" ? path.join(baseDir, configured) : path.join(baseDir, DATA_DIR_NAME, "smbot-dev", "records")
}

/** FAQ 等业务文件：隔离模式只读写 data/smbot-dev/ 下的副本，绝不覆盖现网 data/FAQ.md。 */
export function isolatedOrShared(baseDir: string, relPath: string, mode: DataMode): string {
  if (mode === "shared") return path.isAbsolute(relPath) ? relPath : path.join(baseDir, relPath)
  return path.join(baseDir, DATA_DIR_NAME, "smbot-dev", path.basename(relPath))
}
