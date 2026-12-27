import { useState } from 'react'
import {
  BookOpen,
  Circle,
  Diamond,
  Frame as FrameIcon,
  Maximize2,
  Search,
  Square,
  StickyNote,
  Type,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { IconTile } from '@/components/reui/icon-tile'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Empty, EmptyTitle } from '@/components/ui/empty'
import { boardRows, type boardIndex, type BoardItem } from './boardIndex'

const assets = [
  ['便签', StickyNote, 'sticky'],
  ['文本', Type, 'text'],
  ['矩形', Square, 'rectangle'],
  ['判断', Diamond, 'diamond'],
  ['圆形', Circle, 'ellipse'],
  ['框架', FrameIcon, 'frame'],
] as const
export type Asset = (typeof assets)[number][2]

type PanelProps = {
  index: ReturnType<typeof boardIndex>
  visit: (id?: string) => void
  current?: string
  insert?: (asset: Asset | 'library') => void
  outline?: boolean
}

function Row({
  item,
  current,
  visit,
  recent,
}: Pick<PanelProps, 'current' | 'visit'> & { item: BoardItem; recent?: boolean }) {
  const Icon = item.frame ? FrameIcon : Type
  return (
    <Button
      type="button"
      variant={current === item.id ? 'secondary' : 'ghost'}
      className="h-auto min-h-12 w-full justify-start gap-3 whitespace-normal"
      onClick={() => visit(item.id)}
    >
      <IconTile variant="frame" size="sm">
        <Icon />
      </IconTile>
      <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
        <span className="w-full truncate text-left">{item.label}</span>
        <span className="text-xs font-normal text-muted-foreground">
          {recent && Number.isFinite(item.updated)
            ? new Date(item.updated).toLocaleString('zh-CN')
            : item.frame
              ? item.count + ' 个对象'
              : '文字'}
        </span>
      </span>
    </Button>
  )
}

export function BoardPanel({ index, visit, current, insert, outline }: PanelProps) {
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState('frames')
  const items = outline
    ? [...index.frames, ...index.labels].filter((i) => i.label.toLowerCase().includes(query.toLowerCase().trim()))
    : boardRows(index, query)
  const recent = [...index.frames, ...index.labels].sort((a, b) => b.updated - a.updated).slice(0, 30)
  function rows(entries: BoardItem[], time = false) {
    return entries.length ? (
      entries.map((item) => <Row key={item.id} item={item} current={current} visit={visit} recent={time} />)
    ) : (
      <Empty>
        <EmptyTitle>{query && !time ? '没有找到匹配的内容' : '暂无框架或文字'}</EmptyTitle>
      </Empty>
    )
  }
  const list = (
    <>
      <div className="shrink-0">
        <InputGroup>
          <InputGroupInput
            type="search"
            aria-label="搜索白板"
            placeholder="搜索白板"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <InputGroupAddon>
            <Search aria-hidden />
          </InputGroupAddon>
        </InputGroup>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {!query && (
          <Button
            type="button"
            variant={current ? 'ghost' : 'secondary'}
            className="h-auto min-h-12 w-full justify-start gap-3 whitespace-normal"
            onClick={() => visit()}
          >
            <IconTile variant="frame" size="sm">
              <Maximize2 />
            </IconTile>
            <span className="flex min-w-0 flex-col items-start gap-0.5">
              整个白板
              <span className="text-xs font-normal text-muted-foreground">
                {index.frames.length} 个框架 · {index.count} 个对象
              </span>
            </span>
          </Button>
        )}
        {rows(items)}
      </div>
    </>
  )
  if (outline)
    return (
      <section aria-label="白板大纲" className="mx-auto flex min-h-0 flex-1 w-full max-w-2xl flex-col gap-3 p-5">
        {list}
      </section>
    )
  return (
    <Tabs className="h-full min-h-0 gap-3" value={tab} onValueChange={setTab}>
      <TabsList className="w-full shrink-0" aria-label="白板面板">
        <TabsTrigger value="frames">导航</TabsTrigger>
        {insert && <TabsTrigger value="library">素材库</TabsTrigger>}
        <TabsTrigger value="history">最近修改</TabsTrigger>
      </TabsList>
      <TabsContent value="frames" className="flex min-h-0 flex-col gap-2">
        {list}
      </TabsContent>
      {insert && (
        <TabsContent value="library" className="min-h-0 overflow-y-auto">
          <div className="grid grid-cols-2 gap-2">
            {assets.map(([name, Icon, kind]) => (
              <Button type="button" variant="outline" key={kind} onClick={() => insert(kind)}>
                <Icon />
                {name}
              </Button>
            ))}
            <Button type="button" variant="ghost" className="col-span-2" onClick={() => insert('library')}>
              <BookOpen />
              打开绘图素材库
            </Button>
          </div>
        </TabsContent>
      )}
      <TabsContent value="history" className="min-h-0 overflow-y-auto">
        {rows(recent, true)}
      </TabsContent>
    </Tabs>
  )
}
