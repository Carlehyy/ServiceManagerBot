export type DaemonProgress = {
  state: 'offering' | 'transferring' | 'applying' | 'reconnecting'
  version: string
  received?: number
  total?: number
}

export function daemonProgressText({state, version, received, total}: DaemonProgress) {
  const target = 'Daemon ' + version
  if (state === 'offering') return target + ' · 正在准备升级'
  if (state === 'reconnecting') return target + ' · 正在重新连接'
  if (state === 'applying') return target + ' · 正在安装'
  const percent = total && total > 0 && received !== undefined && received >= 0 && received <= total
    ? Math.floor(100 * received / total) + '%' : ''
  return target + ' · 正在传输升级包' + (percent ? ' ' + percent : '')
}
