import { execFile } from "node:child_process"
import { isIP } from "node:net"

// A LaunchAgent usually has no shell proxy variables. Read the current service
// for each launch. Never persist proxy credentials or execute PAC programs.
export function systemProxy() {
  return new Promise<string>(resolve => {
    execFile("/usr/sbin/scutil", ["--proxy"], { timeout: 1200, maxBuffer: 64 * 1024 },
      (error, stdout) => resolve(error ? "" : stdout))
  })
}

export function macProxyEnv(source: NodeJS.ProcessEnv, settings: string) {
  const env: Record<string, string> = {}
  const set = (name: string, value: string) => { env[name] = env[name.toLowerCase()] = value }
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
    const explicit = source[name.toLowerCase()] ?? source[name]
    if (explicit !== undefined) set(name, explicit)
  }

  const exceptions = new Set(["localhost", "127.0.0.1", "::1", "[::1]"])
  const bypass = source.no_proxy ?? source.NO_PROXY
  if (bypass) for (const host of bypass.split(",")) if (host.trim()) exceptions.add(host.trim())

  const fields = new Map<string, string>()
  for (const line of settings.split("\n")) {
    const entry = /^\s*([A-Za-z]+)\s+:\s+(\S+)\s*$/.exec(line)
    if (entry) fields.set(entry[1]!, entry[2]!)
  }
  if (!Object.keys(env).length && fields.get("ProxyAutoConfigEnable") !== "1" &&
      fields.get("ProxyAutoDiscoveryEnable") !== "1") {
    for (const type of ["HTTP", "HTTPS", "SOCKS"]) {
      if (fields.get(type + "Enable") !== "1" || (type === "SOCKS" && Object.keys(env).length)) continue
      const host = fields.get(type + "Proxy")
      const port = fields.get(type + "Port")
      if (!host || !port || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) continue
      const ipv6 = isIP(host) === 6
      if (!ipv6 && !/^[a-z0-9][a-z0-9.-]*$/i.test(host)) continue
      const socks = type === "SOCKS"
      set(socks ? "ALL_PROXY" : type + "_PROXY", (socks ? "socks5h://" : "http://") +
        (ipv6 ? "[" + host + "]" : host) + ":" + port)
    }
    const list = /ExceptionsList\s+:\s+<array>\s*\{([^}]*)\}/.exec(settings)?.[1] ?? ""
    if (bypass === undefined) for (const line of list.split("\n")) {
      const host = /^\s*\d+\s+:\s+((?:\*\.)?[a-z0-9.:-]+(?:\/\d+)?)\s*$/i.exec(line)?.[1]
      if (host) exceptions.add(host.replace(/^\*\./, "."))
    }
  }
  set("NO_PROXY", [...exceptions].join(","))
  return env
}
