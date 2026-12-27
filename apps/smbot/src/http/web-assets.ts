import fastifyStatic from "@fastify/static"
import type { FastifyInstance } from "fastify"
import path from "node:path"

export async function registerWebAssets(app: FastifyInstance, root: string) {
  await app.register(fastifyStatic, {
    root, prefix: "/", preCompressed: true,
    setHeaders(reply, file) {
      // 仅 Vite 输出的内容哈希资源可以跨发布复用。入口 HTML 必须重新验证。
      if (path.basename(path.dirname(file)) === "assets" && /-[\w-]{8}\.(?:m?js|css|woff2)(?:\.(?:gz|br))?$/.test(file)) {
        reply.header("cache-control", "public, max-age=31536000, immutable")
      }
    },
  })
}
