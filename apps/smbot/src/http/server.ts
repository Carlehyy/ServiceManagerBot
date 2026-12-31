import { Hindsight, configuration as hindsightConfig } from "../personal-assistant/hindsight.js"
import { personalLead } from "../personal-assistant/routing.js"
import { assistantPolicy, recordPilotRuntime } from "../personal-assistant/folder-pilot.js"
import { registerAssistant } from "../personal-assistant/routes.js"
import { registerIsland } from "./island.js"
import { registerResponseCompression } from "./compress.js"
import Fastify, { type FastifyRequest } from "fastify"
import { registerWebAssets } from "./web-assets.js"
import { existsSync } from "node:fs"
import path from "node:path"
import { AuthService } from "../admin/auth.js"
import { registerAdminRoutes, type AdminDeps } from "../admin/routes.js"
import { AcpDaemonService } from "../agent/acp/daemon-service.js"
import { resolveDaemonProxy } from "../agent/acp/daemon-proxy.js"
import { startDaemonListener } from "../agent/acp/daemon-listener.js"
import { AcpSecretStore } from "../agent/acp/secrets.js"
import { registerCallbackRoutes, type CallbackDeps } from "./callback.js"
import type { DaemonListen } from "../config/daemon.js"
import type { ListenPorts } from "../config/ports.js"
import { PUSH_MCP_ENDPOINT, registerMcpMessageRoutes } from "../push-mcp/message-routes.js"
import { registerPortrait } from "../user-portrait/routes.js"
import { CONFIG_DIR_NAME, dataMode } from "../paths.js"
import { log } from "../logger.js"
import { XIAOLUBAN_MCP_PATH } from "../integrations/contracts.js"
import { createXiaolubanUpstream, type XiaolubanUpstream } from "../integrations/upstream.js"
import { XiaolubanService } from "../integrations/service.js"
import { registerXiaolubanMcpRoutes } from "../integrations/mcp-routes.js"
import { createXiaolubanHttpsApp, readXiaolubanHttpsSettings } from "../integrations/https-listener.js"
import { McpRateLimiter } from "../push-mcp/rate-limit.js"
import { DigitalEmployeeStore } from "../admin/digital-employee-store.js"
import { createDigitalEmployeeRuntime, type DigitalEmployeeRuntime, type DigitalEmployeeRuntimeOptions } from "../admin/digital-employee.js"
import { SharedAppsStore } from "../admin/shared-apps-store.js"
import { communityMediaDir, runtimeDataPath } from "../paths.js"
import { NewsService } from "../topics/service.js"
import { CommunityStore, communityLimitsFromEnv } from "../admin/community-store.js"
import { createWeKnoraUpstream } from "../knowledge/upstream.js"
import { KnowledgeStore } from "../knowledge/store.js"
import { KnowledgeService } from "../knowledge/service.js"
import { readKnowledgeUiOrigin, registerKnowledgeRoutes } from "../knowledge/routes.js"
import { createFeedbackStore } from "../admin/feedback-store.js"
import { registerOperations } from "../operations/routes.js"
import { Sources } from "../operations/sources.js"
import { Ledger } from "../operations/ledger.js"
import { privateModel } from "../operations/diagnosis.js"
import { cloudDirectory } from "../operations/cloud.js"
import { Operations } from "../operations/service.js"
import { OperationsHistory, hostSamples } from "../operations-history.js"
import { Channels } from "../channels/runtime.js"
import { registerWebhook } from "../channels/routes.js"
import { SmartRoutingStore } from "../smart-routing/store.js"
import { projectService } from "../admin/projects.js"
import { createSmartRoutingRuntime, type SmartRoutingRuntime } from "../smart-routing/runtime.js"
import { registerSmartRoutingIngest } from "../smart-routing/routes.js"

import { HttpTargets } from "../integrations/plugins/http-targets.js"
import { Plugins } from "../integrations/plugins/service.js"
import { registerPlugins } from "../integrations/plugins/routes.js"
import { notesCatalog, type Catalog } from "../integrations/plugins/catalog.js"
import { pluginExtensions } from "../integrations/plugins/runtime.js"

export interface HttpOptions {
  pluginTargets?: HttpTargets
  pluginCatalog?: Catalog
  assistantExtensions?: import("../personal-assistant/registry.js").Extensions
  assistantPreviewFetch?: typeof fetch
  ports: ListenPorts
  admin: AdminDeps
  callback: CallbackDeps
  webDir?: string
  /** Daemon 接入监听配置；缺省或 null 表示本实例不启用接入监听。 */
  daemon?: DaemonListen | null
  /** 安装命令里下载安装包的地址（协议 + 主机 + 后台端口）。 */
  daemonDownloadOrigin?: string
  /** 自动化测试专用替身；生产上游地址只由进程环境提供。 */
  xiaolubanUpstream?: XiaolubanUpstream | null
}

function isApiPath(url: string): boolean {
  const path = url.split("?")[0]!
  return path.startsWith("/api/") || url === PUSH_MCP_ENDPOINT || path.startsWith(`${PUSH_MCP_ENDPOINT}/`)
    || url === XIAOLUBAN_MCP_PATH || path.startsWith(`${XIAOLUBAN_MCP_PATH}/`)
}

/**
 * 数字员工运行时的装配参数。名册里的「电脑是否在线」与发送前的离线拦截都取自接入服务的节点视图
 * （没有接入监听时所有电脑按离线显示）；空闲时长取环境变量。隔离预览通过 digitalEmployeeOptions 覆盖这两项，生产装配不传。
 */
export function resolveDigitalEmployeeRuntimeOptions(
  admin: Pick<AdminDeps, "digitalEmployeeOptions">,
  env: NodeJS.Dict<string>,
  daemon: Pick<AcpDaemonService, "nodeViews"> | undefined,
): DigitalEmployeeRuntimeOptions {
  return {
    presence: hosts => daemon?.nodeViews(hosts) ?? {},
    leaseIdleMs: digitalEmployeeLeaseIdleMs(env),
    ...admin.digitalEmployeeOptions,
  }
}

/**
 * 数字员工会话上下文的空闲保留时长（毫秒）：SMBOT_DIGITAL_EMPLOYEE_LEASE_IDLE_SEC，单位秒，1 到 86400。
 * 缺省或不是合法秒数时不传，由运行时用默认值（30 分钟）；不回显填写的值。
 */
function digitalEmployeeLeaseIdleMs(env: NodeJS.Dict<string>): number | undefined {
  const raw = env.SMBOT_DIGITAL_EMPLOYEE_LEASE_IDLE_SEC
  if (raw === undefined || raw.trim() === "") return undefined
  const seconds = Number(raw)
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86_400) {
    log("数字员工", "SMBOT_DIGITAL_EMPLOYEE_LEASE_IDLE_SEC 应为 1 到 86400 之间的秒数，已按默认的 1800 秒处理")
    return undefined
  }
  return seconds * 1000
}

export async function startServers(opts: HttpOptions) {
  const { ports } = opts
  const auth = opts.admin.auth ?? new AuthService({
    dir: path.join(opts.admin.baseDir, CONFIG_DIR_NAME),
    env: opts.admin.env,
  })
  const { access, root: workspaceRoot } = assistantPolicy(opts.admin.baseDir, opts.admin.dataMode, opts.admin.env ?? process.env, auth)
  const registry = opts.admin.loader.acpRegistry
  registry.isAdminOwner = (ownerId: number) => auth.isAdminOwner(ownerId)
  const secrets = new AcpSecretStore(registry.configDir)
  // 未启用或启动失败时的降级形态：不监听，所有电脑按离线处理，页面如实显示原因。
  const disabledDaemon = (reason?: string) => new AcpDaemonService({ registry, listen: null, secrets, downloadOrigin: "", disabledReason: reason })
  let acpDaemon: AcpDaemonService | undefined
  let daemonClose: (() => Promise<void>) | null = null
  if (opts.admin.acpDaemon) {
    acpDaemon = opts.admin.acpDaemon
  } else if (opts.daemon) {
    try {
      const listener = await startDaemonListener({
        listen: opts.daemon, registry, secrets, downloadOrigin: opts.daemonDownloadOrigin ?? "",
        proxy: resolveDaemonProxy(opts.admin.env ?? process.env),
      })
      acpDaemon = listener.service
      daemonClose = listener.close
    } catch (error) {
      // 接入监听起不来（端口被占用、证书生成失败）只影响 Daemon 功能：记录原因、页面提示，平台其余部分照常启动。
      const reason = error instanceof Error ? error.message : String(error)
      log("Daemon", `接入监听启动失败，Daemon 功能暂不可用: ${reason}`)
      acpDaemon = disabledDaemon(`接入监听启动失败：${reason.slice(0, 200)}。请检查 SMBOT_DAEMON_LISTEN_HOST、SMBOT_DAEMON_PORT、证书与端口占用后重启服务`)
    }
  } else {
    acpDaemon = disabledDaemon()
  }
  // 三个端口的应用必须共用同一个接入服务：节点登记、配对码与在线状态只有一份。
  let digitalEmployee: DigitalEmployeeRuntime
  try {
    digitalEmployee = opts.admin.digitalEmployee ?? createDigitalEmployeeRuntime(
      new DigitalEmployeeStore(runtimeDataPath(opts.admin.baseDir, "digital_employee", opts.admin.dataMode ?? "isolated")),
      resolveDigitalEmployeeRuntimeOptions(opts.admin, process.env, acpDaemon),
    )
  } catch (error) {
    // 数字员工存储起不来（目录不可写、库文件损坏、版本高于当前服务）时本次启动已经失败：
    // 先关接入监听再抛出，Daemon 收到 SERVER_SHUTDOWN 后知道可以重连，监听端口与连接不会留在半启动的进程里。
    const reason = error instanceof Error ? error.message : String(error)
    log("数字员工", `数字员工存储初始化失败，服务无法启动: ${reason.slice(0, 200)}`)
    await daemonClose?.()
    throw error
  }
  let sharedApps: SharedAppsStore
  try {
    sharedApps = opts.admin.sharedApps ?? new SharedAppsStore(
      runtimeDataPath(opts.admin.baseDir, "shared_apps", opts.admin.dataMode ?? "isolated"),
    )
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    log("轻量应用", `存储初始化失败，服务无法启动: ${reason.slice(0, 200)}`)
    await daemonClose?.()
    await digitalEmployee.close()
    digitalEmployee.store.close()
    throw error
  }
  // 智能路由运行库起不来（目录不可写、库损坏、版本高于当前服务）只降级这一个模块：记录原因、接口一律 503，平台其余部分照常启动。
  let smartRouting: SmartRoutingRuntime | null = null
  const routingProjects = projectService(auth, runtimeDataPath(opts.admin.baseDir, "projects", opts.admin.dataMode ?? "isolated"))
  try {
    smartRouting =
      opts.admin.smartRouting !== undefined
        ? opts.admin.smartRouting
        : createSmartRoutingRuntime(
            new SmartRoutingStore(runtimeDataPath(opts.admin.baseDir, "smart_routing", opts.admin.dataMode ?? "isolated")),
            {
              registry,
              projects: routingProjects,
              personal: access ? personalLead(opts.admin.baseDir, auth, opts.assistantPreviewFetch, access) : undefined,
              allowsPersonal: access?.allows,
              presence: hosts => acpDaemon?.nodeViews(hosts) ?? {},
              credentialVersion: id => auth.activeCredentialStamp(id)?.credentialsVersion,
            },
          )
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    log("智能路由", `运行库初始化失败，智能路由暂不可用: ${reason.slice(0, 200)}`)
  }
  let news = opts.admin.news
  try {
    news ??= new NewsService(runtimeDataPath(opts.admin.baseDir, "topics", opts.admin.dataMode ?? "isolated"))
  } catch { log("热点话题", "存储初始化失败，热点服务暂不可用") }
  // 优秀实践存储起不来（目录不可写、库损坏、版本高于当前服务）只降级这一个模块：记录原因、接口一律 503，平台其余部分照常启动。
  let community: CommunityStore | null = null
  try {
    const { limits, ignored } = communityLimitsFromEnv(process.env)
    for (const name of ignored) log("优秀实践", `环境变量 ${name} 的取值无效，沿用默认上限`)
    const communityDataMode = opts.admin.dataMode ?? "isolated"
    community = new CommunityStore(
      runtimeDataPath(opts.admin.baseDir, "community", communityDataMode),
      communityMediaDir(opts.admin.baseDir, communityDataMode),
      { limits },
    )
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    log("优秀实践", `存储初始化失败，优秀实践暂不可用: ${reason.slice(0, 200)}`)
  }
  let history: OperationsHistory | undefined
  const historyWarning = () => log("助手管理", "历史统计暂不可用，电脑接入和通道收发不受影响")
  try {
    history = new OperationsHistory(runtimeDataPath(opts.admin.baseDir, "operations_history", opts.admin.dataMode ?? "isolated"),
      Date.now, historyWarning)
  } catch { historyWarning() }
  let channels: Channels | null = null
  try {
    channels = new Channels(runtimeDataPath(opts.admin.baseDir, "channels", opts.admin.dataMode ?? "isolated"), {
      registry, history,
      presence: digitalEmployee.presence ?? (hosts => acpDaemon?.nodeViews(hosts) ?? {}),
      stamp: owner => auth.channelOwnerVersion(owner),
    })
  } catch { log("消息通道", "通道存储不可用，接入已关闭") }
  // 存储建立之后启动中途失败时的统一收拾：先关接入监听（Daemon 收到 SERVER_SHUTDOWN 后知道可以重连），
  // 再关数字员工运行态与数据库句柄——数据库文件不关闭的话，Windows 上它一直被占用，清理目录与重启都会受影响。
  let operations: Operations | undefined
  const closeStartup = async (): Promise<void> => {
    operations?.stop()
    channels?.close()
    history?.close()
    await daemonClose?.()
    await digitalEmployee.close()
    digitalEmployee.store.close()
    sharedApps.close()
    news?.close()
    community?.close()
    await smartRouting?.close()
    smartRouting?.store.close()
  }
  // 两个管理监听共享同一个数据库句柄、ACP 运行态、轻量应用库、优秀实践库与智能路由运行态。
  const admin = { ...opts.admin, auth, acpDaemon, digitalEmployee, sharedApps, community, news, smartRouting, channels, history }
  const integrationLimiter = new McpRateLimiter(20, 60_000)
  const integrationSettings = readXiaolubanHttpsSettings(process.env, [ports.callback, ports.admin, ports.ui, 4080])
  const upstream = opts.xiaolubanUpstream !== undefined
    ? opts.xiaolubanUpstream
    : createXiaolubanUpstream(process.env.SMBOT_XIAOLUBAN_SEND_URL)
  if (!upstream) log("外部集成", "小鲁班官方 HTTPS 发送地址未配置，发送能力保持关闭")
  const xiaoluban = new XiaolubanService({
    dir: path.join(admin.baseDir, CONFIG_DIR_NAME),
    getAccount: (id) => auth.activeCredentialStamp(id),
    // MCP 不传 recipient 时的缺省收件人：密钥所属账号的本人用户名（工号）。只读账号的对外视图，不碰口令哈希与会话。
    // 注入在服务上而不是路由上：专用 HTTPS 监听（https-listener）另行装配 MCP 路由，拿到的是同一个服务实例。
    getAccountUsername: (id) => auth.listPlatformAccounts().find((account) => account.id === id)?.username ?? null,
    upstream,
  })
  // MCP 地址的主机名跟随用户实际访问的主机名，端口固定为 UI 入口（MCP 只挂在 UI 应用上）；
  // 配置了专用 HTTPS 监听时给对外地址。入口本身始终挂载，是否放行由 mcp-routes 按
  // “真实连接来源 + Host 回环”逐请求复核，局域网明文连接仍被拒。
  const mcpAddress = (req: FastifyRequest) => {
    if (integrationSettings) return { mcpUrl: integrationSettings.url.href, remoteMcp: true }
    const fallbackHost = ports.host === "::1" ? "[::1]" : ports.host.toLowerCase()
    // 去掉 Host 头里的端口（保留 IPv6 方括号），只取主机名；MCP 端口用 UI 端口。
    const hostname = (req.headers.host ?? `${fallbackHost}:${ports.ui}`).replace(/:\d+$/, "")
    return { mcpUrl: `${req.protocol}://${hostname}:${ports.ui}${XIAOLUBAN_MCP_PATH}`, remoteMcp: false }
  }
  const adminWithIntegrations = { ...admin, xiaoluban: { service: xiaoluban, mcpAddress } }

  const adminApp = Fastify({ logger: false })
  registerResponseCompression(adminApp)
  await adminApp.register(async (instance) => {
    await registerAdminRoutes(instance, { ...adminWithIntegrations, messagePushMcpEnabled: false })
  })
  if (opts.webDir && existsSync(opts.webDir)) {
    await registerWebAssets(adminApp, opts.webDir)
    adminApp.setNotFoundHandler((req, reply) => {
      if (isApiPath(req.url) || req.url.startsWith("/assets/")) return reply.code(404).send({ ok: false, error: "not found" })
      return reply.header("Cache-Control", "no-cache").sendFile("index.html")
    })
  }

  const callbackApp = Fastify({ logger: false })
  await registerCallbackRoutes(callbackApp, opts.callback)

  // UI 与管理 API 共用同一套路由：3111 提供页面 + /api，4182 提供 API
  const uiApp = Fastify({ logger: false })
  registerResponseCompression(uiApp)
  for (const app of [adminApp, uiApp]) {
    registerIsland(app, path.resolve(opts.webDir ?? "dist/web", "../island"), token => {
      const user = auth.userBySession(token)
      return user?.role === "user" && !user.mustChangePassword ? user.id : undefined
    }, digitalEmployee.store, app === uiApp ? acpDaemon.proxyUpgrade : undefined)
  }
  const opsMode = admin.dataMode ?? dataMode(admin.env)
  const opsEnv = admin.env ?? process.env
  const disabled = (opsEnv.SMBOT_OPERATIONS ?? "1") !== "1"
  if (disabled) {
    try { Ledger.disable(runtimeDataPath(admin.baseDir, "operations", opsMode)) }
    catch { log("平台运行", "停用时间未能记录") }
  } else {
    try {
      const sources = new Sources(auth, digitalEmployee.store.db, smartRouting?.store.db,
        runtimeDataPath(admin.baseDir, "personalAssistant", opsMode), access, owner => digitalEmployee.visibleAgentIds?.(owner) ?? [], digitalEmployee.store.failedDeliveries,
        opts.admin.smartRouting === undefined && smartRouting ? (uid,item,at) => routingProjects.access(uid).versionAt(item,at) : undefined)
      operations = new Operations(new Ledger(runtimeDataPath(admin.baseDir, "operations", opsMode), sources, Date.now()),
        privateModel(opsEnv), admin.feedback ?? createFeedbackStore(admin.baseDir, opsMode), Date.now, news, cloudDirectory())
    } catch { log("平台运行", "采集暂不可用，成员服务不受影响") }
  }
  const resourceStats = (days: number) => {
    if (!history) return
    try {
      const current = registry.workspace.read()
      const hosts = acpDaemon && current.status === "ready" ? hostSamples(current.hosts, acpDaemon) : []
      const start = new Date(Date.now() + 28800000 - (days - 1) * 86400000).toISOString().slice(0, 10)
      const sum = (rows: ReturnType<OperationsHistory["read"]>["days"], key: string) =>
        rows.reduce((n, r) => n + (String(r.date) >= start ? Number(r[key]) : 0), 0)
      const samples = history.read("hosts", hosts).days
      const receipts = history.read("channels", channels?.observedChannels() ?? []).days
      return { samples: sum(samples, "samples"), online: sum(samples, "online"), sent: sum(receipts, "sent"), failed: sum(receipts, "failed") }
    } catch { return }
  }
  let portrait: ReturnType<typeof registerPortrait> | undefined
  const push = admin.messagePush
  const messagePushMcpEnabled = !!push && ["127.0.0.1", "::1", "localhost"].includes(ports.host.toLowerCase())
  await uiApp.register(async (instance) => {
    await registerAdminRoutes(instance, { ...adminWithIntegrations, messagePushMcpEnabled })
    await instance.register(child => registerOperations(child, admin.baseDir, operations, disabled, resourceStats))
    portrait = registerPortrait(instance, admin.baseDir, auth, admin.dataMode ?? dataMode(admin.env), digitalEmployee, access, opts.assistantPreviewFetch)
    // A shared pilot has the member's own workspace and projects. Development plugins stay isolated.
    if (access?.mode === "shared") await instance.register(async child => {
      registerAssistant(child, admin.baseDir, auth, opts.assistantPreviewFetch, digitalEmployee.delegates,
        {}, new Hindsight(undefined), smartRouting, access, operations?.assistant, acpDaemon,
        workspaceRoot)
    })
    if (admin.dataMode === "isolated") await instance.register(async child => {
      const env = admin.env ?? process.env
      const plugins = new Plugins(
        runtimeDataPath(admin.baseDir, "personalPlugins", "isolated"), auth, xiaoluban,
        opts.pluginCatalog ?? notesCatalog(env.SMBOT_PLUGIN_NOTES_URL),
        opts.pluginTargets ?? HttpTargets.fromEnv(env, admin.baseDir),
        {debug:env.SMBOT_PLUGIN_DEBUG!=="0",history:env.SMBOT_PLUGIN_HISTORY!=="0",cards:env.SMBOT_PLUGIN_CARDS!=="0"},
      )
      registerPlugins(child, auth, admin.baseDir, plugins)
      await child.register(async assistant => {
        registerAssistant(assistant, admin.baseDir, auth, opts.assistantPreviewFetch, digitalEmployee.delegates,
          pluginExtensions(plugins, opts.assistantExtensions), new Hindsight(hindsightConfig(env)), smartRouting, access, operations?.assistant, acpDaemon,
          workspaceRoot)
      })
    })
  })
  // 消息通道与智能路由的 Webhook 分别鉴权，只挂在 UI 入口。
  registerWebhook(uiApp, channels)
  registerSmartRoutingIngest(uiApp, { auth }, smartRouting)
  // Knowledge routes deliberately do not share the generic management/Bearer listener or its parser.
  const knowledgeMode = admin.dataMode ?? "isolated"
  const knowledgeEnv = admin.env ?? process.env
  const knowledge = new KnowledgeService({
    auth,
    store: new KnowledgeStore(runtimeDataPath(admin.baseDir, "knowledge", knowledgeMode)),
    upstream: createWeKnoraUpstream(knowledgeEnv, knowledgeMode),
  })
  await uiApp.register(async (instance) => {
    await registerKnowledgeRoutes(instance, {
      auth, service: knowledge, observeSearch: operations?.search, baseDir: admin.baseDir, dataMode: knowledgeMode, listenHost: ports.host,
      consoleUrl: knowledgeEnv.SMBOT_WEKNORA_CONSOLE_URL,
      httpsProxyIp: knowledgeEnv.SMBOT_WEKNORA_HTTPS_PROXY_IP?.trim().toLowerCase(),
      httpsProxyOrigin: readKnowledgeUiOrigin(knowledgeEnv.SMBOT_WEKNORA_HTTPS_PROXY_ORIGIN),
      uiOrigin: readKnowledgeUiOrigin(knowledgeEnv.SMBOT_WEKNORA_UI_ORIGIN),
    })
  })
  if (push && messagePushMcpEnabled) {
    await uiApp.register(async (instance) => {
      await registerMcpMessageRoutes(instance, { baseDir: admin.baseDir, auth, push })
    })
  }
  // 小鲁班 MCP 与后台页面同入口挂载；明文请求是否放行由 mcp-routes 逐请求按回环来源复核，
  // 因此非回环绑定（如 0.0.0.0）下本机回环访问仍可用，局域网明文连接仍被拒。不扩展已有两个入口。
  registerXiaolubanMcpRoutes(uiApp, { service: xiaoluban, limiter: integrationLimiter })
  if (opts.webDir && existsSync(opts.webDir)) {
    await registerWebAssets(uiApp, opts.webDir)
    uiApp.setNotFoundHandler((req, reply) => {
      if (isApiPath(req.url) || req.url.startsWith("/assets/")) return reply.code(404).send({ ok: false, error: "not found" })
      return reply.header("Cache-Control", "no-cache").sendFile("index.html")
    })
  }

  let xiaolubanHttpsApp: ReturnType<typeof createXiaolubanHttpsApp> | null = null
  try {
    if (integrationSettings) {
      xiaolubanHttpsApp = createXiaolubanHttpsApp(integrationSettings, xiaoluban, integrationLimiter)
    }
  } catch {
    // 启动失败同样先关接入监听：Daemon 收到 SERVER_SHUTDOWN 后知道可以重连。
    await closeStartup()
    await Promise.allSettled([callbackApp.close(), adminApp.close(), uiApp.close()])
    throw new Error("小鲁班 MCP 专用 HTTPS 监听启动失败")
  }
  try {
    await callbackApp.listen({ host: ports.host, port: ports.callback })
    log("回调", `HTTP 服务监听 http://${ports.host}:${ports.callback}/send`)
    await adminApp.listen({ host: ports.host, port: ports.admin })
    log("管理", `API 监听 http://${ports.host}:${ports.admin}/api/admin/health`)
    await uiApp.listen({ host: ports.host, port: ports.ui })
    log("后台", `UI 监听 http://${ports.host}:${ports.ui}/`)
  } catch (error) {
    // 启动失败同样先关接入监听：Daemon 收到 SERVER_SHUTDOWN 后知道可以重连。
    await closeStartup()
    await Promise.allSettled([callbackApp.close(), adminApp.close(), uiApp.close(), xiaolubanHttpsApp?.close()])
    throw error
  }
  if (integrationSettings && xiaolubanHttpsApp) {
    try {
      await xiaolubanHttpsApp.listen({ host: integrationSettings.host, port: integrationSettings.port })
      log("外部集成", "小鲁班 MCP 专用 HTTPS 监听已启动")
    } catch {
      // 启动失败同样先关接入监听：Daemon 收到 SERVER_SHUTDOWN 后知道可以重连。
      await closeStartup()
      await Promise.allSettled([callbackApp.close(), adminApp.close(), uiApp.close(), xiaolubanHttpsApp.close()])
      throw new Error("小鲁班 MCP 专用 HTTPS 监听启动失败")
    }
  }

  operations?.start()
  portrait?.start()
  news?.start()
  channels?.start()
  history?.start(() => {
    const current = registry.workspace.read()
    return acpDaemon && current.status === "ready" ? hostSamples(current.hosts, acpDaemon) : []
  }, () => channels?.observedChannels() ?? [])
  const address = uiApp.server.address()
  const clearPilot = address && typeof address !== "string" ? recordPilotRuntime(admin.baseDir, address.port, access) : undefined
  return {
    async close() {
      clearPilot?.()
      operations?.stop()
      portrait?.stop()
      channels?.close()
      // 先关接入监听：Daemon 收到 SERVER_SHUTDOWN 后知道可以重连。
      await daemonClose?.()
      history?.close()
      await digitalEmployee.close()
      digitalEmployee.store.close()
      sharedApps.close()
      news?.close()
      community?.close()
      await smartRouting?.close()
      smartRouting?.store.close()
      await Promise.all([callbackApp.close(), adminApp.close(), uiApp.close(), xiaolubanHttpsApp?.close()])
    },
  }
}
