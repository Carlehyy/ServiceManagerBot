/** 开发期默认端口：绝不占用现网 4080/4081/4082。切换现网时必须显式 SMBOT_ALLOW_PROD_PORTS=1。 */
export const PRODUCTION_PORTS = { ws: 4080, callback: 4081, admin: 4082 } as const

export const DEV_DEFAULT_PORTS = {
  /** 仅当显式 SMBOT_CONNECT_GATEWAY=1 且（非 4080，或已允许生产端口）时才会去连网关。 */
  gatewayWsHint: 4180,
  callback: 4181,
  admin: 4182,
  ui: 3111,
} as const

export interface ListenPorts {
  host: string
  callback: number
  admin: number
  ui: number
  connectGateway: boolean
  wsUrl: string
}

export function allowProductionPorts(env: NodeJS.Dict<string> = process.env): boolean {
  return env.SMBOT_ALLOW_PROD_PORTS === "1" || env.SMBOT_ALLOW_PROD_PORTS === "true"
}

export function resolvePorts(env: NodeJS.Dict<string> = process.env): ListenPorts {
  const host = env.SMBOT_HOST?.trim() || "127.0.0.1"
  const callback = num(env.SMBOT_CALLBACK_PORT, DEV_DEFAULT_PORTS.callback)
  const admin = num(env.SMBOT_ADMIN_PORT, DEV_DEFAULT_PORTS.admin)
  const ui = num(env.SMBOT_UI_PORT, DEV_DEFAULT_PORTS.ui)
  const connectGateway = env.SMBOT_CONNECT_GATEWAY === "1" || env.SMBOT_CONNECT_GATEWAY === "true"
  const wsUrl = env.SMBOT_WS_URL?.trim() || `ws://127.0.0.1:${DEV_DEFAULT_PORTS.gatewayWsHint}`
  assertSafePorts({ host, callback, admin, ui, connectGateway, wsUrl }, env)
  return { host, callback, admin, ui, connectGateway, wsUrl }
}

export function assertSafePorts(p: ListenPorts, env: NodeJS.Dict<string> = process.env): void {
  const allowProd = allowProductionPorts(env)
  for (const port of [p.callback, p.admin, p.ui]) {
    if (port === PRODUCTION_PORTS.ws) {
      throw new Error("拒绝占用网关端口 4080（属于 WeLinkBot）。回调/管理请用 4081/4082 或开发口 4181/4182。")
    }
    if (!allowProd && (port === PRODUCTION_PORTS.callback || port === PRODUCTION_PORTS.admin)) {
      throw new Error(`拒绝占用现网端口 ${port}（4081/4082 属于生产回调/管理口）。开发请用 4181/4182/3111。切换现网时需显式设置 SMBOT_ALLOW_PROD_PORTS=1。`)
    }
  }
  if (p.connectGateway && isProductionWsUrl(p.wsUrl) && !allowProd) {
    throw new Error(
      "拒绝连接到现网 WeLink 网关 4080：同 appid 只能有一个 WS 连接，连上会挤掉仍在运行的进程。开发请关闭 SMBOT_CONNECT_GATEWAY；切换现网时需同时设置 SMBOT_ALLOW_PROD_PORTS=1 与 SMBOT_CONNECT_GATEWAY=1。",
    )
  }
}

export function isProductionWsUrl(url: string): boolean {
  try {
    const u = new URL(url)
    const port = u.port ? Number(u.port) : (u.protocol === "wss:" ? 443 : 80)
    const host = u.hostname
    return (host === "127.0.0.1" || host === "localhost" || host === "::1") && port === PRODUCTION_PORTS.ws
  } catch {
    return /:4080\b/.test(url)
  }
}

function num(v: string | undefined, fallback: number): number {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback
}
