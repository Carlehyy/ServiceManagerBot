import type { ReactNode } from 'react'
import { ExternalLink, FolderOpen, GraduationCap, Network } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { Frame, FramePanel } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { cn } from '@/lib/utils'
import { DOMAINS, ROLE } from '../data'
import type { WorkFacts } from '../data/types'
import { RESOURCE_KIND_LABELS } from '../labels'
import { domainEntryById, subcategoryById, workBackRefs } from '../links'
import type { MapTile } from '../tiles'
import { PendingNote, RefChip, SourceRefs } from './bits'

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
  resources: '资料索引',
  sources: '资料来源',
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

function WorkChips({ ids, onJump }: { ids: string[]; onJump: (id: string) => void }) {
  return <ChipRow>
    {ids.flatMap(id => {
      const inner = subcategoryById(id)
      return inner
        ? [<RefChip key={id} onJump={() => onJump(id)}>{inner.sub.index}. {inner.sub.title}</RefChip>]
        : []
    })}
  </ChipRow>
}

/** 详情的面包屑、标题与一句话说明。 */
function headingOf(tile: MapTile): { crumb: string; heading: ReactNode; lead?: ReactNode } {
  const ref = tile.ref
  switch (ref.kind) {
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
    case 'domain':
      return { crumb: `${CRUMB_LABELS.domain} › ${ref.lane}`, heading: ref.entry.title }
    case 'topic':
      return {
        crumb: `${CRUMB_LABELS.growth} › ${ref.stage.title}`,
        heading: <TitleWithBadge title={ref.topic.title} badge={`第 ${Number(ref.topic.id.slice('growth-t'.length))} 讲`} numeric />,
        lead: ref.stage.desc,
      }
    case 'resource':
      return {
        crumb: `${CRUMB_LABELS.resources} › ${ref.group.title}`,
        heading: <TitleWithBadge title={ref.entry.title} badge={RESOURCE_KIND_LABELS[ref.entry.kind]} />,
        lead: ref.entry.note,
      }
    case 'source':
      return {
        crumb: CRUMB_LABELS.sources,
        heading: <span className="inline-flex flex-wrap items-baseline gap-2">
          {ref.doc.title}{ref.doc.version && <Badge variant="outline" className="font-numeric">{ref.doc.version}</Badge>}
        </span>,
        lead: ref.doc.note,
      }
  }
}

/** 详情的正文：按条目类型决定展示什么，内容全部来自 data/，这里不补写。 */
function bodyOf(tile: MapTile, onJump: (id: string) => void): ReactNode {
  const ref = tile.ref
  switch (ref.kind) {
    case 'mission':
      return <Block label="三条使命">
        <ol className="flex flex-col gap-1.5">
          {ROLE.mission.map((mission, i) => <li key={mission} className={cn('text-sm leading-6', i !== ref.index && 'text-muted-foreground')}>{mission}</li>)}
        </ol>
        <SourceRefs sources={ROLE.sources} />
      </Block>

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
        {/* 相关内容：这件事之外，还连着哪些学习主题、领域知识和资料。 */}
        {(back.growth.length > 0 || back.domain.length > 0 || back.resources.length > 0) && <Block label="相关内容">
          <dl className="flex flex-col gap-2">
            {back.growth.length > 0 && <RefRow label="成长路径">
              {back.growth.map(({ topic }) => <RefChip key={topic.id} onJump={() => onJump(topic.id)} icon={GraduationCap}>{topic.title}</RefChip>)}
            </RefRow>}
            {back.domain.length > 0 && <RefRow label="领域地图">
              {back.domain.map(({ entry }) => <RefChip key={entry.id} onJump={() => onJump(entry.id)} icon={Network}>{entry.title}</RefChip>)}
            </RefRow>}
            {back.resources.length > 0 && <RefRow label="资料索引">
              {back.resources.map(group => <RefChip key={group.id} onJump={() => onJump(group.id)} icon={FolderOpen}>{group.title}</RefChip>)}
            </RefRow>}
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
        {/* 整个领域的口径说明标在泳道之前，条目详情里一并提示。 */}
        {domain.pending && <Block><PendingNote tone={domain.pendingTone ?? 'todo'} text={domain.pending} /></Block>}
        {entry.workRefs.length > 0 && <Block label="关联工作"><WorkChips ids={entry.workRefs} onJump={onJump} /></Block>}
        <Block><SourceRefs sources={entry.sources} /></Block>
      </>
    }

    case 'topic': {
      const { topic } = ref
      const domains = topic.domainRefs.flatMap(id => {
        const found = domainEntryById(id)
        return found ? [found.entry] : []
      })
      return <>
        <Block label="学习要点"><Points points={topic.points} /></Block>
        {topic.workRefs.length > 0 && <Block label="对应工作"><WorkChips ids={topic.workRefs} onJump={onJump} /></Block>}
        {domains.length > 0 && <Block label="对应领域知识">
          <ChipRow>{domains.map(entry => <RefChip key={entry.id} onJump={() => onJump(entry.id)} icon={Network}>{entry.title}</RefChip>)}</ChipRow>
        </Block>}
        <Block><SourceRefs sources={topic.sources} /></Block>
      </>
    }

    case 'resource': {
      const { group, entry } = ref
      return <>
        {entry.url
          ? <Block>
            <Button variant="outline" size="sm" asChild>
              <a href={entry.url} target="_blank" rel="noopener noreferrer">在新窗口打开<ExternalLink data-icon="inline-end" /></a>
            </Button>
          </Block>
          : group.url && <Block label="去哪里找">
            <p className="text-sm leading-6 text-muted-foreground">这条没有单独地址，到分组所在的目录里找。</p>
            <Button variant="outline" size="sm" asChild>
              <a href={group.url} target="_blank" rel="noopener noreferrer">{group.urlLabel ?? '打开目录'}<ExternalLink data-icon="inline-end" /></a>
            </Button>
          </Block>}
        {entry.workRefs.length > 0 && <Block label="关联工作"><WorkChips ids={entry.workRefs} onJump={onJump} /></Block>}
      </>
    }

    case 'source':
      return <Block label="两种标记的含义">
        <div className="flex flex-col gap-1.5">
          <PendingNote text="材料之间说法不一，或尚未定论的内容。" />
          <PendingNote tone="todo" text="材料没有写到、尚未核实的内容。" />
        </div>
        <p className="text-sm leading-6 text-muted-foreground">地图内容在开发时预置、随代码维护，每条内容都带出处；受控内容以团队空间为准。</p>
      </Block>
  }
}

/** 详情正文（不含对话框外壳），单独导出便于在 node 环境锁定内容。 */
export function DetailBody({ tile, onJump }: { tile: MapTile; onJump: (id: string) => void }) {
  return <div className="flex flex-col gap-4">{bodyOf(tile, onJump)}</div>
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
export function DetailDialog({ tile, onJump, onClose }: {
  tile: MapTile | null
  onJump: (id: string) => void
  onClose: () => void
}) {
  return <Dialog open={tile !== null} onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent returnFocusTo={() => tile && document.getElementById(tile.id)}
      className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
      {tile && <>
        <DialogHeader className="border-b border-border/80 px-4 py-4 sm:px-6">
          <div className="flex flex-col gap-2 pr-8"><DetailHeading tile={tile} /></div>
        </DialogHeader>
        {/* 换一条内容时正文回到顶部。 */}
        <div key={tile.id} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6">
          <DetailBody tile={tile} onJump={onJump} />
        </div>
      </>}
    </DialogContent>
  </Dialog>
}
