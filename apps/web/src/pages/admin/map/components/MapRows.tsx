import type { CSSProperties } from 'react'
import { ExternalLink } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { moduleGrid, moduleGrow } from '../tiles'
import type { MapModule, MapRow, MapTile } from '../tiles'
import { FLASH_CLASS, Highlight } from './bits'

interface Tone {
  /** 左侧竖排的类别条。 */
  bar: string
  /** 行首说明条与模块的淡底。 */
  soft: string
  /** 模块标题与外链的文字色：比填充色深一档，在淡底上才读得清（令牌 --map-title）。 */
  title: string
  tile: string
  active: string
}

/** 分区配色：内容分区用地图主色，补充说明性质的分区用辅助色。 */
const TONES: Record<'main' | 'alt', Tone> = {
  main: {
    bar: 'bg-map-accent text-map-accent-foreground',
    soft: 'bg-map-soft',
    title: 'text-map-title',
    tile: 'border-map-accent/40 hover:border-map-accent hover:bg-map-accent hover:text-map-accent-foreground',
    active: 'border-map-accent bg-map-accent text-map-accent-foreground',
  },
  alt: {
    bar: 'bg-map-alt text-map-alt-foreground',
    soft: 'bg-map-alt-soft',
    title: 'text-map-title-alt',
    tile: 'border-map-alt/40 hover:border-map-alt hover:bg-map-alt hover:text-map-alt-foreground',
    active: 'border-map-alt bg-map-alt text-map-alt-foreground',
  },
}

const growStyle = (module: MapModule, basis: number): CSSProperties =>
  ({ '--grow': moduleGrow(module), '--basis': `${basis}px` } as CSSProperties)

/**
 * 地图的分区行：一行一个分区，左侧竖排的类别条，右侧淡底模块里平铺条目。
 * 关键词筛选时没命中的条目变淡，位置不变；flash 是深链落点的短暂高亮，active 是详情正展示的条目。
 */
export function MapRows({ rows, query, hits, active, flash, onOpen }: {
  rows: readonly MapRow[]
  query: string
  hits?: ReadonlySet<string>
  active: string | null
  flash: string | null
  onOpen: (id: string) => void
}) {
  return <div className="flex flex-col gap-3">
    {rows.map(row => {
      const tone = TONES[row.alt ? 'alt' : 'main']
      // 同一行的模块只要有一个带小字说明，标题区就统一最小高度，条目网格才能从同一高度起排。
      const aligned = row.lines.some(line => line.some(module => module.note))
      return <section key={row.id} id={row.id} aria-labelledby={`${row.id}-title`}
        className="flex scroll-mt-6 flex-col gap-2 sm:flex-row sm:gap-2.5"
      >
        <h2 id={`${row.id}-title`}
          className={cn('flex shrink-0 items-center justify-center px-3 py-2 text-base leading-6 font-semibold sm:w-12 sm:px-0 sm:py-3 sm:[writing-mode:vertical-rl]', tone.bar)}
        >{row.label}</h2>
        <div className="flex min-w-0 flex-1 flex-col gap-2.5">
          {row.intro && <p className={cn('rounded-md px-3 py-2 text-xs leading-5 text-muted-foreground', tone.soft)}>{row.intro}</p>}
          {row.lines.map((line, i) => <div key={i} className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap">
            {line.map(module => <MapModuleItem key={module.id} module={module} tone={tone} aligned={aligned} basis={row.basis}
              query={query} hits={hits} active={active} flash={flash} onOpen={onOpen} />)}
          </div>)}
        </div>
      </section>
    })}
  </div>
}

function MapModuleItem({ module, tone, aligned, basis, query, hits, active, flash, onOpen }: {
  module: MapModule
  tone: Tone
  aligned: boolean
  basis: number
  query: string
  hits?: ReadonlySet<string>
  active: string | null
  flash: string | null
  onOpen: (id: string) => void
}) {
  return <div id={module.id}
    className={cn('flex min-w-0 flex-col gap-2 rounded-md px-2.5 py-4 sm:[flex:var(--grow)_1_var(--basis)]', tone.soft, flash === module.id && FLASH_CLASS)}
    style={growStyle(module, basis)}
  >
    <div className="flex items-start gap-2">
      <div className={cn('flex min-w-0 flex-1 flex-col gap-0.5', aligned && 'min-h-14')}>
        <h3 className={cn('text-sm leading-5 font-semibold', tone.title)}>{module.title}</h3>
        {module.note && <p className="line-clamp-2 text-xs leading-5 text-muted-foreground" title={module.note}>{module.note}</p>}
      </div>
      {module.href && <Button variant="ghost" size="xs" asChild className={cn('shrink-0', tone.title)}>
        <a href={module.href} target="_blank" rel="noopener noreferrer">
          <ExternalLink data-icon="inline-start" aria-hidden />{module.hrefLabel ?? '打开'}
        </a>
      </Button>}
    </div>
    <div className="grid gap-2.5" style={{ gridTemplateColumns: moduleGrid(module) }}>
      {module.tiles.map(tile => <MapTileItem key={tile.id} tile={tile} tone={tone} query={query}
        dimmed={hits !== undefined && !hits.has(tile.id)} active={active === tile.id} flash={flash === tile.id} onOpen={onOpen} />)}
    </div>
  </div>
}

/** 条目的固定形态：标题按设计折成两行（列宽按两行预算计算，见 tiles.ts 的 tileMinWidth），高度随内容、最小 34px。 */
const TILE_SHAPE = 'h-auto min-h-[34px] w-full min-w-0 gap-1.5 py-1.5 text-center leading-5 font-normal whitespace-normal'

/** 待补充的条目用虚线框与弱化文字，其余用点线框加分区配色。 */
const tileLook = (tile: MapTile, tone: Tone) => tile.pending
  ? 'border-dashed border-border bg-card/60 text-muted-foreground hover:border-map-accent/60 hover:bg-card hover:text-foreground'
  : cn('border-dotted bg-card text-foreground', tone.tile)

function MapTileItem({ tile, tone, query, dimmed, active, flash, onOpen }: {
  tile: MapTile
  tone: Tone
  query: string
  dimmed: boolean
  active: boolean
  flash: boolean
  onOpen: (id: string) => void
}) {
  const body = <>
    {tile.index !== undefined && <span className="shrink-0 leading-5 font-numeric text-xs font-semibold">{tile.index}</span>}
    <span className="min-w-0 line-clamp-2 [overflow-wrap:anywhere]"><Highlight text={tile.label} query={query} /></span>
    {tile.href && <ExternalLink data-icon="inline-end" aria-hidden />}
  </>
  const title = tile.href
    ? `在新窗口打开：${tile.label}`
    : tile.hint ? `${tile.label}：${tile.hint}` : tile.label

  // 条目一律走 Button：有地址的用 asChild 渲染成链接，其余点开详情。
  // 取 link 变体是为了只要按钮的基础形态：outline 变体自带的深色模式边框与底色会压掉这里的分区配色。
  const shared = { id: tile.id, variant: 'link' as const, title, 'aria-label': tile.label }
  return tile.href
    ? <Button {...shared} asChild
      // 带序号的条目顶对齐：标题折成两行时，序号跟着首行走，而不是落在两行中间。
      className={cn(TILE_SHAPE, tile.index !== undefined && 'items-start', 'hover:no-underline', tileLook(tile, tone), dimmed && 'opacity-40', active && tone.active, flash && FLASH_CLASS)}>
      <a href={tile.href} target="_blank" rel="noopener noreferrer">{body}</a>
    </Button>
    : <Button {...shared} type="button" aria-haspopup="dialog" onClick={() => onOpen(tile.id)}
      className={cn(TILE_SHAPE, tile.index !== undefined && 'items-start', tileLook(tile, tone), dimmed && 'opacity-40', active && tone.active, flash && FLASH_CLASS)}>{body}</Button>
}
