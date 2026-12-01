import { EventEmitter } from "node:events"
import WebSocket from "ws"
import { log } from "../logger.js"
import { allowProductionPorts, isProductionWsUrl } from "../config/ports.js"
import { authFrame, type ActionFrame } from "./protocol.js"

export interface GatewayClientOptions {
  url: string
  secret: string
  connect: boolean
  /** 仅切换现网时为 true；默认仍拒绝连 4080。 */
  allowProductionWs?: boolean
}

/**
 * 网关适配。默认不连接。禁止指向现网 4080。
 * 开发期不要调用 startWeLinkBot / 不要接管已有进程。
 */
export class GatewayClient extends EventEmitter {
  private ws: WebSocket | null = null
  authenticated = false
  private pending = new Map<string, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>()

  constructor(private opts: GatewayClientOptions) {
    super()
  }

  async connect(): Promise<void> {
    if (!this.opts.connect) {
      log("网关", "开发模式：不连接 WeLink 网关（未设置 SMBOT_CONNECT_GATEWAY=1）")
      return
    }
    if (isProductionWsUrl(this.opts.url)) {
      const allowed = this.opts.allowProductionWs ?? allowProductionPorts()
      if (!allowed) {
        throw new Error("拒绝连接现网 4080：切换现网时需同时设置 SMBOT_ALLOW_PROD_PORTS=1 与 SMBOT_CONNECT_GATEWAY=1。")
      }
    }
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.opts.url)
      this.ws = ws
      const timer = setTimeout(() => reject(new Error("网关连接超时")), 5000)
      ws.once("open", () => {
        ws.send(JSON.stringify(authFrame(this.opts.secret)))
      })
      ws.on("message", (data) => {
        try {
          const msg = JSON.parse(String(data)) as { type?: string }
          // 认证确认帧（协议已知：AuthFrame.type === "auth"）：只用于握手状态，
          // 绝不向下游监听方分发（下游只会收到业务报文）。
          if (msg.type === "auth") {
            if (!this.authenticated) {
              this.authenticated = true
              clearTimeout(timer)
              log("网关", `已认证 ${this.opts.url}`)
              resolve()
            }
            return
          }
          // 未认证：一律不分发给监听方（fail closed，也不解析 req_id 应答）。
          if (!this.authenticated) {
            log("网关", "未认证报文已忽略（不分发）")
            return
          }
          const rec = msg as { type?: string; req_id?: string; reqId?: string; result?: unknown }
          const rid = String(rec.req_id || rec.reqId || "")
          if (rid && this.pending.has(rid)) {
            this.pending.get(rid)!.resolve(rec as Record<string, unknown>)
            this.pending.delete(rid)
          }
          this.emit("message", msg)
        } catch (e) {
          log("网关", `报文解析失败: ${e}`)
        }
      })
      ws.once("error", (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })
  }

  async sendAction(frame: ActionFrame): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("网关未连接")
    }
    this.ws.send(JSON.stringify(frame))
  }

  /** 发送带 req_id 的 action 并等待响应；超时抛错。 */
  waitAction(reqId: string, timeoutSec = 60): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(reqId); reject(new Error("action timeout")) }, timeoutSec * 1000)
      this.pending.set(reqId, { resolve: (v) => { clearTimeout(timer); resolve(v) }, reject })
    })
  }

  get connected(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN)
  }

  close(): void {
    this.ws?.close()
    this.ws = null
    this.authenticated = false
  }
}
