/**
 * 「优秀实践」标签的内容：按地址栏里标签后面的子地址决定显示哪个视图
 * （列表、我的帖子、写帖子、阅读、编辑），见 bestPracticesRoute.ts。
 * 这些地址可以刷新、分享，前进后退照常可用；切换视图时内容区回到顶部。
 */
import { useEffect, useRef, useState } from 'react'
import { subscribeHashChange } from '@/hooks/use-hash-tabs'
import { parseBestPracticesRoute, type BestPracticesRoute } from './bestPracticesRoute'
import { PostDetail } from './PostDetail'
import { PostEditorPage } from './PostEditorPage'
import { PostListPanel } from './PostListPanel'

const routeKey = (route: BestPracticesRoute) => JSON.stringify(route)

export function BestPracticesPanel() {
  const [route, setRoute] = useState<BestPracticesRoute>(() =>
    typeof window === 'undefined' ? { view: 'list' } : parseBestPracticesRoute(window.location.hash) ?? { view: 'list' })
  // 标签保持选中不变，子地址变化只换这里的内容。
  useEffect(() => subscribeHashChange(hash => {
    setRoute(parseBestPracticesRoute(hash) ?? { view: 'list' })
  }), [])

  // 切换视图时内容区回到顶部，不让上一个视图的滚动位置带过来；首次进入交给壳层。
  const entered = useRef(false)
  const key = routeKey(route)
  useEffect(() => {
    if (!entered.current) {
      entered.current = true
      return
    }
    document.getElementById('admin-main')?.scrollTo({ top: 0 })
  }, [key])

  switch (route.view) {
    case 'mine': return <PostListPanel key="mine" scope="mine" />
    case 'new': return <PostEditorPage key="new" postId={null} />
    case 'post': return <PostDetail key={route.id} id={route.id} />
    case 'edit': return <PostEditorPage key={`edit-${route.id}`} postId={route.id} />
    default: return <PostListPanel key="all" scope="all" />
  }
}
