import { useLayoutEffect, useRef, useState } from 'react'
import { BookCheck, Flame } from 'lucide-react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { parseHashTab, useHashTabs } from '@/hooks/use-hash-tabs'
import { cn } from '@/lib/utils'
import { BestPracticesPanel, PracticeActions, useBestPracticesRoute } from './best-practices/BestPracticesPanel'
import { TeamNews } from './hot-topics/TeamNews'

/**
 * 开放社区（/community）：页内标签切换热点话题与优秀实践。
 * 不配侧栏二级菜单，也不设页头：页面名已在顶栏面包屑里，页内只给读屏软件留一个一级标题。
 * 标签 id 同时是地址栏锚点（如 /community#best-practices）；优秀实践里还有页内子地址（如 #best-practices/mine），
 * 同样选中这个标签，操作区和正文共用同一条子路由。
 * 热点话题展示动态列表，优秀实践是大家写帖子、看帖子的地方。
 * 意见反馈已改为账户菜单里的弹窗（见 components/FeedbackDialog.tsx），旧 #feedback 深链落到默认标签。
 */
/**
 * 标签图标的身份色按模块区分。项目约定页面里不写调色板色号，也不自行写深色变体，
 * 所以取主题里现成的语义色，并按约定写成深浅色成对（浅色用 -foreground，深色用裸色）。
 */
const COMMUNITY_TABS = [
  { id: 'hot-topics', label: '热点话题', compact: '热点', icon: Flame, tone: 'text-warning-foreground dark:text-warning' },
  { id: 'best-practices', label: '优秀实践', compact: '实践', icon: BookCheck, tone: 'text-success-foreground dark:text-success' },
] as const

type CommunityTabId = (typeof COMMUNITY_TABS)[number]['id']
const TAB_IDS: readonly CommunityTabId[] = COMMUNITY_TABS.map(tab => tab.id)
const DEFAULT_TAB: CommunityTabId = COMMUNITY_TABS[0].id

/**
 * 切换只改变面板的不透明度，保持顶栏和正文的起点不动。
 * 只在第一次切换标签之后才挂到面板上（见组件里的 switched），首次进入不播：内容随页面入场一起出现。
 * 系统开启「减少动效」时只留 150ms 淡入：全局的减少动效规则会把动画一律压成即时，
 * 这里只对这块面板放行不带位移的淡入，切换仍有反馈。
 * transition-none：给动画传时长和曲线的类会顺手打开「所有属性都过渡」，这里关掉，只留动画。
 */
export const TAB_PANEL_REVEAL = [
  'data-active:animate-in data-active:fade-in-0',
  'duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] transition-none',
  'motion-reduce:[animation-duration:150ms]!',
].join(' ')

export function CommunityPage() {
  const [tab, selectTab] = useHashTabs(TAB_IDS, DEFAULT_TAB)
  const practice = useBestPracticesRoute()
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null)
  const [newsToolbar, setNewsToolbar] = useState<HTMLDivElement | null>(null)
  const directory = ['list', 'mine', 'saved', 'savedFiles', 'materials'].includes(practice.view)
  // 首次进入面板不带动画类；标签一旦变过（点击、后退、侧栏回到默认标签都算），此后进来的面板都播揭示动效。
  const [initialTab] = useState(tab)
  const [switched, setSwitched] = useState(false)
  if (!switched && tab !== initialTab) setSwitched(true)
  // 切换标签即切换内容：内容区回到顶部，不让上一个标签的滚动位置带过来；首次进入交给壳层。
  const entered = useRef(false)
  useLayoutEffect(() => {
    if (!entered.current) {
      entered.current = true
      return
    }
    document.getElementById('admin-main')?.scrollTo({ top: 0 })
  }, [tab])

  return <>
    <h1 className="sr-only">开放社区</h1>
    <Tabs
      value={tab}
      onValueChange={value => selectTab(parseHashTab(`#${value}`, TAB_IDS, DEFAULT_TAB))}
      className="mx-auto w-full min-w-0 max-w-[74rem] gap-4 @container/community"
    >
      <div className={cn('flex min-w-0 items-center gap-2', tab === 'hot-topics' ? 'flex-wrap' : 'justify-between')}>
        <TabsList aria-label="开放社区模块" className="shrink-0">
          {COMMUNITY_TABS.map(({ id, label, compact, icon: Icon, tone }) => <TabsTrigger key={id} value={id} aria-label={label} className="group/trigger">
            {/* 图标色按模块区分；未选中时略淡，选中后恢复。图标只是装饰，文字已经说明是哪个标签。 */}
            <Icon data-icon="inline-start" aria-hidden="true" className={cn('hidden @min-[25rem]/community:block opacity-70 group-data-[state=active]/trigger:opacity-100', tone)} />
            <span className="hidden @min-[21rem]/community:inline">{label}</span>
            <span className="@min-[21rem]/community:hidden">{compact}</span>
          </TabsTrigger>)}
        </TabsList>
        {tab === 'hot-topics' && <div ref={setNewsToolbar} className="contents" />}
        {tab === 'best-practices' && directory && <PracticeActions view={practice.view === 'savedFiles' ? 'saved' : practice.view} />}
        {tab === 'best-practices' && !directory && (
          <div
            ref={setToolbarHost}
            role="group"
            aria-label={practice.view === 'post' ? '案例操作' : '编辑操作'}
            className="flex min-w-0 justify-end"
          />
        )}
      </div>
      <TabsContent value="hot-topics" className={cn(switched && TAB_PANEL_REVEAL)}>
        <TeamNews toolbarHost={newsToolbar} />
      </TabsContent>
      <TabsContent value="best-practices" className={cn(switched && TAB_PANEL_REVEAL)}>
        <BestPracticesPanel route={practice} toolbarHost={toolbarHost} />
      </TabsContent>
    </Tabs>
  </>
}
