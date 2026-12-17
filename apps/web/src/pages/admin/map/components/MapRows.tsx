import type { CSSProperties } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { moduleBasis, tileFlex } from '../tiles'
import type { MapModule, MapRow, MapTile } from '../tiles'
import { FLASH_CLASS, Highlight } from './bits'

/**
 * 地图的分区行：一行一个分区，左侧竖排的类别条，右侧淡底模块里平铺条目。
 * 模块宽度跟着条目走：条目单行排开有多宽，模块就以它为基准，同一行放不下时再一起收窄。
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
    {rows.map(row => <section key={row.id} id={row.id} aria-labelledby={`${row.id}-title`}
      className="flex scroll-mt-6 flex-col gap-2 sm:flex-row sm:gap-2.5"
    >
      <h2 id={`${row.id}-title`}
        className="flex shrink-0 items-center justify-center bg-map-accent px-3 py-2 text-lg leading-none font-bold text-map-accent-foreground sm:w-[50px] sm:px-0 sm:py-3 sm:[writing-mode:vertical-rl]"
      >{row.label}</h2>
      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
        {row.lines.map((line, i) => <div key={i} className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-start sm:gap-2.5 lg:flex-nowrap">
          {line.map(module => <MapModuleItem key={module.id} module={module}
            query={query} hits={hits} active={active} flash={flash} onOpen={onOpen} />)}
        </div>)}
      </div>
    </section>)}
  </div>
}

function MapModuleItem({ module, query, hits, active, flash, onOpen }: {
  module: MapModule
  query: string
  hits?: ReadonlySet<string>
  active: string | null
  flash: string | null
  onOpen: (id: string) => void
}) {
  const basis = moduleBasis(module)
  return <div id={module.id}
    className="flex min-w-0 flex-col rounded-md bg-map-soft px-2.5 pt-2.5 pb-3 transition-shadow lg:[flex:var(--grow)_1_var(--basis)]"
    style={{ '--grow': basis, '--basis': `${basis}px` } as CSSProperties}
  >
    <div className="flex min-w-0 items-baseline gap-2">
      <h3 className="shrink-0 text-[15px] leading-[22px] font-bold text-map-accent">{module.title}</h3>
      {module.note && <span className="min-w-0 truncate text-xs leading-[22px] text-muted-foreground" title={module.note}>{module.note}</span>}
    </div>
    <div className="mt-1.5 flex flex-wrap gap-2.5">
      {module.tiles.map(tile => <MapTileItem key={tile.id} tile={tile} query={query}
        dimmed={hits !== undefined && !hits.has(tile.id)} active={active === tile.id} flash={flash === tile.id} onOpen={onOpen} />)}
    </div>
  </div>
}

function MapTileItem({ tile, query, dimmed, active, flash, onOpen }: {
  tile: MapTile
  query: string
  dimmed: boolean
  active: boolean
  flash: boolean
  onOpen: (id: string) => void
}) {
  const className = cn(
    'h-auto min-h-[34px] min-w-0 max-w-full shrink gap-1.5 rounded-[4px] border px-2.5 py-1 text-center text-sm leading-5 font-normal whitespace-normal [overflow-wrap:anywhere]',
    'border-dotted border-map-accent/40 bg-card text-foreground hover:border-map-accent hover:bg-map-accent hover:text-map-accent-foreground',
    dimmed && 'opacity-40',
    active && 'border-map-accent bg-map-accent text-map-accent-foreground',
    flash && FLASH_CLASS,
  )
  const { grow, minWidth } = tileFlex(tile)
  return <Button id={tile.id} type="button" variant="ghost" className={className} title={tile.hint}
    aria-haspopup="dialog" style={{ flexGrow: grow, flexBasis: 'auto', minWidth }} onClick={() => onOpen(tile.id)}
  >
    {tile.index !== undefined && <span className="font-numeric text-xs font-semibold opacity-70">{tile.index}</span>}
    <span className="min-w-0 text-balance [overflow-wrap:anywhere]"><Highlight text={tile.label} query={query} /></span>
  </Button>
}
