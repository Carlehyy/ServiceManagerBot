/**
 * 「优秀实践」标签的内容：按地址栏里标签后面的子地址决定显示哪个视图
 * （列表、我的帖子、写帖子、阅读、编辑），见 bestPracticesRoute.ts。
 * 这些地址可以刷新、分享，前进后退照常可用；切换视图时内容区回到顶部。
 */
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Bookmark, BookOpen, NotebookPen, PenLine } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { subscribeHashChange } from '@/hooks/use-hash-tabs'
import {
  bestPracticesHash,
  LIST_HASH,
  MINE_HASH,
  NEW_POST_HASH,
  parseBestPracticesRoute,
  type BestPracticesRoute,
} from './bestPracticesRoute'
import type { ListScroll } from './useListScroll'
import { MaterialsPage, type MaterialQuery } from './MaterialsPage'
import { PostDetail } from './PostDetail'
import { Spinner } from '@/components/spinner'
import { PostListPanel, type ListPosition, type PostListScope } from './PostListPanel'

// 只在写帖、编辑或撰写周报时加载富文本编辑器。
const PostEditorPage = lazy(() => import('./PostEditorPage').then(m => ({ default: m.PostEditorPage })))

const routeKey = (route: BestPracticesRoute) => JSON.stringify(route)

export function useBestPracticesRoute() {
  const [route, setRoute] = useState<BestPracticesRoute>(() =>
    typeof window === 'undefined' ? { view: 'list' } : (parseBestPracticesRoute(window.location.hash) ?? { view: 'list' }),
  )
  // 标签保持选中不变，子地址变化只换这里的内容。
  useEffect(
    () =>
      subscribeHashChange((hash) => {
        setRoute(parseBestPracticesRoute(hash) ?? { view: 'list' })
      }),
    [],
  )

  return route
}

export function PracticeActions({ view }: { view: BestPracticesRoute['view'] }) {
  const destinations = [
    { view: 'list', href: LIST_HASH, label: '全部实践', icon: BookOpen },
    { view: 'saved', href: bestPracticesHash({ view: 'saved' }), label: '我的收藏', icon: Bookmark },
    { view: 'mine', href: MINE_HASH, label: '我的创作', icon: NotebookPen },
  ]
  return (
    <nav aria-label="帖子范围" className="ms-auto flex items-center gap-0 @min-[24rem]/community:gap-1 @min-[40rem]/community:gap-2">
      {destinations.map(({ view: target, href, label, icon: Icon }) => (
        <Button key={href} variant={target === view ? 'secondary' : 'ghost'} asChild>
          <a href={href} title={label} aria-label={label} aria-current={target === view ? 'page' : undefined}>
            <Icon data-icon="inline-start" />
            <span className="hidden @min-[40rem]/community:inline">{label}</span>
          </a>
        </Button>
      ))}
      <Button asChild>
        <a href={NEW_POST_HASH} aria-label="分享案例">
          <PenLine data-icon="inline-start" />
          <span className="hidden @min-[27rem]/community:inline">分享案例</span>
          <span className="hidden @min-[24rem]/community:inline @min-[27rem]/community:hidden">分享</span>
        </a>
      </Button>
    </nav>
  )
}

export function BestPracticesPanel({ route, toolbarHost }: { route: BestPracticesRoute; toolbarHost?: HTMLElement | null }) {
  // 切换视图时内容区回到顶部，不让上一个视图的滚动位置带过来；首次进入交给壳层。
  const [memory] = useState<Partial<Record<PostListScope, ListPosition>>>({})
  const scroll = useRef<ListScroll | null>(null)
  const materials = useRef<MaterialQuery | null>(null)
  const savedFiles = useRef<MaterialQuery | null>(null)
  const source = useRef<'list' | 'saved' | 'savedFiles' | 'mine' | 'materials'>('list')
  useEffect(() => {
    if (
      route.view === 'list' ||
      route.view === 'saved' ||
      route.view === 'savedFiles' ||
      route.view === 'mine' ||
      route.view === 'materials'
    )
      source.current = route.view
  }, [route.view])
  const entered = useRef(false)
  const key = routeKey(route)
  useLayoutEffect(() => {
    if (!entered.current) {
      entered.current = true
      return
    }
    document.getElementById('admin-main')?.scrollTo({ top: 0 })
  }, [key])

  switch (route.view) {
    case 'materials':
      return <MaterialsPage scroll={scroll} key="materials" memory={materials} />
    case 'savedFiles':
      return <MaterialsPage scroll={scroll} key="savedFiles" memory={savedFiles} saved />
    case 'saved':
      return <PostListPanel scroll={scroll} memory={memory} key="saved" scope="saved" />
    case 'mine':
      return <PostListPanel scroll={scroll} memory={memory} key="mine" scope="mine" />
    case 'post':
      return <PostDetail toolbarHost={toolbarHost} source={source.current} key={route.id} id={route.id} />
    case 'weekly':
    case 'new':
    case 'edit':
      return <Suspense fallback={<Spinner aria-label={route.view === 'edit' ? '正在加载帖子' : '正在加载编辑器'} />}>
        <PostEditorPage toolbarHost={toolbarHost} key={key} postId={route.view === 'edit' ? route.id : null} weekly={route.view === 'weekly'} />
      </Suspense>
    default:
      return <PostListPanel scroll={scroll} memory={memory} key="all" scope="all" />
  }
}
