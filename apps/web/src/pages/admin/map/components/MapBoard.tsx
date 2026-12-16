import type { ReactNode } from 'react'
import { ArrowRight, Compass, FolderOpen, GraduationCap, Network, type LucideIcon } from 'lucide-react'
import { ROLE, WORK } from '../data'
import { categoryShortLabel } from '../labels'
import { allGrowthTopics, categoryItemCount } from '../links'
import { SourceRefs } from './bits'

const ENTRIES: ReadonlyArray<{ href: string; title: string; desc: string; icon: LucideIcon }> = [
  { href: '#role', title: '岗位说明', desc: '定位、职责、边界与协作方', icon: Compass },
  { href: '#domain', title: '领域地图', desc: '业务流、产品线与关键时刻', icon: Network },
  { href: '#growth', title: '成长路径', desc: '从职责到懂产品的学习顺序', icon: GraduationCap },
  { href: '#resources', title: '资料索引', desc: '材料、地图与工作系统的去处', icon: FolderOpen },
]

/** 总图的一层：左侧编号与贯穿的竖线，右侧是这层的内容。 */
function Layer({ index, label, meta, last = false, children }: {
  index: number
  label: string
  meta: string
  last?: boolean
  children: ReactNode
}) {
  return <div className="grid grid-cols-[2rem_1fr] gap-x-3">
    <div className="flex flex-col items-center">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-dark-chip font-numeric text-xs font-bold ring-1 ring-sidebar-border">
        {String(index).padStart(2, '0')}
      </span>
      {/* 竖线用负外边距穿过层间距，让三层连成一条。 */}
      {!last && <span aria-hidden className="-mb-6 mt-2 w-px flex-1 bg-linear-to-b from-sidebar-border to-transparent" />}
    </div>
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <h4 className="text-sm font-bold leading-5">{label}</h4>
        <p className="text-xs leading-5 text-surface-dark-muted">{meta}</p>
      </div>
      {children}
    </div>
  </div>
}

const STATS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'categories', label: '大类工作' },
  { key: 'subcategories', label: '小类' },
  { key: 'items', label: '项工作' },
]

/**
 * 作战总图：首屏主角，深色图板分三层。
 * 上层是岗位使命，中层是五类工作（每个小类可点，直达工作地图），下层是岗位说明与三个延伸视角。
 */
export function MapBoard() {
  const subcategories = WORK.flatMap(category => category.subcategories)
  const counts: Record<string, number> = {
    categories: WORK.length,
    subcategories: subcategories.length,
    items: WORK.reduce((sum, category) => sum + categoryItemCount(category), 0),
  }

  return <section id="overview" aria-labelledby="overview-title" className="-mt-3 scroll-mt-16">
    <h2 id="overview-title" className="sr-only">总览</h2>
    <div className="relative isolate overflow-hidden rounded-2xl border border-sidebar-border bg-surface-dark text-surface-dark-foreground shadow-lift">
      <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 bg-[image:radial-gradient(var(--surface-dark-chip)_1px,transparent_1px)] [background-size:18px_18px] [mask-image:linear-gradient(to_bottom,black,transparent_88%)]" />
      <div aria-hidden className="pointer-events-none absolute -top-32 right-8 -z-10 h-72 w-96 rounded-full bg-primary/20 blur-3xl" />
      <div className="flex flex-col gap-6 p-5 sm:p-6">
        <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div className="min-w-0">
            <p className="flex items-center gap-2 text-xs font-semibold tracking-wider text-surface-dark-muted">
              <span className="size-1.5 rounded-full bg-sidebar-accent" aria-hidden />作战总图
            </p>
            <h3 className="mt-2 text-xl font-bold leading-7 tracking-[-0.01em] text-surface-dark-foreground sm:text-2xl sm:leading-8">服务经理作战总图</h3>
            <p className="mt-1.5 max-w-2xl text-[13px] leading-5 text-surface-dark-muted">
              以五类工作为主干，岗位说明是底座；点任意小类，直达它的工作项、协同方与出处。
            </p>
          </div>
          <dl className="grid shrink-0 grid-cols-3 gap-5 border-t border-sidebar-border pt-3 lg:border-t-0 lg:pt-0">
            {STATS.map(({ key, label }) => <div key={key} className="flex flex-col gap-0.5">
              <dt className="text-xs text-surface-dark-muted">{label}</dt>
              <dd className="font-numeric text-2xl font-bold leading-7">{counts[key]}</dd>
            </div>)}
          </dl>
        </header>

        <Layer index={1} label="岗位使命" meta="这个岗位为什么存在">
          <div className="flex flex-col gap-3 xl:flex-row xl:items-start xl:justify-between xl:gap-8">
            <p className="min-w-0 max-w-2xl text-[15px] font-semibold leading-6">{ROLE.positioning}</p>
            {ROLE.mission.length > 0 && <div className="flex shrink-0 flex-wrap items-center gap-2 xl:justify-end">
              {ROLE.mission.map(mission => <span key={mission}
                className="inline-flex items-center gap-1.5 rounded-full bg-surface-dark-chip px-3 py-1 text-xs font-medium"
              >
                <span className="size-1.5 rounded-full bg-sidebar-accent" aria-hidden />{mission}
              </span>)}
            </div>}
          </div>
          <SourceRefs className="text-surface-dark-muted" sources={ROLE.sources} />
        </Layer>

        <Layer index={2} label="工作主干" meta="五类工作，点小类直达">
          <ol className="grid grid-cols-1 gap-3 min-[480px]:grid-cols-2 md:grid-cols-3 xl:grid-cols-6">
            {WORK.map((category, i) => <li key={category.id}
              className="flex min-w-0 flex-col rounded-xl bg-surface-dark-chip/60 p-2.5 ring-1 ring-sidebar-border transition-colors hover:bg-surface-dark-chip"
            >
              <div className="flex items-center gap-2">
                <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-sidebar-accent font-numeric text-xs font-bold text-sidebar-accent-foreground">
                  {String(i + 1).padStart(2, '0')}
                </span>
                <h5 className="truncate text-[13px] font-bold leading-5" title={category.title}>{categoryShortLabel(category.id, category.title)}</h5>
              </div>
              <ul className="mt-1.5 flex flex-col gap-0.5">
                {category.subcategories.map(sub => <li key={sub.id}>
                  <a href={`#${sub.id}`} title={sub.title}
                    className="group/node flex items-center gap-1.5 rounded-md px-2 py-1 text-xs leading-5 text-surface-dark-muted outline-none transition-colors hover:bg-surface-dark-chip-hover hover:text-surface-dark-foreground focus-visible:ring-2 focus-visible:ring-sidebar-accent"
                  >
                    <span className="font-numeric text-[11px] text-surface-dark-muted transition-colors group-hover/node:text-sidebar-accent-foreground">
                      {String(sub.index).padStart(2, '0')}
                    </span>
                    {/* 面板越窄标题折行越多：宽屏限两行保持整齐，其余宽度放行到四行避免截断。 */}
                    <span className="line-clamp-4 leading-5 2xl:line-clamp-2">{sub.title}</span>
                  </a>
                </li>)}
              </ul>
              <p className="mt-auto pt-2 text-[11px] leading-4 text-surface-dark-muted">
                {categoryItemCount(category)} 项工作 · {category.subcategories.length} 小类
              </p>
            </li>)}
            <li className="flex min-w-0 flex-col rounded-xl border border-dashed border-sidebar-border p-2.5">
              <a href="#role" className="group flex items-center gap-2 outline-none focus-visible:ring-2 focus-visible:ring-sidebar-accent rounded-md">
                <span className="flex size-5 shrink-0 items-center justify-center rounded-md ring-1 ring-sidebar-border">
                  <Compass className="size-3 text-surface-dark-muted transition-colors group-hover:text-sidebar-accent-foreground" aria-hidden />
                </span>
                <h5 className="text-[13px] font-bold leading-5">岗位底座</h5>
              </a>
              <p className="mt-1.5 text-xs leading-5 text-surface-dark-muted">定位、使命、职责边界与协作方</p>
              <a href="#role"
                className="mt-auto inline-flex items-center gap-1 pt-2 text-xs font-semibold leading-4 text-sidebar-accent-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-sidebar-accent"
              >
                看岗位说明<ArrowRight className="size-3" aria-hidden />
              </a>
            </li>
          </ol>
        </Layer>

        <Layer index={3} label="支撑与延伸" meta="换一个视角看同一份工作" last>
          <ul className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            {ENTRIES.map(({ href, title, desc, icon: Icon }) => <li key={href}>
              <a href={href}
                className="group flex h-full items-center gap-3 rounded-xl bg-surface-dark-chip/60 p-3 ring-1 ring-sidebar-border outline-none transition-colors hover:bg-surface-dark-chip-hover focus-visible:ring-2 focus-visible:ring-sidebar-accent"
              >
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-surface-dark-chip ring-1 ring-sidebar-border">
                  <Icon className="size-4 text-surface-dark-muted transition-colors group-hover:text-sidebar-accent-foreground" aria-hidden />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold leading-5">{title}</span>
                  <span className="hidden text-xs leading-5 text-surface-dark-muted sm:block">{desc}</span>
                </span>
                <ArrowRight className="size-4 shrink-0 text-surface-dark-muted transition-all group-hover:translate-x-0.5 group-hover:text-sidebar-accent-foreground" aria-hidden />
              </a>
            </li>)}
          </ul>
        </Layer>
      </div>
    </div>
  </section>
}
