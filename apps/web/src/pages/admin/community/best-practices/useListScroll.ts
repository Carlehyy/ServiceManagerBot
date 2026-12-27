import { useLayoutEffect, type MutableRefObject } from 'react'
import type { PostListScope } from './PostListPanel'

type Scope = PostListScope | 'materials' | 'savedFiles'
export type ListScroll = { scope: Scope; top: number }
export type ScrollMemory = MutableRefObject<ListScroll | null>

/** 只保留最近一个列表的位置。跨列表切换从顶部开始，返回同一列表等数据撑开后再复位。 */
export function useListScroll(memory: ScrollMemory | undefined, scope: Scope, ready: boolean) {
  useLayoutEffect(() => {
    if (!memory) return
    if (memory.current?.scope !== scope) memory.current = null
    const main = document.getElementById('admin-main')
    if (!main || !ready) return
    if (memory.current) main.scrollTo({ top: memory.current.top })
    return () => {
      memory.current = { scope, top: main.scrollTop }
    }
  }, [memory, scope, ready])
}
