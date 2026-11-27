/** prompts/*.md 与 templates/*.json 加载（mtime 缓存，热生效；缺失时退化不阻断）。 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { render, TemplateError } from "./render.js"
import { log } from "../logger.js"

class MtimeCache<T> {
  private cache = new Map<string, { mtime: number; value: T }>()
  constructor(private readonly load: (p: string) => T) {}
  get(p: string): T | undefined {
    if (!existsSync(p)) return undefined
    const mtime = statSync(p).mtimeMs
    const hit = this.cache.get(p)
    if (hit && hit.mtime === mtime) return hit.value
    const value = this.load(p)
    this.cache.set(p, { mtime, value })
    return value
  }
}

const readText = (p: string) => readFileSync(p, "utf8").replace(/^\uFEFF/, "")

export class PromptStore {
  private text = new MtimeCache(readText)
  constructor(readonly dir: string) {}

  raw(name: string): string {
    const v = this.text.get(path.join(this.dir, `${name}.md`))
    if (v === undefined) throw new TemplateError(`prompt 文件不存在: ${name}.md`)
    return v
  }

  partials(): Record<string, string> {
    const shared = path.join(this.dir, "_shared")
    const out: Record<string, string> = {}
    if (!existsSync(shared)) return out
    for (const f of readdirSync(shared)) {
      if (f.endsWith(".md")) out[f.slice(0, -3)] = this.text.get(path.join(shared, f)) ?? ""
    }
    return out
  }

  get(name: string, ctx: Record<string, unknown>): string {
    return render(this.raw(name), ctx, { partials: this.partials(), name })
  }

  shared(name: string, ctx: Record<string, unknown> = {}): string {
    return render(this.raw(`_shared/${name}`), ctx, { partials: this.partials(), name })
  }
}

export class JsonTemplates {
  private json = new MtimeCache((p) => {
    try {
      return JSON.parse(readText(p)) as Record<string, unknown>
    } catch (e) {
      log("模板", `${path.basename(p)} 加载失败: ${String(e)}`)
      return {}
    }
  })
  constructor(readonly dir: string) {}

  load(file: string): Record<string, unknown> {
    return this.json.get(path.join(this.dir, file)) ?? {}
  }

  text(file: string): string {
    const p = path.join(this.dir, file)
    return existsSync(p) ? readText(p).replace(/\n+$/, "") : ""
  }

  /** 取 file 中 key 文案并渲染；缺失或渲染失败退化 fallback（不吞内容）。 */
  render(file: string, key: string, ctx: Record<string, unknown>, fallback: string): string {
    const tpl = this.load(file)[key]
    if (typeof tpl === "string" && tpl) {
      try {
        return render(tpl, ctx, { name: `${file}#${key}` })
      } catch (e) {
        log("模板", `${file}#${key} 渲染失败(${String(e)})，退化纯文本`)
      }
    }
    try {
      return render(fallback, ctx)
    } catch {
      return fallback
    }
  }
}
