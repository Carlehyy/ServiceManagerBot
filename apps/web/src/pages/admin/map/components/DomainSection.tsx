import { Network } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'
import { DOMAINS } from '../data'
import type { DomainEntryKind } from '../data/types'
import { DOMAIN_LANES } from '../labels'
import { subcategoryById } from '../links'
import { FLASH_CLASS, PendingNote, SectionHeader, SourceRefs, WorkRefChip } from './bits'

/** 每条泳道的条目怎么排：条目多、文字短的排得密，文字长的排得疏。 */
const LANE_GRID: Record<DomainEntryKind, string> = {
  flow: 'sm:grid-cols-2 xl:grid-cols-3',
  product: 'sm:grid-cols-2 xl:grid-cols-4',
  moment: 'sm:grid-cols-2 xl:grid-cols-3',
  theme: 'sm:grid-cols-2 xl:grid-cols-4',
}

/**
 * 领域地图：业务流、产品线、关键时刻、风险主题四条泳道自上而下摆开一个领域，每条泳道的条目横向排列。
 * 每个条目回链到关联的工作小类；材料没写到的部分标「待补充」。
 */
export function DomainSection({ flash }: { flash: string | null }) {
  const domain = DOMAINS[0]

  return <section id="domain" aria-labelledby="domain-title" className="flex scroll-mt-16 flex-col gap-4">
    <SectionHeader id="domain-title" icon={Network} title="领域地图"
      desc={`${domain.name}：${domain.summary}`}
      action={<Badge variant="secondary">首个领域 · {domain.name}</Badge>}
    />
    {domain.pending && <PendingNote tone={domain.pendingTone ?? 'todo'} text={domain.pending} />}
    <ol className="flex flex-col gap-4">
      {DOMAIN_LANES.map(({ kind, label, hint }, i) => {
        const entries = domain[`${kind}s`]
        return <li key={kind} className="flex flex-col gap-3 rounded-2xl bg-sidebar-border/10 p-4">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary font-numeric text-xs font-bold text-primary-foreground">
              {i + 1}
            </span>
            <h3 className="text-[15px] font-bold leading-5">{label}</h3>
            {/* 泳道标题行直接落在色带上，文字用正文色降一档，保证在色带上也读得清。 */}
            <p className="text-xs leading-5 text-foreground/75">{hint}</p>
            <span className="ml-auto font-numeric text-xs text-foreground/75">{entries.length} 项</span>
          </div>
          <ol className={cn('grid gap-3', LANE_GRID[kind])}>
            {entries.map(entry => <li key={entry.id} className="min-w-0">
              <Card id={entry.id} size="sm"
                className={cn('h-full scroll-mt-24 gap-2.5 transition-shadow [&_p]:text-[13px] [&_p]:leading-5', flash === entry.id && FLASH_CLASS)}
              >
                <CardHeader>
                  <CardTitle className="leading-5">{entry.title}</CardTitle>
                </CardHeader>
                <CardContent className="flex flex-col gap-2.5">
                  <ul className="flex flex-col gap-1">
                    {entry.points.map(point => <li key={point} className="flex gap-2 text-[13px] leading-5 text-muted-foreground">
                      <span className="mt-2 size-1 shrink-0 rounded-full bg-muted-foreground/50" aria-hidden />{point}
                    </li>)}
                  </ul>
                  {entry.pending && <PendingNote tone={entry.pendingTone ?? 'todo'} text={entry.pending} />}
                  {entry.workRefs.length > 0 && <div className="flex flex-wrap gap-1.5">
                    {entry.workRefs.flatMap(id => {
                      const inner = subcategoryById(id)
                      return inner ? [<WorkRefChip key={id} inner={inner} />] : []
                    })}
                  </div>}
                  <SourceRefs sources={entry.sources} />
                </CardContent>
              </Card>
            </li>)}
          </ol>
        </li>
      })}
    </ol>
    <SourceRefs className="px-1" sources={domain.sources} />
  </section>
}
