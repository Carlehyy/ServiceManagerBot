import { isPublic, retryableOrigin, OriginWait } from "./transport.js"
import type { Activity, Source } from "./types.js"

const windowSize = 8
const retries = [5, 15, 60]

function history(last?: Activity): boolean[] {
  return Array.isArray(last?.feedResults) ? last.feedResults.slice(-windowSize) : []
}

function unstable(results: boolean[]) {
  return results.length === windowSize && results.filter(Boolean).length <= windowSize / 2
}

// Tie-break only. This list is never used for address validation or authentication.
const domesticHosts = new Set([
  "feed.cnblogs.com",
  "www.oschina.net",
  "tech.meituan.com",
  "www.zhangxinxu.com",
  "hellogithub.com",
  "sspai.com",
  "www.appinn.com",
  "www.ithome.com",
  "www.solidot.org",
  "www.leiphone.com",
])

function priority(source: Source, last?: Activity) {
  const results = history(last)
  const failed = results.at(-1) === false || !!last?.retryMinutes
  const hostname = new URL(source.url).hostname
  const local = hostname.endsWith(".cn") || domesticHosts.has(hostname)
  const rate = results.length ? results.filter(Boolean).length / results.length : 1
  return { source, failed: Number(failed), rate, local: Number(local) }
}

export function dueSources(sources: Source[], activity: Record<string, Activity>, now: number) {
  const due = sources.filter((s) => {
    const last = activity[s.id]
    const minutes = isPublic(s) ? (last?.retryMinutes ?? s.interval) : s.interval
    return s.enabled && (!last || now - last.at >= minutes * 60000)
  })
  // Keep the original slots for internal and credentialed sources.
  const queue = due
    .filter(isPublic)
    .map((s) => priority(s, activity[s.id]))
    .sort((a, b) => a.failed - b.failed || b.rate - a.rate || b.local - a.local)
  let index = 0
  return due.map((s) => (isPublic(s) ? queue[index++]!.source : s))
}

export function recordFeed(
  source: Source,
  last: Activity | undefined,
  result: Activity,
  readable: boolean,
  error: unknown,
  automatic: boolean,
) {
  if (!isPublic(source)) return
  const results = history(last).slice(1 - windowSize)
  results.push(readable)
  result.feedResults = results
  if (readable) {
    if (last?.retryMinutes) result.message += "，信源已恢复"
    return
  }

  const failures = results.length - results.lastIndexOf(true) - 1
  const retry = retries[failures - 1]
  const temporary = retryableOrigin(error)
  if (temporary) result.message = "公网来源暂时不可用，保留上次内容"
  if (retry === undefined || unstable(results)) {
    // Probe by fetching the feed normally, so recovery never needs a second request.
    const step = Math.max(0, failures - retries.length - 1)
    result.retryMinutes = Math.min(1440, Math.max(120, source.interval * 2) * 2 ** step)
  } else if (temporary) {
    result.retryMinutes = Math.min(source.interval, retry)
  }
  if (error instanceof OriginWait) {
    result.retryMinutes = Math.max(result.retryMinutes ?? source.interval, error.minutes)
  }
  if (automatic && result.retryMinutes) {
    const action = result.retryMinutes > source.interval ? "，已降频，" : "，"
    result.message += action + result.retryMinutes + " 分钟后自动探测"
  }
}
