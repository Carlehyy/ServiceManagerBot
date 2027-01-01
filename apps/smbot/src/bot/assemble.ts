/**
 * 装配点：把配置、agent、模板、发送层与剩余业务服务组装成一个 Bot。
 * index.ts 与端到端测试共用；测试注入 FakeAgent + OutboxTransport。
 * 定时任务、/监听、/autofix 与旧 FAQ（写入/评审/合并）已整体下线：不再构建、读取或启动
 * 任何对应服务（入站命中一律由编排层固定回复，见 features/retired.ts）。
 */
import path from "node:path"
import { ASSISTANT_NAME, displayAssistantName } from "../branding.js"
import { AgentService, AgentSessionStore, buildAgent, type AgentClient } from "../agent/index.js"
import { GroupContextBuffer } from "../chat/group-context.js"
import { Messenger, type SentNotice, type Transport } from "../chat/sender.js"
import type { Downloader } from "../chat/download.js"
import type { PipelineContext } from "../chat/pipeline.js"
import type { ConfigLoader } from "../config/loader.js"
import { effectiveRoleLists } from "../acl/roles.js"
import type { AccessPolicy } from "../acl/access-policy.js"
import { normalizeGroupId } from "../validators.js"
import { dataMode, recordsDir, runtimeDataPath, type DataMode } from "../paths.js"
import { SessionIdleTracker } from "../session/idle.js"
import { SessionRouter } from "../session/router.js"
import { JsonTemplates, PromptStore } from "../templates/store.js"
import type { CoreHandlerDeps } from "../features/intent/index.js"
import { LogAnalysisService } from "../features/log-analysis.js"
import { TeamworkService } from "../features/teamwork.js"
import { MrReviewService } from "../features/mr-review/service.js"
import { ReadOnlyCodeHub, type CodeHubPort } from "../features/mr-review/codehub.js"
import { resolveBehavior } from "../features/mr-review/behavior.js"
import { MrProgressService } from "../features/mr-review/digest.js"
import { MrResumeService } from "../features/mr-review/resume.js"
import { BizIntegrity, recordPaths, type RecordPaths } from "../features/records.js"
import { initTrajectory, type TrajectoryRecorder } from "../features/trajectory.js"
import { ModuleScanner } from "../features/modules.js"
import { Orchestrator } from "./orchestrator.js"

export interface AssembleOptions {
  baseDir: string
  loader: ConfigLoader
  transport: Transport
  /** 为兼容既有测试调用签名保留。ACP 使用标准输入输出，不依赖回调端口。 */
  callbackPort: number
  env?: NodeJS.ProcessEnv
  agent?: AgentClient
  codehub?: CodeHubPort
  now?: () => number
  dataMode?: DataMode
  /** 模板根（默认仓库根），其下 templates/ 与 prompts/。 */
  templateRoot?: string
  chunkGapMs?: number
  batchDebounceMs?: number
  downloadFile?: Downloader
  /** 仅供注入假 Agent 的历史回归；运行入口不从环境或配置读取此选项。 */
  legacyTestMode?: true
}

export interface Bot {
  deps: CoreHandlerDeps
  orchestrator: Orchestrator
  messenger: Messenger
  mr: MrReviewService
  progress: MrProgressService
  resume: MrResumeService
  integrity: BizIntegrity
  scanner: ModuleScanner | null
  records: RecordPaths
  /** 会话执行轨迹记录器（records/trajectory.jsonl）。 */
  recorder: TrajectoryRecorder
  mode: DataMode
  close(): void
}

export function assembleBot(o: AssembleOptions): Bot {
  const env = o.env ?? process.env
  const mode = o.dataMode ?? dataMode(env)
  // 严格轨 accessor 恒定义：Agent 工厂始终按严格合同装配（策略缺失时 fail-closed）。
  // legacyTestMode 只影响编排测试轨（消息编排按 legacy 分支、不注入策略给发送层），不影响工厂。
  const strictPolicy: () => AccessPolicy | null = () => o.loader.accessPolicy()
  const accessPolicy = o.legacyTestMode && o.agent && o.transport.name === "outbox" ? undefined : strictPolicy
  const scannerSrc = String(o.loader.get("source_repo", "") || "")
  // 模块扫描间隔：共享 schema 单数键 module_scan_interval_sec 优先，旧复数键回退兼容。
  const scanIntervalSec = Number(o.loader.get("module_scan_interval_sec", o.loader.get("modules_scan_interval_sec", 300))) || 300
  const scanner = scannerSrc ? new ModuleScanner(scannerSrc, scanIntervalSec) : null
  const live = <T = unknown>(key: string, def: T): T => {
    if (key === "modules_desc" && scanner?.desc) return scanner.desc as T
    return o.loader.get<T>(key, def)
  }
  const rt = (k: Parameters<typeof runtimeDataPath>[1]) => runtimeDataPath(o.baseDir, k, mode)
  const recs = recordPaths(recordsDir(o.baseDir, mode, String(live("records_dir", "records") || "records")))
  const store = new AgentSessionStore(rt("state"), o.now, rt("sessions_db"))
  const agentClient = o.agent ?? buildAgent({
    baseDir: o.baseDir, config: o.loader.current, env, store, accessPolicy: strictPolicy,
    acpRegistry: o.loader.acpRegistry, now: o.now, idleSec: () => Number(live("session_idle_sec", 1800)) || 1800,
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
  /** 出站旁路：回合内并入该回合 outbound，回合外（HTTP 推送）单列 push 行。 */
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
    onGroupReply: accessPolicy ? undefined : (gid, text) => groupCtx.append(gid, String(live("self_sender", "") || "bot"), displayAssistantName(live("bot_display_name", "")), text),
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
    // 话题槽上限读配置（session_topic_max，热重载后按新值生效），运行时与配置保持一致。
    router: new SessionRouter(store, () => Number(live("session_topic_max", 5)), () => live("session_topic_enabled", true)),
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
  const codehub = o.codehub ?? new ReadOnlyCodeHub()
  const mr = new MrReviewService(deps, codehub)
  const progress = new MrProgressService(deps, mr, codehub, recs.chat)
  const resume = new MrResumeService(deps, mr, recs.chat)
  // 旧业务文件（FAQ/任务表/监听规则）已随对应功能一并退役；完整性哨兵保留接口，
  // 当前没有需要盯防的 bot 自管业务文件，列表为空（check/refresh 均为无害空操作）。
  const integrity = new BizIntegrity([])
  integrity.refresh()
  const pipeline = (): PipelineContext => {
    const policy = accessPolicy?.()
    const legacy = accessPolicy ? undefined : effectiveRoleLists(o.loader.current)
    return {
      ...(accessPolicy ? { accessPolicy: policy ?? null } : {}),
      botDisplayName: String(live("bot_display_name", ASSISTANT_NAME)),
      mentionNames: live<string[]>("bot_mention_names", []) ?? [],
      selfSender: String(live("self_sender", "") || ""),
      publicSenderMaxRounds: Number(live("public_sender_max_rounds", 5)) || 5,
      // 严格轨群聊/私聊统一按工号名单（access_policy）管控：旧群白/黑名单与群内成员名单
      // 只在 legacy 测试轨（accessPolicy 未注入）注入，真实装配不再读取这些键。
      acl: legacy ? {
        adminAcct: String(live("admin_acct", "") || ""),
        dmWhitelist: live("dm_whitelist", []),
        dmBlacklist: live("dm_blacklist", []),
        groupWhitelist: live("group_whitelist", []),
        groupBlacklist: live("group_blacklist", []),
        groupIdsLegacy: live("group_ids", []),
        memberWhitelistMap: live("group_member_whitelist", {}),
        memberBlacklistMap: live("group_member_blacklist", {}),
        admins: [...legacy.admins],
        teamMembers: [...legacy.teamMembers],
      } : {},
    }
  }
  const orchestrator = new Orchestrator({
    core: deps,
    pipeline,
    groupCtx,
    idle: new SessionIdleTracker(store),
    logs: new LogAnalysisService(deps),
    teamwork: new TeamworkService(deps),
    mr,
    records: recs,
    integrity,
    progress,
    resume,
    downloadFile: o.downloadFile ?? (async () => ""),
    batchDebounceMs: o.batchDebounceMs,
  })
  return {
    deps, orchestrator, messenger, mr, progress, resume, integrity, scanner, records: recs, recorder, mode,
    close: () => {
      scanner?.stop()
      recorder.close()
      try { agentClient.close() } finally { store.close() }
    },
  }
}
