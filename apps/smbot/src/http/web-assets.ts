import fastifyStatic from "@fastify/static"
import type { FastifyInstance } from "fastify"
import path from "node:path"

// 仅 Vite 输出的内容哈希资源可以跨发布复用。入口 HTML 必须重新验证，public 目录里按原名拷贝的文件也是。
const HASHED_ASSET = /-[A-Za-z0-9_-]{8}\.(?:m?js|css|png|jpe?g|webp|gif|avif|svg|ico|mp4|webm|woff2?|ttf|otf)(?:\.(?:gz|br))?$/
// 白板字体由构建时整目录拷入，文件名带 excalidraw 自己的 32 位内容哈希；没有哈希的那几个不缓存。
const HASHED_FONT = /[\\/]note-assets[\\/]fonts[\\/][\w-]+[\\/][\w.-]+-[0-9a-f]{32}\.woff2$/

function immutableAsset(file: string): boolean {
  if (path.basename(path.dirname(file)) === "assets") return HASHED_ASSET.test(file)
  return HASHED_FONT.test(file)
}

export async function registerWebAssets(app: FastifyInstance, root: string) {
  await app.register(fastifyStatic, {
    root, prefix: "/", preCompressed: true,
    setHeaders(reply, file) {
      if (immutableAsset(file)) reply.header("cache-control", "public, max-age=31536000, immutable")
    },
  })
}
