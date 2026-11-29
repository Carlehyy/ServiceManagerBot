import { ensurePresetModelConfig, modelConfigPath, writePiModelConfig } from "./models.js"

export interface ModelSyncOptions {
  /** 平台配置根目录（eabot_config/smbot_models.json 所在目录）。 */
  baseDir: string
  /** 每次 tick 重新求值：配置热加载后 pi_agent_dir 可能变化，不能只在启动时算一次。 */
  agentDir: () => string
  /** 轮询间隔，默认 5000ms；<=0 表示只跑首 tick（测试/单次同步）。 */
  intervalMs?: number
  /** 仅在状态跃迁时回调（首 seed / 首次同步 / changed false→true / 错误出现或恢复），调用方负责加前缀。 */
  log?: (message: string) => void
}

export interface ModelSyncResult {
  /** 本次 tick 是否自动写入了预置配置。 */
  seeded: boolean
  /** 本次 tick 是否真的写入了 Pi 受控目录（内容无变化则 false）。 */
  changed: boolean
  /** 非空表示本次 tick 失败；此时平台配置与 Pi 文件都不会被改写（损坏 JSON 不覆盖）。 */
  error: string | null
  /** 平台配置文件路径，便于日志/页面定位。 */
  configPath: string
}

export interface ModelSyncHandle {
  /** 手动触发一次同步（启动时已自动跑过一次）。 */
  tick(): ModelSyncResult
  /** 幂等停止定时器。 */
  stop(): void
  /** 最近一次 tick 结果；尚未 tick 过为 null。 */
  last(): ModelSyncResult | null
}

export const MODEL_SYNC_INTERVAL_MS = 5000

/**
 * 平台 → Pi 单向同步：平台配置是唯一事实源。
 * 每 tick：ensurePresetModelConfig（空/缺失自动预置，绝不覆盖自定义或损坏文件）→ writePiModelConfig（幂等写）。
 * 不做反向同步，也不 watch 文件；Pi 侧手工改动会在下个 tick 被平台配置覆盖回来。
 */
export function startModelSync(opts: ModelSyncOptions): ModelSyncHandle {
  const configPath = modelConfigPath(opts.baseDir)
  const log = opts.log ?? (() => {})
  const intervalMs = opts.intervalMs ?? MODEL_SYNC_INTERVAL_MS
  let last: ModelSyncResult | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let stopped = false

  const tick = (): ModelSyncResult => {
    let result: ModelSyncResult
    try {
      const { config, seeded } = ensurePresetModelConfig(opts.baseDir)
      const { changed } = writePiModelConfig(opts.agentDir(), config)
      result = { seeded, changed, error: null, configPath }
    } catch (e) {
      result = { seeded: false, changed: false, error: (e as Error).message || String(e), configPath }
    }

    // 只在状态跃迁时输出，避免 5s 一次刷屏。
    if (!last) {
      if (result.error) log(`同步失败（平台与 Pi 配置保持原样）：${result.error}`)
      else if (result.seeded) log(`已写入预置模型配置并同步到 Pi：${configPath}`)
      else if (result.changed) log("已同步模型配置到 Pi")
    } else if (result.error) {
      if (!last.error) log(`同步失败（平台与 Pi 配置保持原样）：${result.error}`)
    } else {
      if (last.error) log("同步已恢复")
      if (result.seeded && !last.seeded) log(`已写入预置模型配置并同步到 Pi：${configPath}`)
      else if (result.changed && !last.changed) log("模型配置已更新并同步到 Pi")
    }

    last = result
    return result
  }

  tick()

  if (intervalMs > 0) {
    timer = setInterval(tick, intervalMs)
    // 定时器不挂住进程退出（后台服务仍由 HTTP server / bot 保持存活）。
    timer.unref()
  }

  const stop = (): void => {
    if (stopped) return
    stopped = true
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }

  return { tick, stop, last: () => last }
}
