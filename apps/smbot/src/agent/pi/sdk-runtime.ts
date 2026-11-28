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
import {
  ensureNoProxy,
  providerHosts,
  writePiModelConfig,
  type DefaultModelRef,
  type ModelConfig,
} from "./models.js"
import { composePiSystemPrompt } from "./identity.js"

type PiSdk = typeof import("@earendil-works/pi-coding-agent")
type PiSession = Awaited<ReturnType<PiSdk["createAgentSession"]>>["session"]
type PiModelRuntime = Awaited<ReturnType<PiSdk["ModelRuntime"]["create"]>>
type PiLoader = InstanceType<PiSdk["DefaultResourceLoader"]>
type PiSettings = ReturnType<PiSdk["SettingsManager"]["inMemory"]>

/** 只读候选工具；最终以策略 allow 为准。 */
export const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"] as const

export interface SdkPiRuntimeOptions {
  /** Pi 工作目录（工具路径解析）。 */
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
}

export function allowedTools(env: PreparedPiEnv, wanted: readonly string[] = READ_ONLY_TOOLS): string[] {
  const denied = new Set(deniedToolNames(env.policy))
  return wanted.filter((t) => {
    const v = env.policy.tools[t]
    return !denied.has(t) && (v === "allow" || (v === undefined && env.policy.defaultPolicy.tools === "allow"))
  })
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
  private sessions = new Map<string, PiSession>()
  private started = false
  private closed = false

  constructor(private readonly opts: SdkPiRuntimeOptions) {}

  async start(env: PreparedPiEnv): Promise<void> {
    this.env = env
    // 扩展在模块加载时读 getAgentDir()，必须先指向受控目录。
    process.env.PI_CODING_AGENT_DIR = env.agentDir
    process.env.PI_PERMISSION_SYSTEM_POLICY_AGENT_DIR = env.agentDir
    this.sdk = await import("@earendil-works/pi-coding-agent")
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
    // 启动时先加载一份，既是自检（扩展必须加载成功），也给 loadedExtensions() 用。
    const first = await this.buildLoader(env)
    this.loader = first.loader
    this.loaded = first.names
    this.started = true
  }

  /**
   * 每个会话一份独立的 ResourceLoader（= 一份独立的扩展实例）。
   * 共用一个 loader 时，扩展实例里缓存的 ctx 属于最后创建的那个会话，更早创建的会话再调工具就会得到
   * "This extension ctx is stale after session replacement" 而失败（同一进程里有路由 once 会话、闲聊/答疑会话并存）。
   */
  private async buildLoader(env: PreparedPiEnv): Promise<{ loader: PiLoader; names: string[] }> {
    const extRoot = path.join(env.agentDir, "extensions")
    const loader = new this.sdk!.DefaultResourceLoader({
      cwd: this.opts.cwd,
      agentDir: env.agentDir,
      settingsManager: this.settings!,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      // 不加载 cwd（现网是 source_repo / WeITSM 工作区）下的 AGENTS.md 等，避免工作区文件改写人设。
      noContextFiles: true,
      // 平台人设覆盖/前置默认系统提示，优先于任何工作区上下文。
      systemPromptOverride: (base) => composePiSystemPrompt(base, this.opts.systemPrompt),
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

  async createSession(_opts: { convKey: string; requesterId: string; kind: string }): Promise<string> {
    if (!this.started || !this.sdk || !this.env) throw new Error("pi_runtime_not_started")
    const cfg = await this.refreshModels()
    const ref = this.opts.model ?? cfg.defaultModel
    if (!ref) throw new PiGateError(PI_GATE.MODEL_NOT_CONFIGURED, "后台未设置默认模型，拒绝启动该次 Agent")
    const model = this.models!.getModel(ref.provider, ref.model)
    if (!model) throw new PiGateError(PI_GATE.MODEL_NOT_CONFIGURED, `模型 ${ref.provider}/${ref.model} 未在 models.json 中`)
    const { loader, names } = await this.buildLoader(this.env)
    if (!names.includes(PINNED_PERMISSION_EXTENSION.name)) {
      throw new PiGateError(PI_GATE.EXTENSION_NOT_LOADED, "权限扩展未强制加载成功，拒绝启动该次 Agent")
    }
    const wanted = this.opts.tools ?? [...READ_ONLY_TOOLS]
    const tools = this.opts.skipPolicyExclude ? wanted : allowedTools(this.env, wanted)
    const { session } = await this.sdk.createAgentSession({
      cwd: this.opts.cwd,
      agentDir: this.env.agentDir,
      modelRuntime: this.models!,
      model,
      thinkingLevel: "off",
      resourceLoader: loader,
      settingsManager: this.settings!,
      sessionManager: this.sdk.SessionManager.inMemory(this.opts.cwd),
      tools,
      ...(this.opts.skipPolicyExclude ? {} : { excludeTools: deniedToolNames(this.env.policy) }),
    })
    this.sessions.set(session.sessionId, session)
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
    try { s.dispose() } catch { /* 忽略 */ }
  }

  async abort(sessionId: string): Promise<void> {
    await this.sessions.get(sessionId)?.abort()
  }
}
