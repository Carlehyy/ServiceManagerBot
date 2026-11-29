/**
 * 后台「FAQ 知识治理」API（挂在 /api/admin 下，沿用 preHandler 的 Cookie / Bearer 登录校验）。
 * GET /api/admin/faq → { ok, mode, paths, faq, pending, review }；PUT 接受 { faq } / { pending }。
 * 检视队列（review）只读，不提供任何写入途径。
 * 读写路径一律经 features/faq.ts 的 faqPathsFor(baseDir, dataMode(env))：
 * 隔离模式（默认）读写 data/smbot-dev/ 下副本，绝不写现网 data/FAQ.md / data/FAQ_pending.md；
 * 副本缺失时 GET 的 faq 只读回退现网内容（对齐 FaqService.loadAllKb），pending/review 不回退。
 */
import { existsSync, readFileSync } from "node:fs"
import type { FastifyInstance } from "fastify"
import { atomicWriteText } from "../config/loader.js"
import { dataMode } from "../paths.js"
import { faqPathsFor, type ReviewItem } from "../features/faq.js"
import type { AdminDeps } from "./routes.js"

function readText(file: string): string {
  return existsSync(file) ? readFileSync(file, "utf8") : ""
}

function loadJsonArray(file: string): ReviewItem[] {
  if (!existsSync(file)) return []
  try {
    const data: unknown = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
    return Array.isArray(data) ? (data as ReviewItem[]) : []
  } catch {
    return []
  }
}

export async function registerFaqRoutes(app: FastifyInstance, deps: AdminDeps): Promise<void> {
  const paths = () => faqPathsFor(deps.baseDir, dataMode(deps.env ?? process.env))

  app.get("/api/admin/faq", async () => {
    const mode = dataMode(deps.env ?? process.env)
    const p = paths()
    // 隔离模式下副本缺失时只读回退现网 FAQ（与 FaqService.loadAllKb 一致，不复制不写入）。
    const faq = existsSync(p.faq)
      ? readText(p.faq)
      : mode === "isolated" && p.productionFaq
        ? readText(p.productionFaq)
        : ""
    return {
      ok: true,
      mode,
      paths: { faq: p.faq, pending: p.pending, review: p.review },
      faq,
      pending: readText(p.pending),
      review: loadJsonArray(p.review),
    }
  })

  app.put("/api/admin/faq", async (req, reply) => {
    const body = (req.body ?? {}) as { faq?: unknown; pending?: unknown }
    if (body.faq === undefined && body.pending === undefined) {
      return reply.code(400).send({ ok: false, error: "需要 faq 或 pending（字符串）" })
    }
    if (body.faq !== undefined && typeof body.faq !== "string") {
      return reply.code(400).send({ ok: false, error: "faq 必须是字符串" })
    }
    if (body.pending !== undefined && typeof body.pending !== "string") {
      return reply.code(400).send({ ok: false, error: "pending 必须是字符串" })
    }
    const p = paths()
    const written: string[] = []
    try {
      // atomicWriteText 原子写入（临时文件 + rename），并确保父目录存在（隔离模式副本目录缺失时先 mkdir）。
      if (body.faq !== undefined) { atomicWriteText(p.faq, body.faq); written.push("faq") }
      if (body.pending !== undefined) { atomicWriteText(p.pending, body.pending); written.push("pending") }
    } catch (e) {
      return reply.code(400).send({ ok: false, error: (e as Error).message })
    }
    return { ok: true, written }
  })
}
