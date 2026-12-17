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
      className={cn('flex scroll-mt-6 flex-col gap-2 rounded-md sm:flex-row sm:gap-2.5', flash === row.id && FLASH_CLASS)}
    >
      <h2 id={`${row.id}-title`}
        className="flex shrink-0 items-center justify-center bg-map-accent px-3 py-2 text-base leading-6 font-semibold text-map-accent-foreground sm:w-12 sm:px-0 sm:py-3 sm:[writing-mode:vertical-rl]"
      >{row.label}</h2>
      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
        {/* 窄屏时模块放不下就换行；宽屏时同一行的模块一起收窄，不留半行空白。 */}
        {row.lines.map((line, i) => <div key={i} className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:gap-2.5 lg:flex-nowrap">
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
    className={cn('flex min-w-0 flex-col gap-2 rounded-md bg-map-soft px-2.5 pt-2.5 pb-3 lg:[flex:var(--grow)_1_var(--basis)]', flash === module.id && FLASH_CLASS)}
    style={{ '--grow': basis, '--basis': `${basis}px` } as CSSProperties}
  >
    <div className="flex min-w-0 items-baseline gap-2">
      <h3 className="shrink-0 text-sm leading-5 font-semibold text-map-title">{module.title}</h3>
      {module.note && <span className="min-w-0 truncate text-xs leading-5 text-muted-foreground" title={module.note}>{module.note}</span>}
    </div>
    {/* 同一行的模块等高，但条目不跟着拉伸：和变更知识地图一样，条目始终是一行文字的高度，靠上排，矮的模块底部留淡底。 */}
    <div className="flex flex-1 flex-wrap content-start gap-2.5">
      {module.tiles.map(tile => <MapTileItem key={tile.id} tile={tile} query={query}
        dimmed={hits !== undefined && !hits.has(tile.id)} active={active === tile.id} flash={flash === tile.id} onOpen={onOpen} />)}
    </div>
  </div>
}

/**
 * 条目的形态：宽度按文字伸缩（见 tiles.ts 的 tileFlex），高度随内容、最小一行，放不下时文字折成均衡的两行。
 * 取 link 变体是为了只要按钮的基础形态：outline 变体自带的深色模式边框与底色会压掉这里的分区配色。
 */
const TILE_SHAPE = 'h-auto min-h-[34px] min-w-0 max-w-full shrink py-1 text-center leading-5 font-normal whitespace-normal hover:no-underline [overflow-wrap:anywhere]'

/** 条目的点线框加分区配色。 */
const TILE_LOOK = 'border-dotted border-map-accent/40 bg-card text-foreground hover:border-map-accent hover:bg-map-accent hover:text-map-accent-foreground'

function MapTileItem({ tile, query, dimmed, active, flash, onOpen }: {
  tile: MapTile
  query: string
  dimmed: boolean
  active: boolean
  flash: boolean
  onOpen: (id: string) => void
}) {
  const { grow, minWidth } = tileFlex(tile)
  const title = tile.hint ? `${tile.label}：${tile.hint}` : tile.label
  return <Button id={tile.id} type="button" variant="link" title={title} aria-label={tile.label} aria-haspopup="dialog"
    className={cn(TILE_SHAPE, TILE_LOOK, dimmed && 'opacity-40', active && 'border-map-accent bg-map-accent text-map-accent-foreground', flash && FLASH_CLASS)}
    style={{ flexGrow: grow, flexBasis: 'auto', minWidth }} onClick={() => onOpen(tile.id)}
  >
    {/* 序号跟着标题的首行走：作为行内文字排，标题折行时不会落到两行中间。 */}
    <span className="min-w-0 text-balance [overflow-wrap:anywhere]">
      {tile.index !== undefined && <span className="me-1.5 font-numeric text-xs font-semibold">{tile.index}</span>}
      <Highlight text={tile.label} query={query} />
    </span>
  </Button>
}
