/**
 * 每有效密钥的 MCP 请求限流（默认 20 次/分，滑动窗口，内存实现）。
 *
 * 只统计通过密钥鉴权的 POST /mcp/message-push 请求；无状态单进程部署下内存窗口足够。
 */
export class McpRateLimiter {
  private readonly hits = new Map<string, number[]>()

  constructor(
    private readonly limit = 20,
    private readonly windowMs = 60_000,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** 记录一次命中；返回 0 表示放行，否则返回需要等待的秒数（本次不计数）。 */
  hit(key: string): number {
    const now = this.now()
    const window = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs)
    if (window.length >= this.limit) {
      const retryAfterMs = window[0]! + this.windowMs - now
      this.hits.set(key, window)
      return Math.max(1, Math.ceil(retryAfterMs / 1000))
    }
    window.push(now)
    this.hits.set(key, window)
    return 0
  }
}
