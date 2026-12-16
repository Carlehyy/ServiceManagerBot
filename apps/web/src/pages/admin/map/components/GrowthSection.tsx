import type { Dispatch, ReactNode, SetStateAction } from 'react'
import { ArrowRight, ChevronDown, GraduationCap, Network } from 'lucide-react'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { cn } from '@/lib/utils'
import { GROWTH } from '../data'
import type { GrowthStage, GrowthTopic } from '../data/types'
import { domainEntryById, subcategoryById } from '../links'
import { FLASH_CLASS, RefChip, SectionHeader, SourceRefs, WorkRefChip } from './bits'

type OpenState = ReadonlySet<string>

/**
 * 成长路径：借用培养计划的四阶段顺序，把学习主题与工作、领域知识串起来。
 * 只呈现学习顺序与要点，不含个人课表与排期。
 */
export function GrowthSection({ open, setOpen, flash }: {
  open: OpenState
  setOpen: Dispatch<SetStateAction<OpenState>>
  flash: string | null
}) {
  return <section id="growth" aria-labelledby="growth-title" className="flex scroll-mt-16 flex-col gap-4">
    <SectionHeader id="growth-title" icon={GraduationCap} title="成长路径"
      desc="借用培养计划的四阶段顺序：先懂职责，再懂运维、懂业务、懂产品。点主题看学习要点与对应的工作和领域知识。"
    />
    <ol className="grid gap-5 md:grid-cols-2 xl:grid-cols-4">
      {GROWTH.map((stage, i) => <li key={stage.id} id={stage.id}
        className={cn('flex min-w-0 scroll-mt-24 flex-col gap-3 rounded-2xl transition-shadow', flash === stage.id && FLASH_CLASS)}
      >
        <div className="flex items-center gap-2.5 px-0.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-sm font-bold text-primary-foreground">{i + 1}</span>
          <div className="min-w-0 flex-1">
            <h3 className="text-[15px] font-bold leading-5">{stage.title}</h3>
            <p className="mt-0.5 text-xs leading-4 text-muted-foreground">{stage.desc}</p>
          </div>
          {i < GROWTH.length - 1 && <ArrowRight className="hidden size-4 shrink-0 text-muted-foreground xl:block" aria-hidden />}
        </div>
        <div className="flex flex-col gap-2.5">
          {stage.topics.map(topic => <TopicRow key={topic.id} stage={stage} topic={topic} expanded={open.has(topic.id)}
            onToggle={value => setOpen(prev => {
              const next = new Set(prev)
              if (value) next.add(topic.id)
              else next.delete(topic.id)
              return next
            })}
            flash={flash}
          />)}
        </div>
      </li>)}
    </ol>
  </section>
}

function TopicRow({ stage, topic, expanded, onToggle, flash }: {
  stage: GrowthStage
  topic: GrowthTopic
  expanded: boolean
  onToggle: (value: boolean) => void
  flash: string | null
}) {
  const lecture = Number(topic.id.slice('growth-t'.length))
  const works = topic.workRefs.flatMap(id => {
    const inner = subcategoryById(id)
    return inner ? [inner] : []
  })
  const domains = topic.domainRefs.flatMap(id => {
    const ref = domainEntryById(id)
    return ref ? [ref.entry] : []
  })

  return <Collapsible id={topic.id} open={expanded} onOpenChange={onToggle}
    className={cn(
      'group/row scroll-mt-24 rounded-xl border border-border/80 bg-card shadow-card transition-shadow',
      flash === topic.id && FLASH_CLASS,
    )}
  >
    <h4>
      <CollapsibleTrigger
        className="group flex w-full items-start gap-2.5 rounded-xl p-3 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/20"
      >
        <span className={cn(
          'mt-px shrink-0 rounded-md bg-secondary px-1.5 py-0.5 font-numeric text-[11px] font-bold leading-4 text-secondary-foreground transition-colors',
          'group-data-[state=open]/row:bg-mint group-data-[state=open]/row:text-primary',
        )}>
          第 {lecture} 讲
        </span>
        <span className="min-w-0 flex-1 text-sm font-semibold leading-5">{topic.title}</span>
        <ChevronDown className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform duration-200 group-data-[state=open]/row:rotate-180" aria-hidden />
      </CollapsibleTrigger>
    </h4>
    <CollapsibleContent className="data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:slide-in-from-top-1 data-[state=open]:duration-200">
      <div className="flex flex-col gap-3 border-t border-border px-3 py-3">
        <ul className="flex flex-col gap-1">
          {topic.points.map(point => <li key={point} className="flex gap-2 text-[13px] leading-5 text-muted-foreground">
            <span className="mt-2 size-1 shrink-0 rounded-full bg-muted-foreground/50" aria-hidden />{point}
          </li>)}
        </ul>
        {works.length > 0 && <RefGroup label="对应工作">
          {works.map(inner => <WorkRefChip key={inner.sub.id} inner={inner} />)}
        </RefGroup>}
        {domains.length > 0 && <RefGroup label="对应领域知识">
          {domains.map(entry => <RefChip key={entry.id} href={`#${entry.id}`} icon={Network}>{entry.title}</RefChip>)}
        </RefGroup>}
        <SourceRefs sources={topic.sources} />
      </div>
    </CollapsibleContent>
  </Collapsible>
}

function RefGroup({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex flex-col gap-1.5">
    <p className="text-xs font-semibold text-muted-foreground">{label}</p>
    <div className="flex flex-wrap gap-1.5">{children}</div>
  </div>
}
