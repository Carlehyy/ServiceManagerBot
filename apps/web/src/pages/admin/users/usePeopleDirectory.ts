/**
 * 按工号批量解析姓名 / 部门（仅展示用，不写回策略）：名单变化时调用目录批量解析接口（每批最多 500 个）。
 * 解析逻辑在 PeopleDirectoryResolver（纯逻辑，离线单测覆盖），这里只负责接上 React。
 *
 * 降级口径：
 * - 目录不可用（未登录、Cookie 失效、服务端 503）→ 回落为只显示工号，给出重试与登录入口；期间不自动重试，
 *   避免每次编辑名单都打一次注定失败的请求；
 * - 旧实例没有该接口（404）→ 记住「不支持」，静默回落为只显示工号；
 * - 已解析到的结果留在内存缓存里，名单增删时不丢已查到的姓名；查无此人限时负缓存，到期才补查；
 * - 缓存只属于本组件实例（挂在 ref 上），卸载或退出登录即丢弃。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { lookupPushAccounts, type PushEmployee } from '../push/pushApi'
import { PeopleDirectoryResolver, idlePeopleDirectory, type PeopleDirectoryState, type PeopleDirectoryStatus } from './peopleDirectoryResolver'

export type { PeopleDirectoryState, PeopleDirectoryStatus }

export function usePeopleDirectory(accounts: readonly string[]) {
  const key = accounts.join('\n')
  const [state, setState] = useState<PeopleDirectoryState>(idlePeopleDirectory)
  const [version, setVersion] = useState(0)
  const resolver = useRef<PeopleDirectoryResolver | null>(null)
  if (resolver.current === null) resolver.current = new PeopleDirectoryResolver({ lookup: lookupPushAccounts, onChange: setState })
  const current = resolver.current

  useEffect(() => { current.resolve(key) }, [current, key, version])
  // 卸载即取消在途请求；开发态 StrictMode 重新挂载后会重新评估。
  useEffect(() => () => current.cancel(), [current])

  /** 人工重试（目录恢复或登录成功后）：清掉失败锁与限时负缓存，只补查未解析的工号。 */
  const refresh = useCallback(() => {
    current.refresh()
    setVersion(value => value + 1)
  }, [current])

  /** 登记已在别处查到的人（如添加弹窗的检索结果）：名单里已有的人立即显示新姓名，之后无需再查。 */
  const remember = useCallback((employees: readonly PushEmployee[]) => { current.remember(employees) }, [current])

  return { ...state, refresh, remember }
}
