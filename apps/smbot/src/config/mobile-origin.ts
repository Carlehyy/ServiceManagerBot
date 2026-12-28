/** 只接受独立 HTTPS 域名入口。手机无法用桌面回环或局域网地址从外网登录。 */
export function mobileOrigin(value: string): string | null {
  if (!/^https:\/\/[^/\\?#@\s]+\/?$/i.test(value)) return null
  try {
    const { hostname, origin, port } = new URL(value)
    const labels = hostname.split(".")
    if (port === "0" || hostname.length > 253 || labels.length < 2 ||
        labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        /\.(?:\d+|localhost|local|internal|lan|home|invalid)$/.test(hostname)) return null
    return origin
  } catch {
    return null
  }
}
