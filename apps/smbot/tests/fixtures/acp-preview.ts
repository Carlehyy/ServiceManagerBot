/**
 * ACP-only 候选的隔离浏览器验收预览（手动运行的局部夹具，不是 vitest 用例）。
 *
 * 启动（仓库根目录）：
 *   npx tsx apps/smbot/tests/fixtures/acp-preview.ts
 * 停止：运行终端按 Ctrl+C（先关三个 HTTP 监听，再 bot.close() 结束假 Agent 子进程）；
 * 数字员工预览模式还可用独立停止文件优雅退出并清理本次临时目录（见下）。
 *
 * 隔离保证（对齐 AGENTS.md「独立工作树、运行目录和合成数据自测」）：
 * - 每次从空的 os.tmpdir()/smbot-acp-preview-* 播种合成数据，不复制真实配置。默认退出不自动删除目录；
 *   数字员工预览模式在优雅退出后删除本次目录（ACP_PREVIEW_KEEP_DATA=1 可保留）。
 * - 不读写仓库 eabot_config 与现网 data/，不占用 3111/4080/4081/4082（固定端口属现网，动态分配天然避开，
 *   固定值也会被拒绝）；host 一律 127.0.0.1。
 * - 不创建 GatewayClient（不连真实网关）；管理面 hostDiagnostics=false（不做本机端口探测与 PM2 操作）；
 *   回调入口传 { disabled: true }（/send、/review 一律 410）。
 * - Agent 后端走真实装配（assembleBot 不注入 Agent、不用 legacyTestMode）：AcpAgentRouter 按助手工作区
 *   （acp-workspace.json：一台合成 Windows Daemon 主机、两个归属管理员账号的托管助手）路由，连接来源由夹具
 *   替换为基于本仓库 tests/fixtures/fake-acp.mjs 的 preview_models 场景（不联网、不连接 Daemon、除日志文件外
 *   不写任何文件）。
 * - 共享角色只能绑定管理员名下的助手：注册表的归属判定与 http/server.ts 一样接到本夹具的合成账号库。
 *   默认不启动 Daemon 接入（电脑一律按离线）；开启 ACP_PREVIEW_DAEMON 时只在本机回环端口上监听，
 *   由测试用的假 Daemon 连接，环境检测与安装仍走内存假通道，不接触任何真实主机。
 * - 目录浏览（POST /api/admin/acp/directories）的接线方式由 ACP_PREVIEW_DIRECTORIES 决定：
 *     tree（未开 ACP_PREVIEW_DAEMON 时的缺省）  内存合成目录树：盘符 C:/D:、多级目录、空目录、无权限目录、
 *                                              已被删除的目录，以及一个有 250 个子目录的分页目录；
 *     upgrade（ACP_PREVIEW_DAEMON=1 时的缺省）  演示旧版 Daemon：一律 409 daemon_upgrade_required；
 *     rpc（须同时 ACP_PREVIEW_DAEMON=1）         不注入合成实现，由连上来的 Daemon 实际列目录。
 *   预览不主动启动任何 Daemon 连接，合成电脑缺省是离线的：界面上的「浏览」按钮只在电脑在线时可用，
 *   要在界面里验收目录浏览，用 rpc 方式并让一个隔离的真实 Daemon 配对连上来。
 *
 * 固定合成凭证（仅存在于临时目录的 AuthService 种子账号）：
 *   用户名 admin / 密码 acp-preview-pass
 *   成员账号（ACP_PREVIEW_DAEMON=1 / ACP_PREVIEW_DIGITAL_EMPLOYEE=1 / ACP_PREVIEW_COMMUNITY=1 / ACP_PREVIEW_SHARED_APPS=1）：h00920100 / acp-preview-member
 *   第二个成员账号 h00920101：数字员工预览（ACP_PREVIEW_DIGITAL_EMPLOYEE=1）与轻量应用预览（ACP_PREVIEW_SHARED_APPS=1）为 acp-preview-member2；
 *   优秀实践预览（ACP_PREVIEW_COMMUNITY=1）单独开启时为 acp-preview-reader（只能读到已发布的帖子）。多种预览同时开启时是
 *   同一个账号，口令按数字员工/轻量应用预览的种，启动提示里照实打印。
 * Bearer 管理令牌仅在临时目录随机生成，不读真实环境，也不打印。
 *
 * 启动时准备历史 Pi 合成记录，并经真实入站链路发送一条合成 ACP 私聊，由本机假 Agent 回答。
 * reviewer 角色绑定 preview_agent；member 角色未绑定；preview_admin 预留用于验证管理员分配。
 * 两个助手都挂在合成主机 preview_host 上、归属管理员账号（id 1），因此都可用于共享角色。
 *
 * 前端静态目录：优先 ACP_PREVIEW_WEB_DIR，其次 <仓库根>/dist/web。须先 npm run build。
 * ACP_PREVIEW_POLICY_READ_FAILURES=2 可让首次策略读取及自动重试各失败一次，再由 GUI 手动重试恢复。
 * ACP_PREVIEW_UI_PORT / ACP_PREVIEW_ADMIN_PORT / ACP_PREVIEW_CALLBACK_PORT 可指定固定回环端口。
 *
 * 数字员工预览（ACP_PREVIEW_DIGITAL_EMPLOYEE=1）：用于浏览器验收 /digital-employee 的全链路。
 *   - 普通成员账号名下种入三个助手（合成主机 preview_member_host，都归属该成员）：预览成员助手一（启用）、
 *     预览成员助手二（启用且共享给全队）、预览成员助手三（已停用，只读）。它们的 Agent 进程改用
 *     fake-acp.mjs 的 digital_employee 场景（其余助手仍是 preview_models）。合成电脑按在线显示；
 *     会话上下文 15 秒空闲即回收，用「记住 <内容>」→ 等待 →「考记忆」可以验收断档续聊。
 *   - 普通回复带「助手 / 会话 / 输入」，据此核对某个会话收到的回答对应哪次输入、哪个会话；输入含
 *     「长回复」得到约两万字正文（验证长消息渲染），含「慢回复」得到约 16 秒的流式正文（验证「停止」），
 *     含「提问」（或「多问题 / 表单」）得到一个 6 字段的表单：建议文字与负整数必填、其余可选，
 *     提交后助手按字段回显答案；表单不提交就停止或到时，本轮按中断/超时收尾。
 *   - 优雅退出：创建停止文件（默认 <基目录>/STOP，可用 ACP_PREVIEW_STOP_FILE 指定绝对路径）后，夹具每 0.5 秒
 *     轮询一次，发现即走与 Ctrl+C 相同的关闭链；关闭完成后删除本次临时目录（含合成数据库与日志）。
 *     ACP_PREVIEW_KEEP_DATA=1 保留临时目录，便于排查。
 *   - 端口默认动态分配，仍可用上面三个环境变量固定；host 一律 127.0.0.1。
 *   未开启该开关时夹具的行为与之前完全一致。
 *
 * 可选 Daemon 通道（验证「添加电脑 / 电脑状态 / 升级」几组界面行为时开启）：
 *   ACP_PREVIEW_DAEMON=1                在独立空闲回环端口上启动真实接入监听（TLS，注入 fixtures/tls 的测试证书），
 *                                       并种一个成员角色的合成账号；
 *   ACP_PREVIEW_DAEMON_RELEASE_VERSION 平台安装包版本（缺省 0.2.0；假 Daemon 缺省上报 0.1.0，因此页面有升级入口）。
 *   ACP_PREVIEW_REAL_ENVIRONMENTS=1    环境检测不注入合成实现，落到真实 Daemon 通道（须同时 ACP_PREVIEW_DAEMON=1）。
 *                                       合成实现里 ZCode 与 CodeAgent 没有可安装的包、永远停在「未检测到」，
 *                                       要验收已检测到的环境（含「查看配置」）必须走真实通道。
 * 成员账号的工号/密码固定并打印在预览日志里：管理员角色访问平台页面会回 /admin/users（既有设计），
 * 所以「我的电脑」等页面必须用成员账号打开。未开启 ACP_PREVIEW_DAEMON 时行为与之前完全一致
 * （Daemon 功能落到 disabledDaemon：enabled=false、pairingEnabled=false、release=null）。
 *
 * 优秀实践预览（ACP_PREVIEW_COMMUNITY=1）：用于浏览器验收 /community 的「优秀实践」。
 *   - 在成员账号之外再种一个普通成员（h00920101），走「一个人写帖子并发布，另一个人读到」的旅程；
 *     管理员访问平台页面会回 /admin/users，所以必须用这两个成员账号打开。
 *   - 帖子与上传的媒体写在本次临时目录的 isolated 运行目录里，退出时随目录清理；不连接任何真实电脑。
 *   - 没有预置帖子：从「写帖子」开始走一遍即可。
 *
 * 员工目录（消息路由页的姓名 / 部门）：消息推送服务接到本地桩 tests/w3-directory-stub.ts（合成人员，绝不触网）。
 * 默认不写目录 Cookie：首屏演示「目录不可用 → 只显示工号」的回落；在基目录执行以下任一操作后点「重试」或走登录即恢复：
 *   - 写 eabot_config/smbot_w3_cookie.txt，内容为桩 Cookie（stub_session=good）；
 *   - 点「登录员工目录」后创建基目录下的 login-approved 文件（模拟在 SSO 页面完成登录）。
 * 目录登录的长轮询由本地假实现接管，登录页地址只是占位，不会请求真实 SSO。
 * ACP_PREVIEW_DIRECTORY_READY=1 可在启动时就写好 Cookie（跳过不可用演示）。
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { X509Certificate, randomBytes, randomUUID } from "node:crypto"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { AcpRegistry } from "../../src/agent/acp/registry.js"
import { acpPresetIds, planSession } from "../../src/agent/acp/launch.js"
import { publicKeyFingerprint, type DaemonTlsMaterial } from "../../src/agent/acp/daemon-tls.js"
import { ACP_WORKSPACE_FILE, WORKSPACE_VERSION, parseWorkspace, serializeWorkspace } from "../../src/agent/acp/workspace.js"
import { createAcpEnvironments, type AcpEnvironments } from "../../src/agent/acp/environments.js"
import { ACP_DIRECTORY_ERROR, directoryError, type AcpDirectories, type DirectoryPage } from "../../src/agent/acp/directories.js"
import { DAEMON_LIST_DIRS_PAGE } from "../../src/agent/acp/daemon-protocol.js"
import { LocalAcpConnection } from "./local-acp.js"
import { startDaemonHarness, type DaemonHarness } from "./daemon-harness.js"
import { AgentSessionStore } from "../../src/agent/session-store.js"
import { emptyAccessPolicy, validateAccessPolicy, type AccessRole } from "../../src/acl/access-policy.js"
import { AuthService } from "../../src/admin/auth.js"
import { createFeedbackStore } from "../../src/admin/feedback-store.js"
import { loadOrCreateToken } from "../../src/admin/token.js"
import { assembleBot } from "../../src/bot/assemble.js"
import type { ParsedInbound } from "../../src/chat/messaging.js"
import { OutboxTransport } from "../../src/chat/sender.js"
import { ConfigLoader } from "../../src/config/loader.js"
import { PRODUCTION_PORTS, type ListenPorts } from "../../src/config/ports.js"
import { startServers } from "../../src/http/server.js"
import { previewNotes } from "./plugin-notes.js"
import { assistantPreviewFetch, seedAssistantModel } from "./assistant-model.js"
import { log } from "../../src/logger.js"
import { MessagePushService } from "../../src/message-push/service.js"
import { W3_COOKIE_FILE, W3EmployeeDirectory } from "../../src/message-push/w3-directory.js"
import { W3DirectoryLogin } from "../../src/message-push/w3-login.js"
import { CONFIG_DIR_NAME, runtimeDataPath } from "../../src/paths.js"
import { SmartRoutingStore } from "../../src/smart-routing/store.js"
import { personalLead } from "../../src/personal-assistant/routing.js"
import { createPilot, pilotFile } from "../../src/personal-assistant/folder-pilot.js"
import { projectService } from "../../src/admin/projects.js"
import { createSmartRoutingRuntime } from "../../src/smart-routing/runtime.js"
import { STUB_COOKIE, W3DirectoryStub } from "../w3-directory-stub.js"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, "../../../..")
const FAKE_ACP = path.join(HERE, "fake-acp.mjs")
const PREVIEW_PREFIX = "smbot-acp-preview-"

/** 固定合成值：登录账号、两条会话的工号、登记的假 Agent。 */
const LOGIN_USER = "admin"
const LOGIN_PASSWORD = "acp-preview-pass"
const HIST_PERSON = "h00920001" // 历史 Pi 会话的主人（member 角色，未绑定 ACP）
const ACP_PERSON = "h00920002" // 新 ACP 会话的主人（reviewer 角色，绑定 preview_agent）
const BLOCKED_PERSON = "h00920003" // 黑名单里的合成人员（员工目录里查不到，用来验证只显示工号）
const AGENT_ID = "preview_agent"
const HOST_ID = "preview_host"
/** 环境检测失败演示用的合成电脑 ID（不在工作区里，只用于触发固定错误码）。 */
const OFFLINE_HOST_ID = "preview_offline_host"
/** AuthService 首次启动种入的管理员账号 id；主机与助手都归属它，才能被共享角色绑定。 */
const ADMIN_OWNER_ID = 1
const HIST_SLOT = `pi:chat|dm_${HIST_PERSON}|public|main`
const HIST_PI_SESSION = "pi-sess-preview-0001"
const HIST_AT = "2026-11-20 09:30:00"
const NO_PUSH = { scope: "reply_only" as const, recipients: [] as string[], immediate: false }

/** 可选 Daemon 通道的合成数据：安装包版本、成员账号。 */
const DAEMON_MODE = process.env.ACP_PREVIEW_DAEMON === "1"
const DAEMON_RELEASE_VERSION = process.env.ACP_PREVIEW_DAEMON_RELEASE_VERSION?.trim() || "0.2.0"
/** 假 Daemon 上报的旧版本：与安装包版本不同，页面才会显示升级入口。 */
const DAEMON_FAKE_VERSION = "0.1.0"
/**
 * 目录浏览的接线方式：tree = 内存合成目录树；upgrade = 站在旧版 Daemon 的角度一律回「需升级」；
 * rpc = 不注入合成实现，走真实 Daemon 通道（由连上来的 Daemon 实际列目录，须同时开启 ACP_PREVIEW_DAEMON）。
 */
const DIRECTORIES_MODE = process.env.ACP_PREVIEW_DIRECTORIES?.trim() || (DAEMON_MODE ? "upgrade" : "tree")
/** 环境检测走真实 Daemon 通道（须同时开启 ACP_PREVIEW_DAEMON）；缺省仍是内存合成实现。 */
const REAL_ENVIRONMENTS = process.env.ACP_PREVIEW_REAL_ENVIRONMENTS === "1"
const MEMBER_USER = "h00920100"
const MEMBER_PASSWORD = "acp-preview-member"
/**
 * 第二个普通成员（多种预览共用同一个账号名）：数字员工预览里是「同事共享的助手」的非所有者视角，
 * 优秀实践预览里是帖子的读者，轻量应用预览里是跨成员创建、提交与归属验收的第二名成员。
 * 各预览的显示名与口令不同，所以按开启的模式决定怎么种；同时开启时只种一次。
 */
const MEMBER2_USER = "h00920101"
const MEMBER2_PASSWORD = "acp-preview-member2"
/** 优秀实践预览：第二个普通成员，用来验收「一个人写、另一个人读」。 */
const COMMUNITY_MODE = process.env.ACP_PREVIEW_COMMUNITY === "1"
/** 轻量应用预览：两名普通成员用于跨成员创建、发布、提交与归属验收。 */
const SHARED_APPS_MODE = process.env.ACP_PREVIEW_SHARED_APPS === "1"
const READER_NAME = "预览读者"
const READER_PASSWORD = "acp-preview-reader"

/** 数字员工预览：成员账号名下的合成主机与两个助手（浏览器验收 /digital-employee）。 */
const OPERATIONS_MODE = process.argv.includes("--operations")
const ASSISTANT_MODE = OPERATIONS_MODE || process.argv.includes("--assistant")
const PILOT_MODE = ASSISTANT_MODE && process.argv.includes("--pilot")
const DIGITAL_MODE = ASSISTANT_MODE || process.env.ACP_PREVIEW_DIGITAL_EMPLOYEE === "1"
/** 优雅退出后保留临时目录（默认删除本次预览的合成数据）。 */
const KEEP_PREVIEW_DATA = process.env.ACP_PREVIEW_KEEP_DATA === "1"
const MEMBER_HOST_ID = "preview_member_host"
const MEMBER_AGENT_A = "preview_member_agent_a"
const MEMBER_AGENT_B = "preview_member_agent_b"
const MEMBER_AGENT_C = "preview_member_agent_c"
const DIGITAL_AGENT_IDS: ReadonlySet<string> = new Set([MEMBER_AGENT_A, MEMBER_AGENT_B, MEMBER_AGENT_C])
/** 名册里应当可用（已启用）的成员助手；助手三默认停用，用来验收名册隐藏。 */
const DIGITAL_AGENT_IDS_ENABLED: ReadonlySet<string> = new Set([MEMBER_AGENT_A, MEMBER_AGENT_B])
const DIGITAL_AGENT_NAMES: Readonly<Record<string, string>> = {
  [MEMBER_AGENT_A]: "预览成员助手一",
  [MEMBER_AGENT_B]: "预览成员助手二（已共享）",
  [MEMBER_AGENT_C]: "预览成员助手三（已停用）",
}
/** 数字员工预览里会话上下文的空闲保留时长：15 秒，便于验收「隔一会儿回来接着聊」的断档续聊。 */
const DIGITAL_LEASE_IDLE_MS = 15_000
/** 数字员工预览的假助手最长存活 4 小时：浏览器验收可能持续较久，但仍要有上限。 */
const DIGITAL_FAKE_LIFE_MS = 4 * 60 * 60_000

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** 历史 Pi 会话的合成数据：与写侧 trajectory 落盘形态一致（对齐 admin-sessions-acp 契约测试的行结构）。 */
function seedHistoricalPiTurn(recordsDir: string): void {
  const tsEpoch = Date.parse(HIST_AT.replace(" ", "T"))
  const row = {
    ts: HIST_AT,
    ts_epoch: tsEpoch,
    kind: "turn",
    turnId: `preview-pi-${tsEpoch}`,
    isPrivate: true,
    convKey: `dm_${HIST_PERSON}`,
    chatKey: `dm_${HIST_PERSON}`,
    person: HIST_PERSON,
    sceneKey: `chat|dm_${HIST_PERSON}|public|main`,
    agentSlot: HIST_SLOT,
    agentBackend: "pi",
    agentSessionId: HIST_PI_SESSION,
    inbound: { text: "升级前的合成提问：工单提交后为什么一直停在待处理？", quoted: "", msgId: "preview-msg-pi-0001" },
    outbound: { text: "升级前的合成回答（Pi 后端口径）：已联系值班同事跟进，请稍候。", sent: true, fromKb: false, error: "", replies: [] },
    steps: [
      { at: HIST_AT, kind: "agent_start", sessionId: HIST_PI_SESSION },
      { at: HIST_AT, kind: "tool_start", tool: "read", args: "{}", sessionId: HIST_PI_SESSION },
      { at: HIST_AT, kind: "tool_end", tool: "read", result: "ok", sessionId: HIST_PI_SESSION },
    ],
    outcome: "replied",
    durationMs: 1200,
  }
  appendFileSync(path.join(recordsDir, "trajectory.jsonl"), `${JSON.stringify(row)}\n`, "utf8")
}

/** 全新基目录播种：合成配置（含权限策略）+ 助手工作区 + 历史 Pi 会话映射与轨迹。 */
function seed(baseDir: string): void {
  const configDir = path.join(baseDir, "eabot_config")
  mkdirSync(configDir, { recursive: true })
  const base = emptyAccessPolicy()
  const member: AccessRole = { name: "成员", push: { ...NO_PUSH }, capabilities: { agent: true, behaviorPrompt: "" } }
  const reviewer: AccessRole = {
    name: "预览问答",
    agentId: AGENT_ID,
    push: { ...NO_PUSH },
    capabilities: { agent: true, behaviorPrompt: "" },
  }
  const policy = {
    version: 1 as const,
    people: { [HIST_PERSON]: "member", [ACP_PERSON]: "reviewer" },
    blocked: [BLOCKED_PERSON],
    roles: { guest: base.roles.guest!, admin: base.roles.admin!, member, reviewer },
    adminBindings: { "1": ACP_PERSON },
  }
  const checked = validateAccessPolicy(policy)
  if (!checked.policy) throw new Error(`合成权限策略无效: ${checked.errors.join("；")}`)
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({
    bot_display_name: "服务经理智能团队",
    bot_mention_names: ["服务经理智能团队", "服务经理Bot", "ServiceManagerBot", "服务经理"],
    self_sender: "p_smbot",
    send_chunk_chars: 1200,
    enable_intent_router: false,
    // 现网 config.json 带此键：保留它才能通过通用配置接口核对 MR 进度摘要目标群的编辑入口。
    group_ids: [],
    access_policy: policy,
  }, null, 2), "utf8")

  // 工作区只收预设与位置，不收启动参数：与真实文件走同一份校验和序列化，格式变了这里会先报错。
  const workspace = parseWorkspace({
    version: WORKSPACE_VERSION,
    hosts: [{
      id: HOST_ID, ownerId: ADMIN_OWNER_ID, name: "预览 Windows 电脑", kind: "daemon", os: "windows",
    }],
    profiles: [[AGENT_ID, "预览问答助手"], ["preview_admin", "预览管理员助手"]].map(([id, name]) => ({
      id, ownerId: ADMIN_OWNER_ID, name, preset: "zcode", hostId: HOST_ID, cwd: "C:\\preview",
      ...(id === AGENT_ID ? { shared: true } : {}),
    })),
  })
  mkdirSync(path.join(baseDir, "logs"), { recursive: true })
  writeFileSync(path.join(configDir, ACP_WORKSPACE_FILE), serializeWorkspace(workspace), "utf8")

  const dbFile = runtimeDataPath(baseDir, "sessions_db", "isolated")
  mkdirSync(path.dirname(dbFile), { recursive: true })
  const store = new AgentSessionStore(null, undefined, dbFile)
  try {
    store.set(HIST_SLOT, HIST_PI_SESSION, "chat")
  } finally {
    store.close()
  }
  const recordsDir = runtimeDataPath(baseDir, "records_dir", "isolated")
  mkdirSync(recordsDir, { recursive: true })
  seedHistoricalPiTurn(recordsDir)
}

/**
 * 数字员工预览的助手工作区：在已播种的工作区上追加成员账号名下的合成主机与两个助手。
 * 助手与主机的归属必须一致（workspace 校验），且都归普通成员，管理员角色看不到也管不到它们。
 * 必须等成员账号创建完成（拿到 id）之后再写，注册表在之后才构造。
 */
function seedDigitalEmployeeWorkspace(configDir: string, memberId: number): void {
  const file = path.join(configDir, ACP_WORKSPACE_FILE)
  const current = JSON.parse(readFileSync(file, "utf8")) as { hosts?: unknown[]; profiles?: unknown[]; offlineAgentIds?: unknown[] }
  const workspace = parseWorkspace({
    version: WORKSPACE_VERSION,
    hosts: [
      ...(current.hosts ?? []),
      { id: MEMBER_HOST_ID, ownerId: memberId, name: "预览成员电脑", kind: "daemon", os: "windows" },
    ],
    profiles: [
      ...(current.profiles ?? []),
      ...[MEMBER_AGENT_A, MEMBER_AGENT_B, MEMBER_AGENT_C].map(id => ({
        id, ownerId: memberId, name: DIGITAL_AGENT_NAMES[id], preset: "zcode", hostId: MEMBER_HOST_ID, cwd: `C:\\preview\\${id}`,
        // 助手二开启共享：另一个成员账号能在名册里看到并对话；助手三停用，只读。
        ...(id === MEMBER_AGENT_B ? { shared: true } : {}),
      })),
    ],
    offlineAgentIds: [...(current.offlineAgentIds ?? []), MEMBER_AGENT_C],
  })
  writeFileSync(file, serializeWorkspace(workspace), "utf8")
}

/** 监听 127.0.0.1:0 拿一个空闲端口后立即释放（现网端口已被占用，不会被分配到）。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as net.AddressInfo
      server.close(() => resolve(address.port))
    })
  })
}

async function pickPort(envName: string, taken: Set<number>): Promise<number> {
  const forbidden = new Set([PRODUCTION_PORTS.ws, PRODUCTION_PORTS.callback, PRODUCTION_PORTS.admin, 3111])
  const fixed = Number(process.env[envName] ?? "")
  if (Number.isInteger(fixed) && fixed > 0) {
    if (forbidden.has(fixed)) throw new Error(`${envName}=${fixed} 属于现网端口（3111/4080/4081/4082），拒绝使用`)
    if (taken.has(fixed)) throw new Error(`${envName}=${fixed} 与其它预览端口重复`)
    taken.add(fixed)
    return fixed
  }
  for (let i = 0; i < 10; i++) {
    const port = await freePort()
    if (!forbidden.has(port) && !taken.has(port)) {
      taken.add(port)
      return port
    }
  }
  throw new Error("无法分配空闲回环端口")
}

/** 每次预览独立的内存环境通道：目标是固定的合成电脑 ID，可模拟检测失败与安装成功。 */
function previewEnvironments(): AcpEnvironments {
  const installed = new Set<string>(process.env.ACP_PREVIEW_BACKGROUND === "1" ? ["codex", "deepseek", "zcode"] : [])
  return createAcpEnvironments({
    async inspect(hostId) {
      if (hostId === OFFLINE_HOST_ID) throw new Error("synthetic host unavailable")
      return {
        home: "C:\\preview",
        installed: [...installed],
        ...(process.env.ACP_PREVIEW_BACKGROUND === "1" ? { runtimes: {
          codex: { source: "adapter" as const, desktop: "off" as const },
          zcode: { source: "cli" as const, desktop: "off" as const },
          deepseek: { source: "mixed" as const, desktop: "off" as const },
        } } : {}),
        missing: acpPresetIds().filter(id => !installed.has(id)).map(id => ({ id, code: null })),
      }
    },
    async install(_hostId, preset) { installed.add(preset) },
  })
}

/** 目录浏览用的合成 home 与滚动续页目录的子目录数。 */
const PREVIEW_HOME = "C:\\Users\\demo"
const PREVIEW_MANY = 250

/** 内存目录树（键是规范化路径，值是下一级文件夹名）；绝不读真实文件系统。 */
const PREVIEW_TREE: ReadonlyMap<string, readonly string[]> = new Map([
  ["C:\\", ["Users", "work", "中文 目录", "空目录", "无权限目录"]],
  ["C:\\Users", ["demo"]],
  ["C:\\Users\\demo", ["Documents", "Downloads"]],
  ["C:\\work", ["demo-project", "gone", "many"]],
  ["C:\\work\\demo-project", ["docs", "src", "中文 文件夹"]],
  ["C:\\work\\demo-project\\docs", []],
  ["C:\\work\\demo-project\\src", []],
  ["C:\\中文 目录", []],
  ["C:\\空目录", []],
  ["D:\\", ["backup", "projects"]],
  ["D:\\backup", []],
  ["D:\\projects", []],
])

/** 按合成树生成一页；无权限目录与已被删除的目录演示 Daemon 的两种固定失败。 */
function previewDirectoryPage(path: string | null, offset: number): DirectoryPage {
  if (path === null) {
    return {
      path: null, home: PREVIEW_HOME,
      entries: [{ name: "C:", path: "C:\\" }, { name: "D:", path: "D:\\" }],
      total: 2, nextOffset: null,
    }
  }
  if (path === "C:\\无权限目录") throw directoryError(ACP_DIRECTORY_ERROR.DENIED)
  if (path === "C:\\work\\gone") throw directoryError(ACP_DIRECTORY_ERROR.NOT_FOUND)
  const names = path === "C:\\work\\many"
    ? Array.from({ length: PREVIEW_MANY }, (_, index) => `item-${String(index + 1).padStart(3, "0")}`)
    : PREVIEW_TREE.get(path)
  if (names === undefined) throw directoryError(ACP_DIRECTORY_ERROR.NOT_FOUND)
  const slice = names.slice(offset, offset + DAEMON_LIST_DIRS_PAGE)
  const next = offset + slice.length < names.length ? offset + slice.length : null
  return {
    path, home: null,
    entries: slice.map(name => ({ name, path: path.endsWith("\\") ? path + name : path + "\\" + name })),
    total: names.length, nextOffset: next,
  }
}

/** 目录浏览的合成实现；upgrade 方式站在旧版 Daemon 的角度一律回「需升级」。 */
function previewDirectories(): AcpDirectories {
  if (DIRECTORIES_MODE === "upgrade") {
    return { async list() { throw directoryError(ACP_DIRECTORY_ERROR.UPGRADE) } }
  }
  return { async list(_hostId, { path, offset }) { return previewDirectoryPage(path, offset) } }
}

/**
 * 成员角色的合成账号：管理员访问平台页面会被路由带回 /admin/users（既有设计），
 * 所以「我的电脑 / 添加电脑」这些页面只能用成员账号打开。先建账号再改成固定口令，
 * 避免 mustChangePassword 把页面挡在首次改密门禁前。
 */
function seedMemberAccount(auth: AuthService, username = MEMBER_USER, password = MEMBER_PASSWORD, name = "预览成员"): { id: number; username: string; password: string } {
  const created = auth.createPlatformUser({
    username, name, email: `${username}@example.com`, role: "user",
  })
  if (!created.ok) throw new Error(`无法种入成员账号 ${username}（${created.code}）`)
  const changed = auth.changePassword(created.user.id, created.initialPassword, password)
  if (changed !== "ok") throw new Error(`无法设置成员账号口令（${username}：${changed}）`)
  return { id: created.user.id, username: created.user.username, password }
}

/**
 * Daemon 接入监听的测试证书材料（fixtures/tls，平台不再生成任何证书存储内容）。
 * 证书与私钥是一对固定夹具；Daemon 固定的公钥指纹由证书算出。
 */
function previewTlsMaterial(): DaemonTlsMaterial {
  const cert = readFileSync(path.join(HERE, "tls", "server-cert.pem"), "utf8")
  return {
    key: readFileSync(path.join(HERE, "tls", "server-key.pem"), "utf8"),
    cert,
    fingerprint: publicKeyFingerprint(cert),
    notAfter: new Date(new X509Certificate(cert).validTo).toISOString(),
    names: [],
  }
}

/**
 * 数字员工预览的退出清理：只删本次 mkdtemp 出来的目录（合成配置、数据库、日志与出站回信都在里面）。
 * 调用前必须已经关掉三个 HTTP 监听、数字员工运行态与数据库句柄，否则 Windows 上文件会一直被占用。
 * ACP_PREVIEW_KEEP_DATA=1 时保留目录；清理失败也只记日志，不改变退出结果。
 */
function cleanupPreviewDir(baseDir: string): void {
  if (KEEP_PREVIEW_DATA) {
    log("预览", `已保留本次临时目录（ACP_PREVIEW_KEEP_DATA=1）：${baseDir}`)
    return
  }
  try {
    rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    log("预览", `已清理本次临时目录：${baseDir}`)
  } catch (error) {
    log("预览", `临时目录清理失败，可手动删除：${baseDir}（${error instanceof Error ? error.message : String(error)}）`)
  }
}

async function main(): Promise<void> {
  if (!["tree", "upgrade", "rpc"].includes(DIRECTORIES_MODE)) throw new Error(`ACP_PREVIEW_DIRECTORIES 只能是 tree / upgrade / rpc（当前：${DIRECTORIES_MODE}）`)
  if (DIRECTORIES_MODE === "rpc" && !DAEMON_MODE) throw new Error("ACP_PREVIEW_DIRECTORIES=rpc 需要同时设置 ACP_PREVIEW_DAEMON=1")
  if (REAL_ENVIRONMENTS && !DAEMON_MODE) throw new Error("ACP_PREVIEW_REAL_ENVIRONMENTS=1 需要同时设置 ACP_PREVIEW_DAEMON=1")
  const taken = new Set<number>()
  const callback = await pickPort("ACP_PREVIEW_CALLBACK_PORT", taken)
  const admin = await pickPort("ACP_PREVIEW_ADMIN_PORT", taken)
  const ui = await pickPort("ACP_PREVIEW_UI_PORT", taken)
  const webDir = process.env.ACP_PREVIEW_WEB_DIR?.trim() || path.join(REPO_ROOT, "dist", "web")
  if (!existsSync(path.join(webDir, "index.html"))) throw new Error("未找到候选前端产物，请先 npm run build")
  const baseDir = mkdtempSync(path.join(os.tmpdir(), PREVIEW_PREFIX))
  const configDir = path.join(baseDir, "eabot_config")
  seed(baseDir)
  // 停止文件：数字员工预览可用创建文件的方式优雅退出；默认放在本次临时目录里，随清理一起消失。
  const stopFile = process.env.ACP_PREVIEW_STOP_FILE?.trim() || path.join(baseDir, "STOP")
  if ((DIGITAL_MODE || SHARED_APPS_MODE) && existsSync(stopFile)) throw new Error(`停止文件已存在，请先删除后再启动：${stopFile}`)
  log("预览", `已播种合成数据到 ${baseDir}`)

  // 预览中的新增助手同样隔离：任何预设、任何电脑都只启动合成适配器。
  let failures = Number(process.env.ACP_PREVIEW_POLICY_READ_FAILURES ?? 0) === 2 ? 2 : 0
  class PreviewAuth extends AuthService {
    override listUsers(): ReturnType<AuthService["listUsers"]> {
      if (failures > 0) {
        failures -= 1
        log("预览", `模拟策略读取 503，剩余 ${failures} 次`)
        throw Object.assign(new Error("合成策略读取故障"), { statusCode: 503 })
      }
      return super.listUsers()
    }
  }
  // 账号库要先于自检就绪：共享角色只能绑定管理员名下的助手，归属判定读的就是这里的合成管理员。
  const auth = new PreviewAuth({ dir: configDir, env: { SMBOT_ADMIN_PASSWORD: LOGIN_PASSWORD } })
  // 成员账号必须在管理员种入之后创建，管理员账号 id 仍是 1；Daemon、数字员工、优秀实践与轻量应用预览都需要它。
  const member = DAEMON_MODE || DIGITAL_MODE || COMMUNITY_MODE || SHARED_APPS_MODE ? seedMemberAccount(auth) : null
  // 第二个普通成员只种一次：数字员工预览里是共享助手的非所有者视角，优秀实践预览里是读者，轻量应用预览里是第二成员。
  // 多个预览同时开启时同一个账号多种用途都承担，口令按数字员工/轻量应用预览的种。
  const secondMemberNamedMember = DIGITAL_MODE || SHARED_APPS_MODE
  const member2 = DIGITAL_MODE || COMMUNITY_MODE || SHARED_APPS_MODE
    ? seedMemberAccount(auth, MEMBER2_USER, secondMemberNamedMember ? MEMBER2_PASSWORD : READER_PASSWORD, secondMemberNamedMember ? "预览成员二" : READER_NAME)
    : null
  const reader = COMMUNITY_MODE ? member2 : null
  // 数字员工预览：把三个助手追加到普通成员名下（归属校验要求助手与主机同属一个账号）。
  if (DIGITAL_MODE) {
    if (!member) throw new Error("数字员工预览缺少成员账号")
    seedDigitalEmployeeWorkspace(configDir, member.id)
  }
  const registry: AcpRegistry = new AcpRegistry(configDir, (agent, purpose) => {
    if (REAL_ENVIRONMENTS && agent.host.id !== HOST_ID && agent.host.id !== MEMBER_HOST_ID) {
      const options = planSession(agent.profile, agent.host)
      return options ? registry.daemon?.open(agent, { ...options, ...purpose }) ?? null : null
    }
    // 数字员工预览的两个成员助手走 digital_employee 场景；其余（管理员名下的共享助手）保持原来的 preview_models。
    const digital = DIGITAL_MODE && DIGITAL_AGENT_IDS.has(agent.id)
    return new LocalAcpConnection({
      command: process.execPath,
      args: [FAKE_ACP, digital ? "digital_employee" : "preview_models", ...(digital ? [`--life=${DIGITAL_FAKE_LIFE_MS}`] : [])],
      cwd: baseDir,
      sessionCwd: agent.profile.cwd,
      model: agent.profile.model,
      ...(digital ? { preset: agent.profile.preset } : {}),
      env: {
        FAKE_ACP_LOG: path.join(baseDir, "logs", "fake-acp.jsonl"),
        ...(digital ? {
          FAKE_ACP_DIRECTORY: "1",
          FAKE_ACP_LABEL: DIGITAL_AGENT_NAMES[agent.id] ?? agent.name,
          FAKE_ACP_RETRY_ONCE_MARKER: path.join(baseDir, "logs", "digital-retry-once.marker"),
        } : {}),
      },
    })
  })
  registry.isAdminOwner = ownerId => auth.isAdminOwner(ownerId)
  const seeded = registry.catalog()
  if (seeded.status !== "ready" || !seeded.agents.has(AGENT_ID)) throw new Error(`合成助手工作区无效（${seeded.status}）`)
  if (!registry.shareable(AGENT_ID)) throw new Error("合成助手不是管理员名下的可共享助手")
  if (DIGITAL_MODE) {
    for (const id of DIGITAL_AGENT_IDS) {
      const agent = seeded.agents.get(id)
      if (!agent) throw new Error(`数字员工预览缺少合成助手 ${id}`)
      if (!member || agent.ownerId !== member.id) throw new Error(`合成助手 ${id} 未归属预览成员账号`)
      if (agent.offline !== !DIGITAL_AGENT_IDS_ENABLED.has(id)) throw new Error(`合成助手 ${id} 的启用状态不符合预期`)
    }
  }
  const loader = new ConfigLoader(baseDir, undefined, registry)
  loader.load()
  const outboxFile = runtimeDataPath(baseDir, "outbox", "isolated")
  const outbox = new OutboxTransport(outboxFile)
  const bot = assembleBot({
    baseDir,
    loader,
    transport: outbox,
    callbackPort: callback,
    env: {}, // 不继承真实进程的 SMBOT_* 环境，杜绝误连网关/误用现网配置
    dataMode: "isolated",
    templateRoot: REPO_ROOT,
    chunkGapMs: 0,
    batchDebounceMs: 20,
  })
  log("预览", `装配完成：数据模式=${bot.mode} agent=${bot.deps.agent.agent.backend} 发送=outbox`)

  // 可选 Daemon 接入监听：与应用共用同一个注册表（工作区与节点代次只有一份，和 http/server.ts 一致）。
  // 注入 fixtures/tls 的测试证书走 TLS：平台不再自动签发或续期这份夹具材料。
  let daemon: DaemonHarness | null = null
  if (DAEMON_MODE) {
    daemon = await startDaemonHarness({
      configDir, registry,
      ...(process.env.ACP_PREVIEW_HTTPS_PORT && /^[1-9][0-9]{3,4}$/.test(process.env.ACP_PREVIEW_HTTPS_PORT) ? {
        proxy: { peer: "127.0.0.1", host: "127.0.0.1:" + process.env.ACP_PREVIEW_HTTPS_PORT, origin: "https://127.0.0.1:" + process.env.ACP_PREVIEW_HTTPS_PORT },
      } : {}),
      release: { version: DAEMON_RELEASE_VERSION, bytes: randomBytes(600 * 1024) },
      downloadOrigin: `http://127.0.0.1:${admin}`,
      secure: true,
      tls: previewTlsMaterial(),
    })
    const bundle = path.join(REPO_ROOT, "apps/smbot-daemon/release/smbot-daemon.cjs")
    if (REAL_ENVIRONMENTS && existsSync(bundle)) writeFileSync(path.join(daemon.releaseDir, "smbot-daemon.cjs"), readFileSync(bundle))
    log("预览", `Daemon 接入监听 ${daemon.url}（TLS，安装包版本 ${DAEMON_RELEASE_VERSION}）`)
  }

  // 提前注册收敛逻辑：注入等待期间按 Ctrl+C 也能关掉 Bot 与假 Agent 子进程。
  let fixture:Awaited<ReturnType<typeof import("./plugin-github.js").githubFixture>>|undefined
  const operationsPreview = OPERATIONS_MODE ? await import("./operations.js") : undefined
  const news = operationsPreview?.previewPlatform(runtimeDataPath(baseDir, "topics", "isolated"))
  let serversRef: { close(): Promise<void> } | null = null
  let directoryStub: W3DirectoryStub | undefined
  let stopping = false
  const shutdown = async (): Promise<void> => {
    if (stopping) return
    stopping = true
    log("预览", "正在退出（仅本预览实例，不影响现网进程）")
    try {
      fixture?.close()
      if (serversRef) await serversRef.close()
    } finally {
      try {
        // 接入监听不在 startServers 的关闭链里（服务是注入的），这里显式关掉：Daemon 会收到 SERVER_SHUTDOWN。
        await daemon?.close()
      } finally {
        try {
          await directoryStub?.stop()
        } finally {
          try {
            bot.close()
          } finally {
            // 数字员工预览退出后清理本次临时目录；其余模式保持原有「退出不自动删除目录」的行为。
            // 稍等假 Agent 子进程退出，避免 Windows 上目录仍被其工作目录占用。
            if (DIGITAL_MODE) {
              await sleep(300)
              cleanupPreviewDir(baseDir)
            }
            process.exit(0)
          }
        }
      }
    }
  }
  process.on("SIGINT", () => void shutdown())
  process.on("SIGTERM", () => void shutdown())

  // 数字员工预览的独立停止文件：外部脚本或另一个终端创建该文件即可优雅退出，不必给本进程发信号。
  // 轮询本身不维持进程存活（HTTP 监听已经在维持）。stopping 标志保证只走一次关闭链。
  if (DIGITAL_MODE || SHARED_APPS_MODE) {
    const stopWatcher = setInterval(() => {
      if (stopping || !existsSync(stopFile)) return
      log("预览", `检测到停止文件 ${stopFile}，开始优雅退出`)
      void shutdown()
    }, 500)
    stopWatcher.unref()
  }

  const inbound: ParsedInbound = {
    sender: ACP_PERSON,
    groupId: "",
    text: "ACP 预览验收：这条合成问题应经本机假 Agent 回答",
    msgId: "preview-msg-acp-0001",
    quoted_content: "",
    senderName: "ACP预览用户",
  }
  bot.orchestrator.receive(inbound)
  const deadline = Date.now() + 30_000
  while (!outbox.texts().some(text => text.includes("你好！")) && Date.now() < deadline) await sleep(100)
  await bot.orchestrator.idle()
  if (!outbox.texts().some(text => text.includes("你好！"))) throw new Error("假 ACP 未返回预期答复")
  log("预览", "合成 ACP 私聊已通过真实编排收到假助手的预期答复")

  const token = loadOrCreateToken(configDir, {})

  // 员工目录接到本地桩：合成人员 + 桩 Cookie 鉴权，绝不触网、绝不用真实 Cookie。
  directoryStub = new W3DirectoryStub([
    { name: "合成·历史用户", employeeNo: "20000001", account: HIST_PERSON, active: true },
    { name: "合成·问答用户", employeeNo: "20000002", account: ACP_PERSON, active: true },
    { name: "合成·张工", employeeNo: "30000001", account: "wx300001", active: true },
    { name: "合成·李工", employeeNo: "30000002", account: "wx300002", active: true },
    { name: "合成·离职用户", employeeNo: "30000003", account: "wx300003", active: false },
  ])
  const directoryUrl = await directoryStub.start()
  const cookieFile = path.join(configDir, W3_COOKIE_FILE)
  if (process.env.ACP_PREVIEW_DIRECTORY_READY === "1") writeFileSync(cookieFile, STUB_COOKIE)
  const directory = new W3EmployeeDirectory({ baseDir, url: directoryUrl, cacheTtlMs: 0 })
  const push = new MessagePushService({ baseDir, mode: "outbox", messenger: bot.messenger, directory })
  // 登录服务的长轮询由本地假实现接管：等到 login-approved 文件出现即返回桩 Cookie，全程不请求真实 SSO。
  const loginApproved = path.join(baseDir, "login-approved")
  const directoryLogin = new W3DirectoryLogin({
    baseDir,
    idaasBase: "http://127.0.0.1:1/preview-idaas", // 仅用于拼登录页地址；请求由下面的 fetch 接管，不会发出
    verify: cookie => directory.whoami(cookie),
    fetch: async (input, init) => {
      if (!String(input).includes("/longpolling")) {
        return new Response("<html>preview login</html>", { status: 200, headers: { "content-type": "text/html" } })
      }
      const signal = init?.signal ?? null
      while (!existsSync(loginApproved)) {
        await sleep(200)
        signal?.throwIfAborted()
      }
      return new Response(JSON.stringify({ cookie: `hwsso_login=preview; ${STUB_COOKIE}`, msg: "success", user: "preview" }), {
        status: 200, headers: { "content-type": "application/json" },
      })
    },
    log: message => log("预览", message),
  })
  const ports: ListenPorts = {
    host: "127.0.0.1",
    callback,
    admin,
    ui,
    connectGateway: false,
    wsUrl: "ws://127.0.0.1:4180", // 仅占位，connectGateway=false 时绝不连接
  }

  // 数字员工预览同时用于验收智能路由：合成电脑一律按在线显示，助手走本夹具的假 ACP 进程。
  const previewOnlinePresence = (hosts: readonly { id: string }[]) => ({
    ...(REAL_ENVIRONMENTS ? daemon?.service.nodeViews(hosts as never) : {}),
    ...Object.fromEntries(hosts.filter(host => !REAL_ENVIRONMENTS || host.id === HOST_ID || host.id === MEMBER_HOST_ID)
      .map(host => [host.id, { state: "online" as const }])),
  })
  const smartRouting = DIGITAL_MODE ? createSmartRoutingRuntime(
    new SmartRoutingStore(runtimeDataPath(baseDir, "smart_routing", "isolated")),
    { registry, projects:projectService(auth,runtimeDataPath(baseDir, "projects", "isolated")), presence: previewOnlinePresence as never, personal: ASSISTANT_MODE ? personalLead(baseDir, auth, assistantPreviewFetch) : undefined },
  ) : undefined

  if (ASSISTANT_MODE && member && member2) {
    if(process.argv.includes("--github")){
      const {githubFixture}=await import("./plugin-github.js")
      fixture=await githubFixture(baseDir,auth,[member.id,member2.id],process.env.NODE_EXTRA_CA_CERTS!,process.env.ACP_PREVIEW_TLS_KEY!)
    }
    seedAssistantModel(baseDir, member.id)
    seedAssistantModel(baseDir, member2.id)
    seedMemberAccount(auth, "h00920102", randomUUID(), "预览成员三")
    if (PILOT_MODE) {
      const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "assistant-pilot-")))
      process.once("exit", () => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
      const pilot = createPilot(baseDir, "isolated", root, [member.username, member2.username])
      writeFileSync(pilotFile(baseDir), JSON.stringify(pilot))
      console.log("  合成试用编号：" + pilot.id)
    }
  }
  const servers = await startServers({
    ...(ASSISTANT_MODE ? {
      pluginTargets:fixture?.targets,
      pluginCatalog: previewNotes().catalog,
      xiaolubanUpstream: async () => "accepted" as const,
    } : {}),
    assistantPreviewFetch: ASSISTANT_MODE ? assistantPreviewFetch : undefined,
    ports,
    webDir,
    admin: {
      baseDir,
      loader,
      token,
      ports,
      startedAt: new Date(),
      ...(news ? { news } : {}),
      env: {
        ...(ASSISTANT_MODE && !PILOT_MODE ? { SMBOT_ASSISTANT_WORKSPACE_ROOT: path.join(realpathSync.native(baseDir), "test-folders") } : {}),
        ...(ASSISTANT_MODE && /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.ACP_PREVIEW_HINDSIGHT_URL ?? "")
        ? { SMBOT_HINDSIGHT_URL: process.env.ACP_PREVIEW_HINDSIGHT_URL, SMBOT_HINDSIGHT_MODE: "recall" } : {}),
      },
      auth,
      hostDiagnostics: false,
      ...(smartRouting ? { smartRouting } : {}),
      // 真实环境检测（ACP_PREVIEW_REAL_ENVIRONMENTS=1，须同时 ACP_PREVIEW_DAEMON=1）：不注入合成实现，
      // 让环境检测落到真实 Daemon 通道，由连上来的 Daemon 实际检测这台电脑。合成实现里 ZCode 与 CodeAgent
      // 没有可安装的包，永远停在「未检测到」，要验收已检测到的环境必须走真实通道。
      ...(REAL_ENVIRONMENTS ? {} : { acpEnvironments: previewEnvironments() }),
      // rpc 方式不注入：让目录接口落到真实 Daemon 通道，由连上来的 Daemon 实际列目录。
      ...(DIRECTORIES_MODE === "rpc" ? {} : { acpDirectories: previewDirectories() }),
      // 注入已启动的接入服务：与 vitest 用例同一接线方式，接入监听由本夹具自己关闭。
      ...(daemon ? { acpDaemon: daemon.service } : {}),
      ...(DIGITAL_MODE && !daemon ? { acpAgentConfig: {
        read: async (_hostId: string, preset: string) => ({
          preset, mcpSupported: true, mcpFound: true, mcpSource: "preview",
          mcp: [{ name: "资料检索", transport: "stdio", enabled: true, target: null, hasSecrets: false }],
          skillFound: true, skillSource: "preview",
          skills: [{ name: "周报整理", description: "汇总本周的工作进展", modelInvocable: true, userInvocable: true }],
        }),
      } } : {}),
      // 数字员工预览没有 Daemon 连接：合成电脑一律按在线显示，会话上下文 15 秒空闲即回收（见 DIGITAL_LEASE_IDLE_MS）。
      ...(DIGITAL_MODE ? { digitalEmployeeOptions: {
        presence: hosts => ({
        ...(REAL_ENVIRONMENTS ? daemon?.service.nodeViews(hosts) : {}),
        ...Object.fromEntries(hosts.filter(host => !REAL_ENVIRONMENTS || host.id === HOST_ID || host.id === MEMBER_HOST_ID)
          .map(host => [host.id, { state: "online" as const }])),
      }), leaseIdleMs: DIGITAL_LEASE_IDLE_MS } } : {}),
      dataMode: bot.mode,
      // 与 index.ts 的正式装配一致：意见反馈存储只构造一次，3111 与 4182 两个管理路由实例共用（含限频与并发名额）。
      feedback: createFeedbackStore(baseDir, bot.mode),
      accessPolicy: () => loader.accessPolicy(),
      pushDispatch: (text, recipient, actor, recheck) => bot.messenger.push(text, recipient, actor, "immediate", recheck),
      messagePush: push,
      messagePushDirectoryLogin: directoryLogin,
      agentBackend: bot.deps.agent.agent.backend,
      overviewRuntime: {
        gateway: () => ({ enabled: false, connected: false, authenticated: false }),
        agent: () => ({ backend: bot.deps.agent.agent.backend }),
      },
    },
    callback: { disabled: true },
  })
  serversRef = servers
  if (operationsPreview && smartRouting && member) {
    const db = smartRouting.store.db
    operationsPreview.seedEvent(db, member.id)
    operationsPreview.seedEvent(db, member.id)
    if (member2) operationsPreview.seedEvent(db, member2.id)
    operationsPreview.seedEvent(db, member.id, true)
    const examples = [
      ["【验收】查看任务进度", "已返回进度"],
      ["查询指定事项状态", "冒烟测试通过"],
      ...Array(2).fill(["请导出文档", "当前无法生成文件"]),
      ...Array(5).fill(["汇总本周进展、风险和待办，生成周报", "周报已整理"]),
    ]
    for (const [question, answer] of examples) {
      const id = operationsPreview.seedEvent(db, member.id)
      db.prepare("UPDATE sr_items SET title=?,summary=? WHERE id=?").run(question, answer, id)
      db.prepare("DELETE FROM sr_history WHERE item_id=? AND text='仅受理'").run(id)
      db.prepare("UPDATE sr_history SET text=CASE WHEN kind='event' THEN ? ELSE ? END WHERE item_id=?").run(question, answer, id)
    }
  }

  console.log("============================================================")
  console.log("  ACP-only 候选 · 隔离验收预览（合成数据，绝不触碰 3111/4080/4081/4082）")
  // 用 localhost 访问回环监听，避免与 127.0.0.1 上的正式后台共享登录状态。
  console.log(`  后台 UI：http://localhost:${ui}/`)
  console.log(`  管理 API：http://127.0.0.1:${admin}/api/admin/health`)
  console.log("  登录账号：", member ? `${LOGIN_USER} / ${LOGIN_PASSWORD}（管理员，回 /admin/users）` : `${LOGIN_USER} / ${LOGIN_PASSWORD}`)
  if (ASSISTANT_MODE) console.log("  超级助理离线预览：成员登录后点左下角助理名称或双击小猫，输入“委派助手整理会议记录”或上传数字 CSV 求和。")
  if (member) console.log(`  成员账号：${member.username} / ${member.password}（普通成员；/assistants 管理自己的电脑${DIGITAL_MODE ? "，/digital-employee 验收数字员工聊天" : ""}）`)
  if (member) console.log(`  成员账号：${member.username} / ${member.password}（打开 /assistants 管理自己的电脑）`)
  console.log("  目录浏览：", DIRECTORIES_MODE === "tree"
    ? `内存合成目录树（home=${PREVIEW_HOME}，C:\\work\\many 共 ${PREVIEW_MANY} 项分两页）`
    : DIRECTORIES_MODE === "upgrade"
      ? "演示旧版 Daemon，POST /api/admin/acp/directories 一律 409 daemon_upgrade_required"
      : "走真实 Daemon 通道，由连上来的 Daemon 实际列目录（POST /api/admin/acp/directories）")
  if (daemon) {
    console.log(`  Daemon 接入：${daemon.url}（TLS，安装包 ${daemon.release?.version ?? "-"}，公钥指纹 ${daemon.tls?.fingerprint ?? "-"}）`)
    console.log("  假 Daemon 缺省版本：", DAEMON_FAKE_VERSION, "（与安装包版本不同才会出现升级入口）")
    console.log("  Daemon 安装包：", daemon.releaseDir, "（随机字节的假包：页面上的整条安装命令不要执行，只用本地构建的 smbot-daemon.exe 配对）")
    console.log("  预览不主动启动任何 Daemon 连接，合成电脑缺省离线：要在界面里点「浏览」，需让一个隔离的真实 Daemon 配对连上来")
  } else {
    console.log("  Daemon 接入：未启用（ACP_PREVIEW_DAEMON=1 可开启配对/升级相关的界面验收）")
  }
  if (SHARED_APPS_MODE && member && member2) {
    console.log("  ── 轻量应用预览：两名普通成员，应用数据由浏览器操作产生 ──")
    console.log(`  轻量应用页面：http://localhost:${ui}/apps`)
    console.log(`  轻量应用第二成员：${member2.username} / ${member2.password}（用于跨成员创建、提交与归属验收）`)
  }
  if (COMMUNITY_MODE && member && reader) {
    console.log("  ── 优秀实践预览：两个普通成员账号 ──")
    console.log(`  优秀实践：http://localhost:${ui}/community#best-practices`)
    console.log(`  作者账号：${member.username} / ${member.password}（写帖子、发布、编辑、下线）`)
    console.log(`  读者账号：${reader.username} / ${reader.password}（只能读到已发布的帖子，看不到作者的草稿）`)
    if (DIGITAL_MODE) console.log("  读者与数字员工预览的「成员二」是同一个账号，口令按数字员工预览的种")
    console.log("  帖子与媒体写在本次临时目录（isolated），没有预置帖子")
  }
  if (DIGITAL_MODE) {
    console.log("  ── 数字员工预览：普通成员名下的三个助手 ──")
    console.log(`  数字员工页面：http://localhost:${ui}/digital-employee`)
    console.log(`  成员一：${MEMBER_USER} / ${MEMBER_PASSWORD}（角色 user；三个助手的主人；管理员登录后会回 /admin/users）`)
    console.log(`  成员二：${MEMBER2_USER} / ${MEMBER2_PASSWORD}（角色 user；名册里只看得到共享给他的「${DIGITAL_AGENT_NAMES[MEMBER_AGENT_B]}」）`)
    console.log(`  助手：${DIGITAL_AGENT_NAMES[MEMBER_AGENT_A]} / ${DIGITAL_AGENT_NAMES[MEMBER_AGENT_B]} / ${DIGITAL_AGENT_NAMES[MEMBER_AGENT_C]}，合成主机 ${MEMBER_HOST_ID}（按在线显示）`)
    console.log(`  记忆演示：「记住 <内容>」→ 等 ${DIGITAL_LEASE_IDLE_MS / 1000} 秒不操作（会话上下文被回收）→「考记忆」：助手从平台接续的此前对话里答得出来`)
    console.log("  触发词：长回复→约两万字正文；慢回复→约 16 秒流式正文（可点「停止」）；提问→6 字段表单（建议文字与负整数必填，其余可选），提交后回显答案")
    console.log("  普通消息：回复回显「助手 / 会话 / 输入」，用来核对答复对应的会话与输入")
    console.log(`  停止文件：${stopFile}（创建后 0.5 秒内优雅退出，随后${KEEP_PREVIEW_DATA ? "保留" : "清理"}本次临时目录）`)
    console.log("  保留目录排查：ACP_PREVIEW_KEEP_DATA=1；端口默认动态分配，可用 ACP_PREVIEW_UI_PORT / ACP_PREVIEW_ADMIN_PORT / ACP_PREVIEW_CALLBACK_PORT 指定")
  }
  console.log(`  基目录：${baseDir}`)
  console.log(`  出站回信：${outboxFile}`)
  console.log(`  假 Agent 日志：${path.join(baseDir, "logs", "fake-acp.jsonl")}`)
  console.log(`  合成会话：历史 Pi=${HIST_PERSON}（dm） 新 ACP=${ACP_PERSON}（dm） 黑名单=${BLOCKED_PERSON}`)
  console.log(`  员工目录桩：${directoryUrl}`)
  console.log(`  目录 Cookie：${cookieFile}${existsSync(cookieFile) ? "（已就绪）" : "（未写入：首屏演示目录不可用回落）"}`)
  console.log(`  模拟 SSO 完成：创建文件 ${loginApproved}`)
  console.log(`  前端静态目录：${webDir}`)
  console.log(DIGITAL_MODE || SHARED_APPS_MODE ? `  停止：本终端 Ctrl+C，或创建文件 ${stopFile}` : "  停止：本终端 Ctrl+C")
  console.log("============================================================")
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
