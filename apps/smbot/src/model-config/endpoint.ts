import { BlockList, isIPv4 } from "node:net"

const blocked = new BlockList()
for (const [address, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
  ["168.63.129.16", 32],
] as const)
  blocked.addSubnet(address, bits)

export const publicAddress = (ip: string) => isIPv4(ip) && !blocked.check(ip)

export function supportedEndpoint(endpoint: string) {
  const url = URL.parse(endpoint)
  if (!url) return false
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    /[?#\\]/.test(endpoint) ||
    !url.hostname.includes(".") || /(?:^|\.)(?:localhost|local)\.?$/i.test(url.hostname) ||
    url.hostname.includes(":") ||
    (isIPv4(url.hostname) && !publicAddress(url.hostname))
  )
    return false
  return true
}
