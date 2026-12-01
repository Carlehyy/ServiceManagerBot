/**
 * 真实 Pi 运行时：@earendil-works/pi-coding-agent 0.80.x（与 pi-permission-system@0.8.0 的 peer 范围一致）。
 *
 * - 模型来自后台「模型配置」：启动时写 agentDir/models.json，密钥经 setRuntimeApiKey 注入（不落第二份盘）。
 * - 扩展只从受控 agentDir/extensions 加载，且只保留钉死的权限扩展（项目 .pi/extensions 一律丢弃）。
 * - 工具：只开放策略允许的只读工具，并 exclude 策略显式 deny 的工具；扩展在 agent 启动前再剔一遍。
 * - 无 UI：会话 hasUI=false，扩展里的 ask 无法确认即 deny；yolo 由 PiAgent 启动后锁死并校验。
 * - 模型 API 主机加入 NO_PROXY/no_proxy，避免 HIS 代理 504；Pi 不拉远程模型目录。
 */
import path from "node:path"
import { PiGateError, PI_GATE } from "./errors.js"
import type { PiRuntime } from "./client.js"
import type { PreparedPiEnv } from "./runtime.js"
import { deniedToolNames, PINNED_PERMISSION_EXTENSION } from "./policy.js"
import { defaultSessionPolicyBinder, type SessionPolicyBinding } from "./role-policy.js"
import type { AccessSessionBinding } from "./access-binding.js"
import { buildSessionCustomTools, type ToolDefLike } from "./gated-tools.js"
import {
  DEFAULT_REASONING_EFFORTS,
  DEFAULT_THINKING_LEVEL,
  THINKING_LEVELS,
  ensureNoProxy,
  providerHosts,
  writePiModelConfig,
  type DefaultModelRef,
  type ModelConfig,
  type ThinkingLevel,
} from "./models.js"
import { composePiSystemPrompt } from "./identity.js"
import { emitPiSessionEvent } from "./observer.js"
import { log } from "../../logger.js"

type PiSdk = typeof import("@earendil-works/pi-coding-agent")
type PiSession = Awaited<ReturnType<PiSdk["createAgentSession"]>>["session"]
type PiModelRuntime = Awaited<ReturnType<PiSdk["ModelRuntime"]["create"]>>
type PiLoader = InstanceType<PiSdk["DefaultResourceLoader"]>
type PiSettings = ReturnType<PiSdk["SettingsManager"]["inMemory"]>

/** 只读候选工具；最终以策略 allow 为准。 */
export const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"] as const

/** 运行时唯一会写入进程环境的键：受控 agentDir 指针（扩展模块加载时读取）。不含任何密钥。 */
export const PI_RUNTIME_ENV_KEYS = ["PI_CODING_AGENT_DIR", "PI_PERMISSION_SYSTEM_POLICY_AGENT_DIR"] as const

export interface SdkPiRuntimeOptions {
  /**
   * 兜底/管理员额外只读范围（业务源码区等）。逐会话工作目录由 SessionPolicyBinding.cwd 决定
   * （团队/管理员=个人工作区，游客=空沙箱），不再进程级共用。
   */
  cwd: string
  /** 每次建会话前读取，后台保存后新会话即用新模型。 */
  loadModels: () => ModelConfig
  /** 覆盖默认模型（冒烟测试用）。 */
  model?: DefaultModelRef
  /** 覆盖工具白名单（冒烟测试用：故意放入 bash 以验证扩展会剔除）。仍会经过策略 exclude，除非 skipPolicyExclude。 */
  tools?: string[]
  /** 仅冒烟测试：不做平台侧 exclude，单独验证扩展本身会拦。 */
  skipPolicyExclude?: boolean
  systemPrompt?: string
  /**
   * 按角色+工号解析会话策略绑定。未提供时用默认绑定器（agentDir 派生工作区根，
   * legacyCwd=本 cwd）；PiAgent 通常显式传入，保证与入口角色认定一致。
   */
  sessionPolicy?: (o: { role?: unknown; requesterId: unknown }) => SessionPolicyBinding
}

export function allowedToolsForPolicy(policy: { tools: Record<string, unknown>; defaultPolicy: { tools: string } }, wanted: readonly string[] = READ_ONLY_TOOLS): string[] {
  const denied = new Set(deniedToolNames(policy as Parameters<typeof deniedToolNames>[0]))
  return wanted.filter((t) => {
    const v = policy.tools[t]
    return !denied.has(t) && (v === "allow" || (v === undefined && policy.defaultPolicy.tools === "allow"))
  })
}

export function allowedTools(env: PreparedPiEnv, wanted: readonly string[] = READ_ONLY_TOOLS): string[] {
  return allowedToolsForPolicy(env.policy, wanted)
}

export function extensionNameFromPath(agentDir: string, file: string): string {
  const rel = path.relative(path.join(agentDir, "extensions"), file)
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return ""
  return rel.split(/[\\/]/)[0] ?? ""
}

function lastAssistant(session: PiSession): { stopReason?: string; errorMessage?: string } | undefined {
  const msgs = session.messages as unknown as Array<{ role?: string; stopReason?: string; errorMessage?: string }>
  for (let i = msgs.length - 1; i >= 0; i -= 1) if (msgs[i]?.role === "assistant") return msgs[i]
  return undefined
}

export class SdkPiRuntime implements PiRuntime {
  private sdk: PiSdk | null = null
  private env: PreparedPiEnv | null = null
  private models: PiModelRuntime | null = null
  private loader: PiLoader | null = null
  private settings: PiSettings | null = null
  private loaded: string[] = []
  private cfgStamp = ""
  private cfg: ModelConfig | null = null
  /** Pi 的 clampThinkingLevel（start 时随 SDK 懒加载；模型不支持所选档位时按规则收敛）。 */
  private clampFn: ((model: unknown, level: string) => string) | null = null
  private sessions = new Map<string, PiSession>()
  /** 会话事件订阅的退订函数（轨迹旁路观察用）。 */
  private unsubs = new Map<string, () => void>()
  private started = false
  private closed = false

  constructor(private readonly opts: SdkPiRuntimeOptions) {}

  async start(env: PreparedPiEnv): Promise<void> {
    this.env = env
    // 运行时唯一会写入进程环境的键：两个受控目录指针（见 PI_RUNTIME_ENV_KEYS）。
    // 密钥只经 setRuntimeApiKey 内存注入，绝不进环境变量；团队/游客会话没有任何执行工具，不存在子进程环境注入。
    for (const key of PI_RUNTIME_ENV_KEYS) process.env[key] = env.agentDir
    this.sdk = await import("@earendil-works/pi-coding-agent")
    this.clampFn = (await import("@earendil-works/pi-ai")).clampThinkingLevel as unknown as (model: unknown, level: string) => string
    const cfg = this.opts.loadModels()
    ensureNoProxy(providerHosts(cfg))
    writePiModelConfig(env.agentDir, cfg)
    this.models = await this.sdk.ModelRuntime.create({
      authPath: path.join(env.agentDir, "auth.json"),
      modelsPath: path.join(env.agentDir, "models.json"),
      allowModelNetwork: false,
    })
    await this.applyKeys(cfg)
    this.settings = this.sdk.SettingsManager.inMemory({})
    // 启动时先加载一份（用兜底 cwd 自检：扩展必须加载成功），也给 loadedExtensions() 用；逐会话另有自己的 loader。
    const first = await this.buildLoader(env, this.opts.cwd)
    this.loader = first.loader
    this.loaded = first.names
    this.started = true
  }

  /**
   * 每个会话一份独立的 ResourceLoader（= 一份独立的扩展实例）+ 会话自己的工作目录。
   * 共用一个 loader 时，扩展实例里缓存的 ctx 属于最后创建的那个会话，更早创建的会话再调工具就会得到
   * "This extension ctx is stale after session replacement" 而失败（同一进程里有路由 once 会话、闲聊/答疑会话并存）。
   * v1 访问策略绑定（AccessSessionBinding）的行为提示词（capabilities.behaviorPrompt）随会话注入系统提示。
   */
  private async buildLoader(env: PreparedPiEnv, cwd: string, extraPrompt?: string): Promise<{ loader: PiLoader; names: string[] }> {
    const extRoot = path.join(env.agentDir, "extensions")
    const loader = new this.sdk!.DefaultResourceLoader({
      cwd,
      agentDir: env.agentDir,
      settingsManager: this.settings!,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      // 不加载 cwd（现网是 source_repo / WeITSM 工作区）下的 AGENTS.md 等，避免工作区文件改写人设。
      noContextFiles: true,
      // 平台人设覆盖/前置默认系统提示，优先于任何工作区上下文；v1 角色行为提示词逐会话拼接。
      systemPromptOverride: (base) => composePiSystemPrompt(base, [this.opts.systemPrompt, extraPrompt].filter((s) => Boolean(s && s.trim())).join("\n\n") || undefined),
      // 只认受控目录下钉死的权限扩展；其它来源（含项目 .pi/extensions）全部丢弃。
      extensionsOverride: (base) => ({
        ...base,
        extensions: base.extensions.filter((e) => extensionNameFromPath(env.agentDir, e.resolvedPath || e.path) === PINNED_PERMISSION_EXTENSION.name
          && (e.resolvedPath || e.path).startsWith(extRoot)),
      }),
    })
    await loader.reload()
    const ex = loader.getExtensions()
    if (ex.errors.length) {
      throw new PiGateError(PI_GATE.EXTENSION_NOT_LOADED, `权限扩展加载出错，拒绝启动：${ex.errors.map((x) => x.error).join("; ").slice(0, 300)}`)
    }
    const names = ex.extensions.map((e) => extensionNameFromPath(env.agentDir, e.resolvedPath || e.path)).filter(Boolean)
    return { loader, names }
  }

  private async applyKeys(cfg: ModelConfig): Promise<void> {
    this.cfg = cfg
    this.cfgStamp = JSON.stringify(cfg)
    for (const p of cfg.providers) {
      if (p.apiKey) await this.models!.setRuntimeApiKey(p.id, p.apiKey)
      else await this.models!.removeRuntimeApiKey(p.id)
    }
  }

  /** 后台改了模型配置：重写 models.json 并让 ModelRuntime 重新加载。 */
  private async refreshModels(): Promise<ModelConfig> {
    const cfg = this.opts.loadModels()
    if (JSON.stringify(cfg) === this.cfgStamp && this.cfg) return this.cfg
    ensureNoProxy(providerHosts(cfg))
    writePiModelConfig(this.env!.agentDir, cfg)
    await this.models!.reloadConfig()
    await this.applyKeys(cfg)
    return cfg
  }

  close(): void {
    this.closed = true
    for (const [id, off] of this.unsubs) {
      try { off() } catch { /* 忽略 */ }
      this.unsubs.delete(id)
    }
    this.unsubs.clear()
    for (const s of this.sessions.values()) {
      try { s.dispose() } catch { /* 忽略 */ }
    }
    this.sessions.clear()
  }

  health(): boolean {
    return this.started && !this.closed
  }

  loadedExtensions(): string[] {
    return [...this.loaded]
  }

  yoloMode(): boolean {
    const g = globalThis as typeof globalThis & { __piPermissionSystem?: { getYoloMode?: () => boolean } }
    return g.__piPermissionSystem?.getYoloMode?.() === true
  }

  /** 冒烟/诊断：会话当前实际可用的工具。 */
  activeTools(sessionId: string): string[] {
    return this.sessions.get(sessionId)?.getActiveToolNames() ?? []
  }

  /** 按角色+工号解析会话策略绑定（PiAgent 传入显式 binding 时优先；否则用注入/默认绑定器）。 */
  private sessionBinding(opts: { role?: unknown; requesterId: unknown; binding?: SessionPolicyBinding }): SessionPolicyBinding {
    if (opts.binding) return opts.binding
    if (this.opts.sessionPolicy) return this.opts.sessionPolicy({ role: opts.role, requesterId: opts.requesterId })
    return defaultSessionPolicyBinder({ agentDir: this.env?.agentDir ?? "", legacyCwd: this.opts.cwd })({ role: opts.role, requesterId: opts.requesterId })
  }

  /**
   * 新建会话 thinkingLevel（不再写死 "off"）：
   * 1) 默认模型条目未开推理 → "off"（Pi 不发推理参数）；
   * 2) 开了推理 → 该模型 defaultEffort（缺省时用全局默认 medium；必须在其 reasoningEfforts 内，规范化已保证）；
   * 3) 再按模型真实能力 clamp（Pi clampThinkingLevel：所选档位不被支持时，先向上取最近的可用档，都不可用再向下取最高可用档）。
   */
  private resolveThinkingLevel(cfg: ModelConfig, ref: DefaultModelRef, model: unknown): ThinkingLevel {
    const entry = cfg.providers.find((p) => p.id === ref.provider)?.models.find((x) => x.id === ref.model)
    let level: ThinkingLevel = "off"
    if (entry?.reasoning === true) {
      const efforts = entry.reasoningEfforts ?? DEFAULT_REASONING_EFFORTS
      level = entry.defaultEffort && efforts.includes(entry.defaultEffort) ? entry.defaultEffort : DEFAULT_THINKING_LEVEL
    }
    if (!this.clampFn) return level
    const clamped = this.clampFn(model, level)
    return (THINKING_LEVELS as readonly string[]).includes(clamped) ? (clamped as ThinkingLevel) : "off"
  }

  async createSession(opts: { convKey: string; requesterId: string; kind: string; role?: string; binding?: SessionPolicyBinding }): Promise<string> {
    if (!this.started || !this.sdk || !this.env) throw new Error("pi_runtime_not_started")
    const cfg = await this.refreshModels()
    const ref = this.opts.model ?? cfg.defaultModel
    if (!ref) throw new PiGateError(PI_GATE.MODEL_NOT_CONFIGURED, "后台未设置默认模型，拒绝启动该次 Agent")
    const model = this.models!.getModel(ref.provider, ref.model)
    if (!model) throw new PiGateError(PI_GATE.MODEL_NOT_CONFIGURED, `模型 ${ref.provider}/${ref.model} 未在 models.json 中`)
    // 逐会话策略绑定：按该人角色与个人工作目录选 cwd / 工具 / 路径门；共享策略文件不再按角色改写。
    const binding = this.sessionBinding(opts)
    const behaviorPrompt = (binding as AccessSessionBinding).access?.behaviorPrompt
    const { loader, names } = await this.buildLoader(this.env, binding.cwd, typeof behaviorPrompt === "string" ? behaviorPrompt : undefined)
    if (!names.includes(PINNED_PERMISSION_EXTENSION.name)) {
      throw new PiGateError(PI_GATE.EXTENSION_NOT_LOADED, "权限扩展未强制加载成功，拒绝启动该次 Agent")
    }
    const wanted = this.opts.tools ?? [...binding.tools]
    const tools = this.opts.skipPolicyExclude ? wanted : allowedToolsForPolicy(binding.policy, wanted)
    // customTools 同名覆盖内置工具：路径门在工具层机械校验（..、绝对路径越界、符号链接、UNC/盘符、红线）
    const customTools = buildSessionCustomTools(this.sdk as unknown as Parameters<typeof buildSessionCustomTools>[0], binding, { only: tools }) as unknown as ToolDefLike[]
    // 新建会话读配置档位并按模型能力 clamp；已有会话保持创建时的档位，不做中途热切换（后台保存后新会话生效）。
    const thinkingLevel = this.resolveThinkingLevel(cfg, ref, model)
    const { session } = await this.sdk.createAgentSession({
      cwd: binding.cwd,
      agentDir: this.env.agentDir,
      modelRuntime: this.models!,
      model,
      thinkingLevel,
      resourceLoader: loader,
      settingsManager: this.settings!,
      sessionManager: this.sdk.SessionManager.inMemory(binding.cwd),
      tools,
      customTools: customTools as never,
      ...(this.opts.skipPolicyExclude ? {} : { excludeTools: deniedToolNames(this.env.policy) }),
    })
    this.sessions.set(session.sessionId, session)
    // 旁路观察：会话事件（工具开始/结束、助手消息、回合结束）转给轨迹记录器，不改变会话行为。
    try {
      const off = session.subscribe((event) => emitPiSessionEvent(session.sessionId, event))
      if (typeof off === "function") this.unsubs.set(session.sessionId, off)
    } catch (e) {
      log("agent", `Pi 会话事件订阅失败(${session.sessionId}): ${String((e as Error)?.message || e).slice(0, 200)}`)
    }
    return session.sessionId
  }

  async sessionExists(id: string): Promise<boolean> {
    return this.sessions.has(id)
  }

  async prompt(sessionId: string, text: string, opts: { timeoutSec: number; requesterId: string }): Promise<{ accepted: boolean; text?: string; error?: string }> {
    const session = this.sessions.get(sessionId)
    if (!session) return { accepted: false, error: "http_404 session_not_found" }
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), Math.max(1, opts.timeoutSec) * 1000) })
    try {
      const r = await Promise.race([session.prompt(text).then(() => "done" as const), timeout])
      if (r === "timeout") {
        await session.abort().catch(() => undefined)
        return { accepted: true, error: "timeout", text: session.getLastAssistantText() ?? "" }
      }
      const last = lastAssistant(session)
      if (last?.stopReason === "error") return { accepted: true, error: last.errorMessage || "model_error", text: session.getLastAssistantText() ?? "" }
      return { accepted: true, text: session.getLastAssistantText() ?? "" }
    } catch (e) {
      return { accepted: false, error: String((e as Error).message || e).slice(0, 300) }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  disposeSession(sessionId: string): void {
    const s = this.sessions.get(sessionId)
    if (!s) return
    this.sessions.delete(sessionId)
    const off = this.unsubs.get(sessionId)
    if (off) {
      this.unsubs.delete(sessionId)
      try { off() } catch { /* 忽略 */ }
    }
    try { s.dispose() } catch { /* 忽略 */ }
  }

  async abort(sessionId: string): Promise<void> {
    await this.sessions.get(sessionId)?.abort()
  }
}
