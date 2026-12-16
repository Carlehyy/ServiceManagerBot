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
  title: string
  tile: string
  active: string
}

/** 分区配色：内容分区用地图主色，补充说明性质的分区用辅助色。 */
const TONES: Record<'main' | 'alt', Tone> = {
  main: {
    bar: 'bg-map-accent text-map-accent-foreground',
    soft: 'bg-map-soft',
    title: 'text-map-accent',
    tile: 'border-map-accent/40 hover:border-map-accent hover:bg-map-accent hover:text-map-accent-foreground',
    active: 'border-map-accent bg-map-accent text-map-accent-foreground',
  },
  alt: {
    bar: 'bg-map-alt text-map-alt-foreground',
    soft: 'bg-map-alt-soft',
    title: 'text-map-alt',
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
          className={cn('flex shrink-0 items-center justify-center px-3 py-2 text-lg leading-none font-bold sm:w-[50px] sm:px-0 sm:py-3 sm:[writing-mode:vertical-rl]', tone.bar)}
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
    className={cn('flex min-w-0 flex-col rounded-md px-2.5 py-4 transition-shadow sm:[flex:var(--grow)_1_var(--basis)]', tone.soft, flash === module.id && FLASH_CLASS)}
    style={growStyle(module, basis)}
  >
    <div className="flex items-start gap-2">
      <div className={cn('min-w-0 flex-1', aligned && 'min-h-[58px]')}>
        <h3 className={cn('text-base leading-6 font-bold', tone.title)}>{module.title}</h3>
        {module.note && <p className="mt-0.5 line-clamp-2 text-xs leading-4 text-muted-foreground" title={module.note}>{module.note}</p>}
      </div>
      {module.href && <a href={module.href} target="_blank" rel="noopener noreferrer"
        className={cn('inline-flex shrink-0 items-center gap-1 rounded-sm px-1 py-0.5 text-xs leading-5 font-medium hover:underline', tone.title)}
      ><ExternalLink className="size-3" aria-hidden />{module.hrefLabel ?? '打开'}</a>}
    </div>
    <div className="mt-2 grid gap-2.5" style={{ gridTemplateColumns: moduleGrid(module) }}>
      {module.tiles.map(tile => <MapTileItem key={tile.id} tile={tile} tone={tone} query={query}
        dimmed={hits !== undefined && !hits.has(tile.id)} active={active === tile.id} flash={flash === tile.id} onOpen={onOpen} />)}
    </div>
  </div>
}

function MapTileItem({ tile, tone, query, dimmed, active, flash, onOpen }: {
  tile: MapTile
  tone: Tone
  query: string
  dimmed: boolean
  active: boolean
  flash: boolean
  onOpen: (id: string) => void
}) {
  const className = cn(
    'h-auto w-full min-h-[34px] min-w-0 gap-1.5 rounded-[4px] px-2.5 py-1.5 text-center text-sm leading-5 font-normal whitespace-normal',
    tile.pending
      ? 'border-dashed border-border bg-card/60 text-muted-foreground hover:border-map-accent/60 hover:bg-card hover:text-foreground'
      : cn('border-dotted bg-card text-foreground', tone.tile),
    dimmed && 'opacity-40',
    active && tone.active,
    flash && FLASH_CLASS,
  )
  const body = <>
    {tile.index !== undefined && <span className="font-numeric text-xs font-semibold opacity-70">{tile.index}</span>}
    <span className="line-clamp-2 [overflow-wrap:anywhere]"><Highlight text={tile.label} query={query} /></span>
    {tile.href && <ExternalLink className="size-3 shrink-0 opacity-60" aria-hidden />}
  </>
  const title = tile.href ? `在新窗口打开：${tile.label}` : tile.hint

  // 条目一律走 Button：有地址的用 asChild 渲染成链接，其余点开详情。
  const props = { id: tile.id, variant: 'ghost' as const, className, title }
  return tile.href
    ? <Button {...props} asChild><a href={tile.href} target="_blank" rel="noopener noreferrer">{body}</a></Button>
    : <Button {...props} type="button" aria-haspopup="dialog" onClick={() => onOpen(tile.id)}>{body}</Button>
}
