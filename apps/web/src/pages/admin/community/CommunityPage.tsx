import { useEffect, useRef, useState } from 'react'
import { BookCheck, Flame, MessageSquareText } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { parseHashTab, useHashTabs } from '@/hooks/use-hash-tabs'
import { ROUTE_ICONS } from '@/lib/nav'
import { cn } from '@/lib/utils'
import { HotTopicsPanel } from './hot-topics/HotTopicsPanel'

/**
 * 开放社区（/community）：页内标签切换热点话题、优秀实践与意见反馈。
 * 不配侧栏二级菜单，也不设页头：页面名已在顶栏面包屑里，页内只给读屏软件留一个一级标题。
 * 标签 id 同时是地址栏锚点（如 /community#feedback），原二级导航的三个地址因此继续可达。
 * 热点话题展示动态列表，优秀实践与意见反馈仍保留建设中的空态。
 */
/**
 * 标签图标的身份色按模块区分。项目约定页面里不写调色板色号，也不自行写深色变体，
 * 所以取主题里现成的三组语义色，并按约定写成深浅色成对（浅色用 -foreground，深色用裸色）。
 */
const COMMUNITY_TABS = [
  { id: 'hot-topics', label: '热点话题', icon: Flame, tone: 'text-warning-foreground dark:text-warning' },
  { id: 'best-practices', label: '优秀实践', icon: BookCheck, tone: 'text-success-foreground dark:text-success' },
  { id: 'feedback', label: '意见反馈', icon: MessageSquareText, tone: 'text-info-foreground dark:text-info' },
] as const

type CommunityTabId = (typeof COMMUNITY_TABS)[number]['id']
const TAB_IDS: readonly CommunityTabId[] = COMMUNITY_TABS.map(tab => tab.id)
const DEFAULT_TAB: CommunityTabId = COMMUNITY_TABS[0].id

/**
 * 切换标签时新面板的揭示动效（ReUI 动效表的「揭示」行）：淡入并上浮 8px，200ms 指数减速。
 * 只在第一次切换标签之后才挂到面板上（见组件里的 switched），首次进入不播：内容随页面入场一起出现。
 * 系统开启「减少动效」时去掉位移，只留 150ms 淡入：全局的减少动效规则会把动画一律压成即时，
 * 这里只对这块面板放行不带位移的淡入，切换仍有反馈。
 * transition-none：给动画传时长和曲线的类会顺手打开「所有属性都过渡」，这里关掉，只留动画。
 */
export const TAB_PANEL_REVEAL = [
  'data-active:animate-in data-active:fade-in-0 motion-safe:data-active:slide-in-from-bottom-2',
  'duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] transition-none',
  'motion-reduce:[animation-duration:150ms]!',
].join(' ')

export function CommunityPage() {
  const [tab, selectTab] = useHashTabs(TAB_IDS, DEFAULT_TAB)
  // 首次进入面板不带动画类；标签一旦变过（点击、后退、侧栏回到默认标签都算），此后进来的面板都播揭示动效。
  const [initialTab] = useState(tab)
  const [switched, setSwitched] = useState(false)
  if (!switched && tab !== initialTab) setSwitched(true)
  // 切换标签即切换内容：内容区回到顶部，不让上一个标签的滚动位置带过来；首次进入交给壳层。
  const entered = useRef(false)
  useEffect(() => {
    if (!entered.current) {
      entered.current = true
      return
    }
    document.getElementById('admin-main')?.scrollTo({ top: 0 })
  }, [tab])

  const PageIcon = ROUTE_ICONS['/community']

  return <>
    <h1 className="sr-only">开放社区</h1>
    <Tabs
      value={tab}
      onValueChange={value => selectTab(parseHashTab(`#${value}`, TAB_IDS, DEFAULT_TAB))}
      className="gap-4"
    >
      <TabsList className="w-full sm:w-fit" aria-label="开放社区模块">
        {COMMUNITY_TABS.map(({ id, label, icon: Icon, tone }) => <TabsTrigger key={id} value={id} className="group/trigger">
          {/* 图标色按模块区分；未选中时略淡，选中后恢复。图标只是装饰，文字已经说明是哪个标签。 */}
          <Icon data-icon="inline-start" aria-hidden="true" className={cn('opacity-70 group-data-[state=active]/trigger:opacity-100', tone)} />{label}
        </TabsTrigger>)}
      </TabsList>
      {COMMUNITY_TABS.map(({ id, label }) => <TabsContent key={id} value={id} className={cn(switched && TAB_PANEL_REVEAL)}>
        {id === 'hot-topics' ? <HotTopicsPanel /> : <EmptyState
          icon={<PageIcon />}
          title="新功能尚未开放"
          desc={`${label}正在建设中，上线后将在此提供。`}
        />}
      </TabsContent>)}
    </Tabs>
  </>
}
