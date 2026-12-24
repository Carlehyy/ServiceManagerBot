import { useContext, useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { ExternalLink, GraduationCap, Network } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/reui/badge'
import { Frame, FramePanel } from '@/components/reui/frame'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { cn } from '@/lib/utils'
import { DOMAINS, ROLE } from '../data'
import type { WorkFacts } from '../data/types'
import { domainEntryById, roleResources, subcategoryById, workBackRefs } from '../links'
import type { MapTile } from '../tiles'
import { MapIdPrefix, PendingNote, RefChip, ResourceChips, SourceRefs } from './bits'

const FACT_ROWS: ReadonlyArray<{ key: keyof WorkFacts; label: string }> = [
  { key: 'trigger', label: '何时做' },
  { key: 'collaborators', label: '与谁协同' },
  { key: 'deliverables', label: '交付与闭环' },
]

const CRUMB_LABELS = {
  mission: '岗位使命 › 使命',
  duty: '岗位使命 › 五项主职责',
  boundary: '岗位使命 › 职责边界',
  partner: '岗位使命 › 协作方',
  domain: '领域地图',
  growth: '成长路径',
  work: '工作地图',
} as const

/** 详情里带小标题的一段；不带标题的用于出处、口径提示这类收尾内容。 */
function Block({ label, children }: { label?: string; children: ReactNode }) {
  return <section className="flex flex-col gap-2">
    {label && <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>}
    {children}
  </section>
}

/** 相关内容的一行：标签在左、链接片在右。 */
function RefRow({ label, children }: { label: string; children: ReactNode }) {
  return <>
    <dt className="text-xs leading-5 font-medium text-muted-foreground">{label}</dt>
    <dd className="flex min-w-0 flex-wrap gap-1.5">{children}</dd>
  </>
}

const ChipRow = ({ children }: { children: ReactNode }) => <div className="flex flex-wrap gap-1.5">{children}</div>

const Points = ({ points }: { points: string[] }) => <ol className="flex flex-col gap-1.5">
  {points.map(point => <li key={point} className="text-sm leading-6">{point}</li>)}
</ol>

function TitleWithBadge({ title, badge, numeric = false }: { title: string; badge: string; numeric?: boolean }) {
  return <span className="inline-flex flex-wrap items-baseline gap-2">
    {title}<Badge variant="outline" className={cn(numeric && 'font-numeric')}>{badge}</Badge>
  </span>
}

type Tiles = ReadonlyMap<string, MapTile>

function WorkChips({ ids, onJump, tiles }: { ids: string[]; onJump: (id: string) => void; tiles?: Tiles }) {
  return <ChipRow>
    {ids.flatMap(id => {
      const inner = subcategoryById(id)
      return inner && (!tiles || tiles.has(id))
        ? [<RefChip key={id} onJump={() => onJump(id)}>{inner.sub.index}. {tiles?.get(id)?.label ?? inner.sub.title}</RefChip>]
        : []
    })}
  </ChipRow>
}

/** 详情的面包屑、标题与一句话说明。 */
function headingOf(tile: MapTile): { crumb: string; heading: ReactNode; lead?: ReactNode } {
  if (tile.detail) return { crumb: tile.detail.path, heading: tile.label }
  const ref = tile.ref
  switch (ref.kind) {
    case 'custom': return { crumb: '作战地图', heading: tile.label }
    case 'mission':
      return { crumb: CRUMB_LABELS.mission, heading: ROLE.mission[ref.index], lead: ROLE.positioning }
    case 'statement':
      return {
        crumb: CRUMB_LABELS[ref.area],
        heading: ref.statement.title,
        lead: ref.statement.text,
      }
    case 'partner':
      return { crumb: CRUMB_LABELS.partner, heading: ref.partner.role, lead: '按角色列出，对接人以团队空间为准。' }
    case 'subcategory':
      return {
        crumb: `${CRUMB_LABELS.work} › ${ref.category.title}`,
        heading: <TitleWithBadge title={ref.sub.title} badge={`小类 ${ref.sub.index}`} numeric />,
        lead: ref.sub.summary,
      }
    case 'domain': {
      const domain = DOMAINS[0]
      // 领域的整体定位原先标在分区行首，现在放进每条领域条目的详情。
      return { crumb: `${CRUMB_LABELS.domain} › ${ref.lane}`, heading: ref.entry.title, lead: `${domain.name}：${domain.summary}` }
    }
    case 'topic':
      return {
        crumb: `${CRUMB_LABELS.growth} › ${ref.stage.title}`,
        heading: <TitleWithBadge title={ref.topic.title} badge={`第 ${Number(ref.topic.id.slice('growth-t'.length))} 讲`} numeric />,
        lead: ref.stage.desc,
      }
  }
}

/** 详情的正文：按条目类型决定展示什么，内容全部来自 data/，这里不补写。 */
function bodyOf(tile: MapTile, onJump: (id: string) => void, tiles?: Tiles): ReactNode {
  const ref = tile.ref
  switch (ref.kind) {
    case 'custom': return null
    case 'mission': {
      const resources = roleResources()
      return <>
        <Block label="三条使命">
          <ol className="flex flex-col gap-1.5">
            {ROLE.mission.map((mission, i) => <li key={mission} className={cn('text-sm leading-6', i !== ref.index && 'text-muted-foreground')}>{mission}</li>)}
          </ol>
          <SourceRefs sources={ROLE.sources} />
        </Block>
        {/* 没有对应到具体工作的岗位资料，统一挂在使命这里。 */}
        {resources.length > 0 && <Block label="岗位资料"><ResourceChips refs={resources} /></Block>}
      </>
    }

    case 'statement':
      return <>
        {ref.statement.pending && <Block><PendingNote text={ref.statement.pending} /></Block>}
        <Block><SourceRefs sources={ref.statement.sources} /></Block>
      </>

    case 'partner':
      return <Block label="承担什么">
        <p className="text-sm leading-6">{ref.partner.duty}</p>
        <SourceRefs sources={ref.partner.sources} />
      </Block>

    case 'subcategory': {
      const { sub } = ref
      const back = workBackRefs(sub.id)
      if (tiles) {
        back.growth = back.growth.filter(({ topic }) => tiles.has(topic.id))
        back.domain = back.domain.filter(({ entry }) => tiles.has(entry.id))
      }
      const factRows = FACT_ROWS.flatMap(row => {
        const list = sub.facts?.[row.key] ?? []
        return list.length > 0 ? [{ ...row, list }] : []
      })
      return <>
        <Block label={`工作内容（${sub.items.length} 项）`}>
          <ol className="flex flex-col gap-2">
            {sub.items.map((item, i) => <li key={item.title} className="flex gap-2.5 text-sm leading-6">
              <span className="font-numeric text-xs leading-6 text-muted-foreground">{i + 1}.</span>
              <p className="min-w-0 flex-1">{item.title}<span className="text-muted-foreground">　{item.detail}</span></p>
            </li>)}
          </ol>
        </Block>
        {factRows.length > 0 && <Block label="工作事实">
          <Frame spacing="sm">
            <FramePanel>
              <dl className="flex flex-col gap-2">
                {factRows.map(({ key, label, list }) => <div key={key} className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-3 text-sm leading-5">
                  <dt className="font-medium text-muted-foreground">{label}</dt>
                  <dd className="min-w-0">{list.join('；')}</dd>
                </div>)}
              </dl>
            </FramePanel>
          </Frame>
        </Block>}
        {sub.practices.length > 0 && <Block label="优秀实践">
          <Points points={sub.practices} />
        </Block>}
        {/* 相关内容：这件事之外，还连着哪些学习主题、领域知识，以及去哪里找资料。 */}
        {(back.growth.length > 0 || back.domain.length > 0 || back.resources.length > 0) && <Block label="相关内容">
          <dl className="flex flex-col gap-2">
            {back.growth.length > 0 && <RefRow label="成长路径">
              {back.growth.map(({ topic }) => <RefChip key={topic.id} onJump={() => onJump(topic.id)} icon={GraduationCap}>{tiles?.get(topic.id)?.label ?? topic.title}</RefChip>)}
            </RefRow>}
            {back.domain.length > 0 && <RefRow label="领域地图">
              {back.domain.map(({ entry }) => <RefChip key={entry.id} onJump={() => onJump(entry.id)} icon={Network}>{tiles?.get(entry.id)?.label ?? entry.title}</RefChip>)}
            </RefRow>}
            {back.resources.length > 0 && <RefRow label="相关资料"><ResourceChips refs={back.resources} /></RefRow>}
          </dl>
        </Block>}
        {sub.pending?.length ? <Block><div className="flex flex-col gap-1.5">{sub.pending.map(text => <PendingNote key={text} text={text} />)}</div></Block> : null}
        <Block><SourceRefs sources={sub.sources} /></Block>
      </>
    }

    case 'domain': {
      const { entry } = ref
      const domain = DOMAINS[0]
      return <>
        {entry.points.length > 0 && <Block label="内容要点"><Points points={entry.points} /></Block>}
        {entry.pending && <Block><PendingNote tone={entry.pendingTone ?? 'todo'} text={entry.pending} /></Block>}
        {/* 整个领域的口径说明不单独占页面位置，放进每条领域条目的详情里一并提示。 */}
        {domain.pending && <Block><PendingNote tone={domain.pendingTone ?? 'todo'} text={domain.pending} /></Block>}
        {entry.workRefs.some(id => !tiles || tiles.has(id)) && <Block label="关联工作"><WorkChips tiles={tiles} ids={entry.workRefs} onJump={onJump} /></Block>}
        <Block><SourceRefs sources={entry.sources} /></Block>
      </>
    }

    case 'topic': {
      const { topic } = ref
      const domains = topic.domainRefs.flatMap(id => {
        const found = domainEntryById(id)
        return found && (!tiles || tiles.has(id)) ? [found.entry] : []
      })
      return <>
        <Block label="学习要点"><Points points={topic.points} /></Block>
        {topic.workRefs.some(id => !tiles || tiles.has(id)) && <Block label="对应工作"><WorkChips tiles={tiles} ids={topic.workRefs} onJump={onJump} /></Block>}
        {domains.length > 0 && <Block label="对应领域知识">
          <ChipRow>{domains.map(entry => <RefChip key={entry.id} onJump={() => onJump(entry.id)} icon={Network}>{tiles?.get(entry.id)?.label ?? entry.title}</RefChip>)}</ChipRow>
        </Block>}
        <Block><SourceRefs sources={topic.sources} /></Block>
      </>
    }
  }
}

/** 详情正文（不含对话框外壳），单独导出便于在 node 环境锁定内容。 */
export function DetailBody({ tile, onJump, tiles }: { tile: MapTile; tiles?: Tiles; onJump: (id: string) => void }) {
  const detail = tile.detail
  return <div className="flex min-w-0 flex-col gap-4 [overflow-wrap:anywhere]">
    {detail && <>
      <Block label="版块介绍"><p className="text-sm leading-6 whitespace-pre-wrap">{detail.description}</p></Block>
      {detail.links.length > 0 && <Block label="跳转链接"><ChipRow>
        {detail.links.map(({ label, url }, i) => <Button key={i} size="sm" variant="outline" className="max-w-full" asChild>
          <a href={url} target="_blank" rel="noopener noreferrer" title={label}><span className="truncate">{label}</span><ExternalLink data-icon="inline-end" /></a>
        </Button>)}
      </ChipRow></Block>}
    </>}
    {bodyOf(tile, onJump, tiles)}
  </div>
}

/** 详情标题区（面包屑、标题、一句话说明），与 DetailBody 配套。 */
export function DetailHeading({ tile }: { tile: MapTile }) {
  const { crumb, heading, lead } = headingOf(tile)
  return <>
    <DialogDescription className="text-xs">{crumb}</DialogDescription>
    <DialogTitle className="leading-7">{heading}</DialogTitle>
    {lead && <p className="text-sm leading-6 text-muted-foreground">{lead}</p>}
  </>
}

/**
 * 条目详情对话框：标题区固定，正文单独滚动；通栏表头，正文贴着对话框边缘滚动，内边距写在页眉与正文上。
 * 点详情里的关联内容时交给 onJump 换一条展示；关闭时交回页面清掉地址栏锚点。
 */
export function DetailDialog({ tile, onJump, onClose, tiles }: {
  tiles?: Tiles
  tile: MapTile | null
  onJump: (id: string) => void
  onClose: () => void
}) {
  const prefix = useContext(MapIdPrefix)
  /** 关闭时 tile 已经清空，记下最后展示的那一条：深链直接打开（没有触发它的按钮）时，焦点才知道交还给谁。 */
  const lastTile = useRef<MapTile | null>(null)
  useEffect(() => { if (tile) lastTile.current = tile }, [tile])
  return <Dialog open={tile !== null} onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent returnFocusTo={() => (lastTile.current ? document.getElementById(prefix + lastTile.current.id) : null)}
      className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
      {tile && <>
        <DialogHeader className="border-b border-border/80 px-4 py-4 sm:px-6">
          <div className="flex min-w-0 flex-col gap-2 pr-8 [overflow-wrap:anywhere]"><DetailHeading tile={tile} /></div>
        </DialogHeader>
        {/* 换一条内容时正文回到顶部。 */}
        <div key={tile.id} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6">
          <DetailBody tiles={tiles} tile={tile} onJump={onJump} />
        </div>
      </>}
    </DialogContent>
  </Dialog>
}
