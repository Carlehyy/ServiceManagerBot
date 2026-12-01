/**
 * 装配点：把配置、agent、模板、发送层与全部业务服务组装成一个 Bot。
 * index.ts 与端到端测试共用；测试注入 FakeAgent + OutboxTransport。
 */
import { existsSync } from "node:fs"
import path from "node:path"
import { AgentService, AgentSessionStore, buildAgent, type AgentClient, type SdkRuntime } from "../agent/index.js"
import { GroupContextBuffer } from "../chat/group-context.js"
import { Messenger, type SentNotice, type Transport } from "../chat/sender.js"
import type { Downloader } from "../chat/download.js"
import type { PipelineContext } from "../chat/pipeline.js"
import type { ConfigLoader } from "../config/loader.js"
import { effectiveRoleLists } from "../acl/roles.js"
import { normalizeGroupId } from "../validators.js"
import { DATA_FILE_DEFAULTS, assertInside, dataFilePath, dataMode, recordsDir, runtimeDataPath, type DataMode } from "../paths.js"
import { log } from "../logger.js"
import { SessionIdleTracker } from "../session/idle.js"
import { SessionRouter } from "../session/router.js"
import { JsonTemplates, PromptStore } from "../templates/store.js"
import type { CoreHandlerDeps } from "../features/intent/index.js"
import { WatcherService, WatcherStore } from "../features/watcher.js"
import { ScheduleService, UserTaskStore, makeAgentAction } from "../features/schedule-user.js"
import { TaskRunner } from "../features/scheduler.js"
import { schedulerPaths } from "../features/scheduler-paths.js"
import { LogAnalysisService } from "../features/log-analysis.js"
import { TeamworkService } from "../features/teamwork.js"
import { AutofixService, type Spawner } from "../features/autofix.js"
import { MrReviewService } from "../features/mr-review/service.js"
import { ReadOnlyCodeHub, type CodeHubPort } from "../features/mr-review/codehub.js"
import { resolveBehavior } from "../features/mr-review/behavior.js"
import { MrProgressService } from "../features/mr-review/digest.js"
import { MrResumeService } from "../features/mr-review/resume.js"
import { FaqService, faqPathsFor } from "../features/faq.js"
import { BizIntegrity, recordPaths, type RecordPaths } from "../features/records.js"
import { initTrajectory, type TrajectoryRecorder } from "../features/trajectory.js"
import { setPiSessionObserver } from "../agent/pi/observer.js"
import { ModuleScanner } from "../features/modules.js"
import { Orchestrator } from "./orchestrator.js"

export interface AssembleOptions {
  baseDir: string
  loader: ConfigLoader
  transport: Transport
  callbackPort: number
  env?: NodeJS.ProcessEnv
  agent?: AgentClient
  codehub?: CodeHubPort
  spawner?: Spawner
  now?: () => number
  dataMode?: DataMode
  /** 模板根（默认仓库根），其下 templates/ 与 prompts/。 */
  templateRoot?: string
  chunkGapMs?: number
  batchDebounceMs?: number
  downloadFile?: Downloader
  sdkRuntime?: SdkRuntime
  /** 仅供注入假 Agent 的历史回归；运行入口不从环境或配置读取此选项。 */
  legacyTestMode?: true
}

export interface Bot {
  deps: CoreHandlerDeps
  orchestrator: Orchestrator
  messenger: Messenger
  watcher: WatcherService
  schedule: ScheduleService
  mr: MrReviewService
  faq: FaqService
  progress: MrProgressService
  resume: MrResumeService
  integrity: BizIntegrity
  scanner: ModuleScanner | null
  records: RecordPaths
  /** 会话执行轨迹记录器（records/trajectory.jsonl）。 */
  recorder: TrajectoryRecorder
  mode: DataMode
  /** 仅 SMBOT_SCHEDULER=1 时调用；共享模式加载系统 tasks.json + 用户任务表，隔离模式只加载用户任务表。 */
  makeScheduler(): TaskRunner
  close(): void
}

export function assembleBot(o: AssembleOptions): Bot {
  const env = o.env ?? process.env
  const mode = o.dataMode ?? dataMode(env)
  const accessPolicy = o.legacyTestMode && o.agent && o.transport.name === "outbox" ? undefined : () => o.loader.accessPolicy()
  const scannerSrc = String(o.loader.get("source_repo", "") || "")
  const scanner = scannerSrc ? new ModuleScanner(scannerSrc, Number(o.loader.get("modules_scan_interval_sec", 300)) || 300) : null
  const faq = new FaqService(faqPathsFor(o.baseDir, mode), {
    adminAcct: () => String(o.loader.get("admin_acct", "") || ""),
  })
  const live = <T = unknown>(key: string, def: T): T => {
    if (key === "modules_desc" && scanner?.desc) return scanner.desc as T
    if (key === "faq_path") {
      const p = existsSync(faq.paths.faq) ? faq.paths.faq : (faq.paths.productionFaq ?? faq.paths.faq)
      return p as T
    }
    return o.loader.get<T>(key, def)
  }
  const rt = (k: Parameters<typeof runtimeDataPath>[1]) => runtimeDataPath(o.baseDir, k, mode)
  const rawDataFiles = o.loader.get<unknown>("data_files", {})
  const dataFiles: Record<string, unknown> =
    rawDataFiles && typeof rawDataFiles === "object" && !Array.isArray(rawDataFiles) ? (rawDataFiles as Record<string, unknown>) : {}
  // 系统任务表路径同样要过运行基目录边界（配置可能被改成 ../ 或绝对路径）：
  // 越界时拒绝加载该文件并回退默认路径，调度器照常启动，且绝不读写基目录外的文件。
  // 配置值还可能被写成数字/对象/布尔（手工改坏），非字符串一律忽略并回退默认，避免启动阶段抛 TypeError。
  const rawSystemRel = dataFiles.tasks_system
  let systemTasksRel: string = DATA_FILE_DEFAULTS.tasks_system
  if (typeof rawSystemRel === "string" && rawSystemRel.trim()) {
    systemTasksRel = rawSystemRel
  } else if (rawSystemRel !== undefined && rawSystemRel !== "") {
    const kind = rawSystemRel === null ? "null" : Array.isArray(rawSystemRel) ? "数组" : typeof rawSystemRel
    log("装配", `data_files.tasks_system 不是字符串（${kind}），已忽略并回退默认 ${DATA_FILE_DEFAULTS.tasks_system}`)
  }
  let systemTasksFile = dataFilePath(o.baseDir, systemTasksRel)
  try {
    assertInside(o.baseDir, systemTasksFile)
  } catch {
    log("装配", `data_files.tasks_system 解析到运行基目录之外: ${systemTasksRel}，拒绝加载并回退默认 ${DATA_FILE_DEFAULTS.tasks_system}`)
    systemTasksFile = dataFilePath(o.baseDir, DATA_FILE_DEFAULTS.tasks_system)
  }
  const sp = schedulerPaths(o.baseDir, mode, systemTasksFile)
  const recs = recordPaths(recordsDir(o.baseDir, mode, String(live("records_dir", "records") || "records")))
  const store = new AgentSessionStore(rt("state"), o.now, rt("sessions_db"))
  const agentClient = o.agent ?? buildAgent({
    baseDir: o.baseDir, config: o.loader.current, env, store, callbackPort: o.callbackPort, sdkRuntime: o.sdkRuntime, accessPolicy,
    // Pi 只额外放开 FAQ 单文件只读：就是答疑提示词里给的那个路径（隔离模式可能回退到现网 FAQ，两者都只读）。
    readOnlyFiles: [faq.paths.faq, faq.paths.productionFaq].filter((x): x is string => Boolean(x)),
  })
  const root = o.templateRoot ?? o.baseDir
  const groupCtx = new GroupContextBuffer({
    baseDir: o.baseDir,
    file: mode === "isolated" ? rt("group_buffers") : undefined,
    maxMessages: Number(live("group_context_max_messages", 50)),
    ttlSec: Number(live("group_context_ttl_sec", 4 * 3600)),
  })
  // 会话执行轨迹：与 chat/questions 同目录的 trajectory.jsonl（一回合一行）。
  // 写失败绝不阻塞业务（记录器内部吞异常），SMBOT_TRAJECTORY=0 可整体关停。
  const recorder = initTrajectory({ recordsDir: recs.dir, baseDir: o.baseDir, dataMode: mode, env, now: o.now })
  setPiSessionObserver((sessionId, event) => recorder.notePiEvent(sessionId, event))
  /** 出站旁路：回合内并入该回合 outbound，回合外（定时/巡检/HTTP 推送）单列 push 行。 */
  const onSent = (n: SentNotice): void => {
    if (recorder.current()) {
      recorder.noteReply(n.text, { chunk: true, sent: n.ok, error: n.ok ? undefined : "send_failed", via: n.via })
      return
    }
    // 纯数字目标是群 id（现网群号 9 位如 490481024）；工号（h00914276 等）走私聊。
    const isGroupTarget = n.isPrivate === false || (n.isPrivate === undefined && Boolean(normalizeGroupId(n.target)))
    const groupId = isGroupTarget ? n.target : undefined
    recorder.recordPush({
      convKey: isGroupTarget ? `group_${n.target}` : `dm_${n.target}`,
      person: groupId ? "" : n.target,
      groupId,
      text: n.text,
      sent: n.ok,
      error: n.ok ? undefined : "send_failed",
      source: "outbound",
    })
  }
  const messenger = new Messenger(o.transport, {
    chunkChars: Number(live("send_chunk_chars", 1200)) || 1200,
    chunkGapMs: o.chunkGapMs,
    onGroupReply: accessPolicy ? undefined : (gid, text) => groupCtx.append(gid, String(live("self_sender", "") || "bot"), String(live("bot_display_name", "服务经理Bot")), text),
    onSent,
    accessPolicy,
  })
  const deps: CoreHandlerDeps = {
    baseDir: o.baseDir,
    live,
    prompts: new PromptStore(path.join(root, "prompts")),
    templates: new JsonTemplates(path.join(root, "templates")),
    agent: new AgentService(agentClient, Number(live("answer_timeout_sec", 600)) || 600),
    store,
    router: new SessionRouter(store),
    messenger,
    sendMsgPath: path.join(o.baseDir, "scripts", "smbot_send.py"),
    now: o.now,
    groupBehavior: (gid) => resolveBehavior(live<Record<string, unknown>>("group_behaviors", {}), gid),
    reloadConfig: () => {
      try {
        return o.loader.checkReload() ? "changed" : "same"
      } catch (e) {
        return { error: String(e) }
      }
    },
    configSnapshot: () => ({ ...o.loader.current }),
  }
  faq.bind({ prompts: deps.prompts, agent: deps.agent, messenger, adminAcct: () => String(live("admin_acct", "") || "") })
  const watcher = new WatcherService(deps, new WatcherStore(rt("watchers")))
  const schedule = new ScheduleService(deps, new UserTaskStore(sp.userTasksFile), sp.stateFile)
  const codehub = o.codehub ?? new ReadOnlyCodeHub()
  const mr = new MrReviewService(deps, codehub)
  const progress = new MrProgressService(deps, mr, codehub, recs.chat)
  const resume = new MrResumeService(deps, mr, recs.chat)
  const integrity = new BizIntegrity([rt("watchers"), sp.userTasksFile, faq.paths.faq, faq.paths.pending, faq.paths.review])
  integrity.refresh()
  const pipeline = (): PipelineContext => {
    const policy = accessPolicy?.()
    const legacy = accessPolicy ? undefined : effectiveRoleLists(o.loader.current)
    return {
      ...(accessPolicy ? { accessPolicy: policy ?? null } : {}),
      botDisplayName: String(live("bot_display_name", "服务经理Bot")),
      mentionNames: live<string[]>("bot_mention_names", []) ?? [],
      selfSender: String(live("self_sender", "") || ""),
      publicSenderMaxRounds: Number(live("public_sender_max_rounds", 5)) || 5,
      acl: {
        groupWhitelist: live("group_whitelist", []),
        groupBlacklist: live("group_blacklist", []),
        groupIdsLegacy: live("group_ids", []),
        memberWhitelistMap: live("group_member_whitelist", {}),
        memberBlacklistMap: live("group_member_blacklist", {}),
        ...(legacy ? {
          adminAcct: String(live("admin_acct", "") || ""),
          dmWhitelist: live("dm_whitelist", []),
          dmBlacklist: live("dm_blacklist", []),
          admins: [...legacy.admins],
          teamMembers: [...legacy.teamMembers],
        } : {}),
      },
    }
  }
  const orchestrator = new Orchestrator({
    core: deps,
    pipeline,
    groupCtx,
    idle: new SessionIdleTracker(store),
    watcher,
    schedule,
    logs: new LogAnalysisService(deps),
    teamwork: new TeamworkService(deps),
    autofix: new AutofixService(deps, o.spawner),
    mr,
    faq,
    records: recs,
    integrity,
    progress,
    resume,
    downloadFile: o.downloadFile ?? (async () => ""),
    batchDebounceMs: o.batchDebounceMs,
  })
  return {
    deps, orchestrator, messenger, watcher, schedule, mr, faq, progress, resume, integrity, scanner, records: recs, recorder, mode,
    makeScheduler: () => new TaskRunner({
      taskFiles: sp.loadFiles,
      watchFiles: sp.watchFiles,
      statePath: sp.stateFile,
      runsPath: sp.runsFile,
      accessPolicy,
      actions: {
        agent: makeAgentAction(deps, Number(live("scheduler_agent_timeout_sec", 1200)) || 1200),
        faq_merge: async () => faq.mergePending(),
      },
      messenger,
    }),
    close: () => {
      scanner?.stop()
      setPiSessionObserver(null)
      recorder.close()
      store.close()
      agentClient.close()
    },
  }
}
