/**
 * RPC 方法登记表：Daemon 侧能力的唯一清单。
 *
 * 平台下发的只有「方法名 + 参数」，分发只按这张表查：新增能力 = 协议里登记类型 + 这里加一条，
 * 通道、超时、配对与并发控制都不用再动。表用 `DaemonRpcMethod` 的映射类型约束，
 * 协议里加了方法却忘了登记时类型检查会直接报错，不会退化成运行期才发现「不支持的方法」。
 *
 * 每个方法带自己的处理超时：超时回 daemon_timeout，迟到的结果与异常都丢弃——
 * 客户端已经回过一帧，不能再补第二帧。
 */
import { ACP_PRESETS, ACP_PRESET_IDS } from "../../smbot/src/agent/acp/presets.js"
import { DAEMON_RPC_ERROR, type DaemonRpcMethod, type DaemonRpcResults } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { AGENT_CONFIG_TIMEOUT_MS, agentConfig, type AgentConfigOptions } from "./agent-config.js"
import { createOpenBotRpc } from "./openbot.js"
import { ComputerOperations } from "./computer.js"
import { workspaceRpc } from "./workspace.js"
import { inspectPosix } from "./posix.js"
import { LIST_DIRS_TIMEOUT_MS, listDirs, type ListDirsOptions } from "./dirs.js"
import type { Logger } from "./log.js"
import { INSPECT_TIMEOUT_MS, INSTALL_TIMEOUT_MS, RpcError, inspectEnvironment, installPackages, type CommandRunner } from "./rpc.js"

/** 兼容 client.ts 的导出，安装包只从三端共享的预设白名单取得。 */
export const INSTALLABLE_PRESETS: Readonly<Record<string, readonly string[]>> = Object.freeze(Object.fromEntries(
  ACP_PRESET_IDS.filter(id => ACP_PRESETS[id].packages.length).map(id => [id, ACP_PRESETS[id].packages]),
))

/**
 * inspect / install 自己按 PowerShell 请求的超时收尾（超时还要结束整棵进程树）。
 * 分发层的超时必须留出余量，否则两个定时器会同时到期：原来的错误原因与结束进程的路径都会变。
 */
const SELF_TIMEOUT_GRACE_MS = 5_000

export interface DaemonRpcEntry<M extends DaemonRpcMethod> {
  /** 分发层最多等多久；超时回 daemon_timeout。 */
  timeoutMs: number
  handle: (params: unknown) => Promise<DaemonRpcResults[M]>
}

/** 协议里每个方法都必须有一条；少一条或多一条都是类型错误。 */
export type DaemonRpcMethodTable = { readonly [M in DaemonRpcMethod]: DaemonRpcEntry<M> }

export interface RpcDispatchOptions {
  refreshTelemetry?: () => DaemonRpcResults["refreshTelemetry"]
  connected?: (preset: string) => Promise<boolean>
  desktopSettings?: DaemonRpcEntry<"desktopSettings">["handle"]
  codexSteer?: DaemonRpcEntry<"codexSteer">["handle"]
  codexSettings?: DaemonRpcEntry<"codexSettings">["handle"]
  pairingIdentity?: string
  posix?: boolean
  runner: CommandRunner
  log: Logger
  /** 列目录的文件系统访问；测试注入假实现。 */
  dirs?: ListDirsOptions
  /** 读 Agent 配置的文件系统与环境访问；测试注入假实现。 */
  agentConfig?: AgentConfigOptions
  /** 覆盖各方法的处理超时（测试用短超时）。 */
  timeouts?: Partial<Record<DaemonRpcMethod, number>>
}

export interface DaemonRpcDispatch {
  close(): void
  /** 方法名是否已登记；未登记的一律回 daemon_not_supported。 */
  has(method: unknown): method is DaemonRpcMethod
  /** 执行并套上该方法的处理超时。 */
  run(method: DaemonRpcMethod, params: unknown, onSettled?: (outcome: "succeeded" | "failed" | "unknown") => void): Promise<unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 超时后迟到的结果与异常都丢掉：不能对已发出的应答再补一帧，也不能变成未处理异常。 */
function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new RpcError(DAEMON_RPC_ERROR.TIMEOUT, `处理超时（${timeoutMs}ms），已放弃`))
    }, timeoutMs)
    timer.unref()
    work.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export function createRpcDispatch(options: RpcDispatchOptions): DaemonRpcDispatch {
  const computers = new ComputerOperations()
  const table: DaemonRpcMethodTable = {
    computer: { timeoutMs: 15000, handle: input => computers.run(input) },
    refreshTelemetry: {
      timeoutMs: 2000,
      handle: async params => {
        if (!options.refreshTelemetry || !isRecord(params) || Object.keys(params).length)
          throw new RpcError(DAEMON_RPC_ERROR.NOT_ALLOWED, "采样请求无效")
        return options.refreshTelemetry()
      },
    },
    desktopSettings: {
      timeoutMs: 5000,
      handle: options.desktopSettings ?? (async () => ({ state: "unavailable" })),
    },
    codexSteer: {
      timeoutMs: 8000,
      handle: options.codexSteer ?? (async () => ({ state: "unavailable" })),
    },
    codexSettings: {
      timeoutMs: 10000,
      handle: options.codexSettings ?? (async () => ({ state: "unavailable" })),
    },
    openbot: { timeoutMs: 18_000, handle: createOpenBotRpc(options.pairingIdentity) },
    inspect: {
      timeoutMs: INSPECT_TIMEOUT_MS + SELF_TIMEOUT_GRACE_MS,
      // 只回报原始事实，解析不出固定 marker 就是检测失败。
      handle: async () => {
        if (!options.posix) return inspectEnvironment(options.runner)
        const result = inspectPosix()
        for (const [id, runtime] of Object.entries(result.runtimes)) {
          if (options.connected && runtime.desktop !== "off") runtime.connected = await options.connected(id)
        }
        return result
      },
    },
    install: {
      timeoutMs: INSTALL_TIMEOUT_MS + SELF_TIMEOUT_GRACE_MS,
      handle: async (params) => {
        if (options.posix) throw new RpcError(DAEMON_RPC_ERROR.NOT_SUPPORTED, "请在本机安装 ACP 程序")
        const preset = isRecord(params) && typeof params.preset === "string" ? params.preset : ""
        const packages = Object.hasOwn(INSTALLABLE_PRESETS, preset) ? INSTALLABLE_PRESETS[preset] : undefined
        if (!packages?.length) throw new RpcError(DAEMON_RPC_ERROR.NOT_ALLOWED, "该预设没有可自动安装的 npm 包")
        return installPackages(options.runner, packages)
      },
    },
    workspace: { timeoutMs: 15000, handle: workspaceRpc },
    listDirs: {
      timeoutMs: LIST_DIRS_TIMEOUT_MS,
      // 成功时记一条条数与耗时（不含目录名）：日志走分发器的 logger，测试可以经 dirs.log 换成自己的。
      handle: (params) => listDirs(params, { posix: options.posix, log: options.log, ...options.dirs }),
    },
    agentConfig: {
      timeoutMs: AGENT_CONFIG_TIMEOUT_MS,
      // 预设名由 agentConfig 自己按登记表校验；成功时只记条数，不记配置内容。
      handle: (params) => agentConfig(params, { log: options.log, ...options.agentConfig }),
    },
  }
  const timeouts = options.timeouts ?? {}
  return {
    close: () => computers.close(),
    // 只认表自己的键：`constructor`、`toString` 这类原型链上的名字不是方法。
    has: (method): method is DaemonRpcMethod => typeof method === "string" && Object.prototype.hasOwnProperty.call(table, method),
    run(method, params, onSettled) {
      // Timing out a response cannot cancel arbitrary filesystem work. Keep the
      // worker slot until the handler itself settles, even across a reconnect.
      const work = (async (): Promise<unknown> => table[method].handle(params))()
      const tracked = work.then(value => {
        onSettled?.("succeeded")
        return value
      }, error => {
        onSettled?.(error instanceof RpcError && error.code === DAEMON_RPC_ERROR.TIMEOUT ? "unknown" : "failed")
        throw error
      })
      return withTimeout(tracked, timeouts[method] ?? table[method].timeoutMs)
    },
  }
}
