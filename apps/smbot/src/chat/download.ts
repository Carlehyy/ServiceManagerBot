/** 网关附件下载（对拍 wsbot.download_file）。未连网关时安全降级返回空路径。 */
import { existsSync, statSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { downloadFileAction } from "../gateway/protocol.js"
import type { GatewayClient } from "../gateway/client.js"
import { log } from "../logger.js"

export type Downloader = (umUrl: string, accessCode: string, filename: string) => Promise<string>

export function gatewayDownloader(gw: GatewayClient): Downloader {
  return async (umUrl, accessCode, filename) => {
    if (!gw.connected) {
      log("消息", "附件下载跳过：未连接网关（开发期安全降级）")
      return ""
    }
    const reqId = randomUUID().replaceAll("-", "")
    const wait = gw.waitAction(reqId, 60)
    try {
      await gw.sendAction(downloadFileAction(umUrl, accessCode, filename, reqId))
    } catch (e) {
      log("消息", `附件下载发送失败: ${String(e)}`)
      return ""
    }
    try {
      const result = await wait
      const local = String((result as { result?: unknown }).result ?? "")
      if (!local) return ""
      for (let i = 0; i < 150; i++) {
        try { if (existsSync(local) && statSync(local).size > 0) break } catch { /* still writing */ }
        await new Promise((r) => setTimeout(r, 100))
      }
      return local
    } catch {
      log("消息", "下载文件超时（60s 内未收到 WeLinkBot 响应）")
      return ""
    }
  }
}
