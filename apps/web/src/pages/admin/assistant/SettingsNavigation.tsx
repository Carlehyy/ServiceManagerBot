import { Fragment, useLayoutEffect, useRef } from 'react'
import { BookOpen, Brain, ChartNoAxesColumn, Lightbulb, MessagesSquare, Settings, SquarePen } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'

const groups = [
  { label: '助理偏好', items: [
    { id: 'general', label: '常规设置', icon: Settings },
    { id: 'chat', label: '团队私聊', icon: MessagesSquare },
  ] },
  { label: '个性化', items: [
    { id: 'memory', label: '长期记忆', icon: Brain },
    { id: 'skill', label: '个人技能', icon: SquarePen },
  ] },
  { label: '学习管理', items: [
    { id: 'reflection', label: '自主反思', icon: Lightbulb },
    { id: 'learned', label: '已学技能', icon: BookOpen },
    { id: 'results', label: '学习效果', icon: ChartNoAxesColumn },
  ] },
] as const

export const sections = groups.flatMap(group => [...group.items])
export const sectionIds = sections.map(item => item.id)
export type SectionId = typeof sectionIds[number]

export function SettingsNavigation({ section, dirty = [] }: { section: SectionId; dirty?: SectionId[] }) {
  const nav = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    nav.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [section])

  return <nav ref={nav} aria-label="超级助理设置" className="flex min-w-0 shrink-0 flex-wrap gap-1 overflow-auto border-b p-2 @3xl/assistant:flex-nowrap @3xl/assistant:w-48 @3xl/assistant:flex-col @3xl/assistant:gap-3 @3xl/assistant:border-r @3xl/assistant:border-b-0 @3xl/assistant:py-4">
    {groups.map(({ label, items }, index) => <Fragment key={label}>
      {index > 0 && <Separator className="hidden @3xl/assistant:block" />}
      <div role="group" aria-label={label} className="contents shrink-0 gap-1 @3xl/assistant:flex @3xl/assistant:flex-col">
        <span aria-hidden="true" className="hidden px-2 pb-1 text-xs font-medium text-muted-foreground @3xl/assistant:block">{label}</span>
        {items.map(({ id, label, icon: Icon }) =>
          <Button key={id} asChild size="sm" variant={section === id ? 'secondary' : 'ghost'} className="justify-start @3xl/assistant:gap-2">
            <a href={'#' + id} aria-current={section === id ? 'location' : undefined}>
              <Icon aria-hidden="true" data-icon="inline-start" />{label}
              {dirty.includes(id) && <span role="img" aria-label="未保存" className="size-1.5 shrink-0 rounded-full bg-primary @3xl/assistant:ml-auto" />}
            </a>
          </Button>)}
      </div>
    </Fragment>)}
  </nav>
}
