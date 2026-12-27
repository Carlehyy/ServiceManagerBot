import { z } from "zod"
import { AccountStorage } from "../config/account-storage.js"
import { mapping, safeUrl } from "./feed.js"
import { endpoints, models, TopicError } from "./transport.js"
import type { Settings } from "./types.js"

const key = z
  .string()
  .regex(/^[!-~]{0,4096}$/)
  .optional()
const name = z.string().trim().min(1).max(80)
const sourceSchema = z
  .strictObject({
    id: z.uuid(),
    name,
    owner: name,
    url: z
      .string()
      .max(2048)
      .refine((v) => !!safeUrl(v) && !v.includes("#")),
    format: z.enum(["rss", "json"]),
    mode: z.enum(["report", "signal"]),
    internal: z.boolean(),
    mediaAuth: z.boolean().optional(),
    fetchArticle: z.boolean().optional(),
    enabled: z.boolean(),
    interval: z.int().min(5).max(1440),
    limit: z.int().min(1).max(100),
    mapping: z.string().max(2048),
    hasKey: z.boolean().optional(),
    key,
  })
  .refine((s) => {
    try {
      mapping(s.mapping)
      return true
    } catch {
      return false
    }
  })
const schema = z
  .strictObject({
    revision: z.int().nonnegative(),
    legacy: z.boolean().default(false),
    enabled: z.boolean(),
    endpoint: z.string().refine((v) => endpoints.includes(v)),
    model: z.string().refine((v) => models.includes(v)),
    review: z.string().refine((v) => v === "" || models.includes(v)),
    focus: z.string().trim().min(1).max(2000),
    threshold: z.int().min(0).max(100),
    daily: z.int().min(1).max(10000),
    sources: z.array(sourceSchema).max(40),
    hasKey: z.boolean().optional(),
    key,
  })
  .refine((v) => new Set(v.sources.map((s) => s.id)).size === v.sources.length)
export class Conflict extends TopicError {
  constructor() {
    super("内容已变更，请刷新后重试")
  }
}
function redact<T extends { key?: string }>(o: T) {
  const { key, ...rest } = o
  return { ...rest, hasKey: !!key }
}
export class Configuration {
  private storage: AccountStorage
  constructor(dir: string) {
    this.storage = new AccountStorage(dir, "hot-topics")
  }
  read(): Settings {
    const raw = this.storage.read(1)
    return raw === undefined
      ? {
          revision: 0,
          legacy: false,
          enabled: false,
          endpoint: endpoints[0]!,
          model: models[0]!,
          review: models[1]!,
          focus: "开发工具、服务运维、交付流程、团队公告与可复用方法，排除广告。",
          threshold: 70,
          daily: 100,
          sources: [],
        }
      : schema.parse(raw)
  }
  view(): Settings {
    const cfg = this.read()
    return { ...redact(cfg), sources: cfg.sources.map(redact) }
  }
  write(input: unknown) {
    const parsed = schema.safeParse(input)
    if (!parsed.success) throw new TopicError("请检查名称、地址、模型、数值范围和字段映射")
    const next = parsed.data,
      old = this.read()
    if (next.revision !== old.revision) throw new Conflict()
    const keep = (value: string | undefined, existing: string | undefined, same: boolean) => {
      if (value !== undefined) return value
      if (existing && !same) throw new TopicError("地址已变化，请重新填写或清除凭据")
      return existing
    }
    next.key = keep(next.key, old.key, old.endpoint === next.endpoint)
    for (const src of next.sources) {
      const prev = old.sources.find((p) => p.id === src.id)
      src.key = keep(src.key, prev?.key, prev?.url === src.url)
      delete src.hasKey
      if (new URL(src.url).protocol === "http:" && (!src.internal || src.key))
        throw new TopicError("仅无凭据的内网信源可使用 HTTP")
    }
    if (old.sources.some((prev) => !next.sources.some((s) => s.id === prev.id)))
      throw new TopicError("已有信源可暂停，不能直接移除")
    if (next.enabled && !next.key) throw new TopicError("自动采集需要模型密钥")
    if (next.enabled && !next.sources.some((s) => s.enabled)) {
      if (!old.enabled) throw new TopicError("请先让至少一个信源参与自动采集")
      next.enabled = false
    }
    next.revision++
    this.storage.write(1, next)
  }
}
