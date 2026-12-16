import { useMemo, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { ChevronDown, ClipboardList, FolderOpen, GraduationCap, Network, Search, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { EmptyState } from '@/components/layout'
import { cn } from '@/lib/utils'
import { WORK } from '../data'
import type { WorkCategory, WorkFacts } from '../data/types'
import { filterWork, type WorkFilterHit } from '../filter'
import { categoryItemCount, workBackRefs, type SubcategoryRef } from '../links'
import { FLASH_CLASS, Highlight, PendingNote, RefChip, SectionHeader, SourceRefs } from './bits'

const FACT_ROWS: ReadonlyArray<{ key: keyof WorkFacts; label: string }> = [
  { key: 'trigger', label: '何时做' },
  { key: 'collaborators', label: '与谁协同' },
  { key: 'deliverables', label: '交付与闭环' },
]

type OpenState = ReadonlySet<string>
type SetOpen = Dispatch<SetStateAction<OpenState>>

/**
 * 工作地图：五类工作逐张卡片，小类点标题展开，看工作项、协同信息与出处。
 * 支持关键词筛选（命中的小类自动展开，未命中的工作项变淡）和全部展开、收起。
 */
export function WorkSection({ open, setOpen, flash }: { open: OpenState; setOpen: SetOpen; flash: string | null }) {
  const [query, setQuery] = useState('')
  const hits = useMemo(() => filterWork(query), [query])
  const hitMap = useMemo(() => new Map(hits.map(hit => [hit.ref.sub.id, hit])), [hits])
  const filtering = query.trim() !== ''
  const allIds = useMemo(() => WORK.flatMap(category => category.subcategories.map(sub => sub.id)), [])
  const allOpen = allIds.every(id => open.has(id))

  const onOpenChange = (id: string, value: boolean) => {
    setOpen(prev => {
      const next = new Set(prev)
      if (value) next.add(id)
      else next.delete(id)
      return next
    })
  }

  return <section id="work" aria-labelledby="work-title" className="flex scroll-mt-16 flex-col gap-4">
    <SectionHeader id="work-title" icon={ClipboardList} title="工作地图"
      desc="五类工作、十四个小类。每项工作写明做什么，材料交代了的还写何时做、与谁协同、交付什么；可按关键词筛选，点小类标题展开。"
      action={<>
        <InputGroup className="w-full sm:w-72">
          <InputGroupAddon><Search /></InputGroupAddon>
          <InputGroupInput value={query} onChange={event => setQuery(event.target.value)}
            placeholder="筛选工作，如：变更、演练、财报" aria-label="筛选工作地图"
          />
          {query && <InputGroupAddon align="inline-end">
            <InputGroupButton size="icon-xs" aria-label="清除筛选" onClick={() => setQuery('')}><X /></InputGroupButton>
          </InputGroupAddon>}
        </InputGroup>
        <Button variant="outline" size="sm" onClick={() => setOpen(allOpen ? new Set() : new Set(allIds))}>
          {allOpen ? '全部收起' : '全部展开'}
        </Button>
      </>}
    />
    {filtering && <p role="status" className="text-[13px] leading-5 text-muted-foreground">
      「{query.trim()}」命中 {hits.length} 个小类{hits.length > 0 ? '，已自动展开并标出命中的词。' : '，换个说法试试，例如「变更」「演练」「财报」。'}
    </p>}
    {filtering && hits.length === 0
      ? <EmptyState icon={<Search />} title="没有匹配的工作" desc="可以减少关键词，或清除筛选后按大类浏览。"
          action={<Button variant="outline" size="sm" onClick={() => setQuery('')}>清除筛选</Button>} />
      : WORK.map((category, i) => {
        const subs = category.subcategories.filter(sub => !filtering || hitMap.has(sub.id))
        if (subs.length === 0) return null
        return <WorkCategoryCard key={category.id} category={category} index={i + 1} subs={subs} hitMap={hitMap}
          query={query} filtering={filtering} open={open} onOpenChange={onOpenChange} flash={flash}
        />
      })}
  </section>
}

function WorkCategoryCard({ category, index, subs, hitMap, query, filtering, open, onOpenChange, flash }: {
  category: WorkCategory
  index: number
  subs: WorkCategory['subcategories']
  hitMap: Map<string, WorkFilterHit>
  query: string
  filtering: boolean
  open: OpenState
  onOpenChange: (id: string, value: boolean) => void
  flash: string | null
}) {
  return <Card id={category.id} className={cn('scroll-mt-16 gap-4 transition-shadow', flash === category.id && FLASH_CLASS)}>
    <CardHeader className="flex-row items-start gap-3">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary font-numeric text-sm font-bold text-primary-foreground">
        {index}
      </span>
      <div className="min-w-0 flex-1">
        <CardTitle asChild className="text-base leading-6"><h3>{category.title}</h3></CardTitle>
        <CardDescription className="mt-1 text-[13px] leading-5">{category.summary}</CardDescription>
      </div>
      <Badge variant="secondary" className="mt-1">{categoryItemCount(category)} 项工作</Badge>
    </CardHeader>
    <CardContent className="flex flex-col gap-2">
      {subs.map(sub => <SubcategoryRow key={sub.id} inner={{ category, sub }} hit={hitMap.get(sub.id)} query={query}
        filtering={filtering} expanded={open.has(sub.id)} onOpenChange={onOpenChange} flash={flash}
      />)}
    </CardContent>
  </Card>
}

function SubcategoryRow({ inner, hit, query, filtering, expanded, onOpenChange, flash }: {
  inner: SubcategoryRef
  hit?: WorkFilterHit
  query: string
  filtering: boolean
  expanded: boolean
  onOpenChange: (id: string, value: boolean) => void
  flash: string | null
}) {
  const { sub } = inner
  const open = expanded || filtering
  const back = workBackRefs(sub.id)
  const factRows = FACT_ROWS.flatMap(row => {
    const list = sub.facts?.[row.key] ?? []
    return list.length > 0 ? [{ ...row, list }] : []
  })

  return <Collapsible id={sub.id} open={open} onOpenChange={value => onOpenChange(sub.id, value)}
    className={cn(
      'group/row scroll-mt-24 rounded-xl bg-secondary/60 transition-[background-color,box-shadow] data-[state=open]:bg-card data-[state=open]:ring-1 data-[state=open]:ring-border',
      flash === sub.id && FLASH_CLASS,
    )}
  >
    <h4>
      <CollapsibleTrigger
        className="group flex w-full items-start gap-3 rounded-xl p-3 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/20"
      >
        <span className={cn(
          'mt-px flex size-6 shrink-0 items-center justify-center rounded-md bg-card font-numeric text-xs font-bold text-muted-foreground ring-1 ring-border transition-colors',
          'group-data-[state=open]/row:bg-primary group-data-[state=open]/row:text-primary-foreground group-data-[state=open]/row:ring-primary',
        )}>
          {sub.index}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold leading-5"><Highlight text={sub.title} query={query} /></span>
          <span className="mt-0.5 block text-[13px] leading-5 text-muted-foreground"><Highlight text={sub.summary} query={query} /></span>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <span className="font-numeric text-xs text-muted-foreground">{sub.items.length} 项</span>
          <ChevronDown className="size-4 text-muted-foreground transition-transform duration-200 group-data-[state=open]/row:rotate-180" aria-hidden />
        </span>
      </CollapsibleTrigger>
    </h4>
    <CollapsibleContent className="data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:slide-in-from-top-1 data-[state=open]:duration-200">
      <div className="flex flex-col gap-4 border-t border-border py-4 pl-12 pr-3">
        <ol className="grid gap-x-6 gap-y-2 md:grid-cols-2">
          {sub.items.map((item, i) => {
            // 筛选命中了具体工作项时，没命中的工作项变淡，仍保留在原位。
            const dimmed = filtering && hit !== undefined && hit.items.size > 0 && !hit.items.has(item.title)
            return <li key={item.title} className={cn('flex gap-2.5 transition-opacity', dimmed && 'opacity-40')}>
              <span className="mt-px font-numeric text-xs leading-5 text-muted-foreground">{i + 1}.</span>
              <p className="min-w-0 flex-1 text-[13px] leading-5">
                <Highlight text={item.title} query={query} />
                <span className="text-muted-foreground">　<Highlight text={item.detail} query={query} /></span>
              </p>
            </li>
          })}
        </ol>
        {factRows.length > 0 && <dl className="flex flex-col gap-2 rounded-xl border border-border/80 bg-background/60 p-3">
          {factRows.map(({ key, label, list }) => <div key={key} className="grid grid-cols-[4.5rem_1fr] gap-3 text-[13px] leading-5">
            <dt className="font-semibold text-muted-foreground">{label}</dt>
            <dd className="min-w-0">{list.join('；')}</dd>
          </div>)}
        </dl>}
        {sub.practices.length > 0 && <div className="flex flex-col gap-1.5">
          <p className="text-xs font-semibold text-muted-foreground">优秀实践</p>
          <div className="flex flex-wrap gap-1.5">
            {sub.practices.map(practice => <Badge key={practice} variant="outline"
              className="h-auto max-w-full whitespace-normal py-1 text-left font-normal leading-5"
            >{practice}</Badge>)}
          </div>
        </div>}
        {sub.pending?.map(text => <PendingNote key={text} text={text} />)}
        {/* 相关内容分三行：工作之外，这件事还连着哪些学习主题、领域知识和资料。 */}
        {(back.growth.length > 0 || back.domain.length > 0 || back.resources.length > 0) && <dl className="grid grid-cols-[4.5rem_1fr] gap-x-3 gap-y-1.5">
          {back.growth.length > 0 && <RelatedRow label="成长路径">
            {back.growth.map(({ topic }) => <RefChip key={topic.id} href={`#${topic.id}`} icon={GraduationCap}>{topic.title}</RefChip>)}
          </RelatedRow>}
          {back.domain.length > 0 && <RelatedRow label="领域地图">
            {back.domain.map(({ entry }) => <RefChip key={entry.id} href={`#${entry.id}`} icon={Network}>{entry.title}</RefChip>)}
          </RelatedRow>}
          {back.resources.length > 0 && <RelatedRow label="资料索引">
            {back.resources.map(group => <RefChip key={group.id} href={`#${group.id}`} icon={FolderOpen}>{group.title}</RefChip>)}
          </RelatedRow>}
        </dl>}
        <div className="border-t border-border pt-3">
          <SourceRefs sources={sub.sources} />
        </div>
      </div>
    </CollapsibleContent>
  </Collapsible>
}

/** 「相关内容」的一行：标签在左、链接片在右，与上面「何时做」几行对齐。 */
function RelatedRow({ label, children }: { label: string; children: ReactNode }) {
  return <>
    <dt className="pt-0.5 text-xs font-semibold leading-5 text-muted-foreground">{label}</dt>
    <dd className="flex min-w-0 flex-wrap gap-1.5">{children}</dd>
  </>
}
